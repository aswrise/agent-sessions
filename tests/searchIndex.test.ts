import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import { SessionCatalog } from "../src/catalog.ts";
import { compileTerm, tokenizeText } from "../src/tokenizer.ts";
import { fixtureHome } from "./fixture-home.ts";

const cleanups: (() => void)[] = [];
afterEach(() => cleanups.splice(0).forEach((fn) => fn()));

function makeHome() {
  const root = mkdtempSync(join(tmpdir(), "agent-sessions-idx-"));
  const home = join(root, "home");
  mkdirSync(home, { recursive: true });
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return { root, home };
}

function writeClaude(home: string, id: string, records: unknown[], mtimeSec?: number): string {
  const dir = join(home, ".claude/projects/-tmp-proj");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${id}.jsonl`);
  const padding = JSON.stringify({ padding: "p".repeat(2200) });
  writeFileSync(file, [
    JSON.stringify({ type: "system", sessionId: id, cwd: "/tmp/proj", timestamp: "2026-11-01T00:00:00Z" }),
    ...records.map((r) => JSON.stringify(r)),
    padding,
  ].join("\n") + "\n");
  if (mtimeSec !== undefined) utimesSync(file, mtimeSec, mtimeSec);
  return file;
}

describe("tokenizer and query compiler", () => {
  test("tokenizes CJK 2-grams, camelCase, snake_case, dotted names, and respects caps", () => {
    expect(tokenizeText("推数实例")).toBe("推数 数实 实例");
    expect(tokenizeText("ExportInstanceRest")).toBe("exportinstancerest export instance rest");
    expect(tokenizeText("herdr_task installed.json")).toBe("herdr task installed json");
    expect(tokenizeText("a a a a a", { maxFreq: 2 })).toBe("a a");
    expect(tokenizeText("alpha beta gamma delta", { maxUnique: 2 })).toBe("alpha beta");
    expect(tokenizeText(`short ${"x".repeat(80)}`)).toBe("short");
  });

  test("compiles CJK, prefixes, operators, and literal-scan fallbacks safely", () => {
    expect(compileTerm("launch")).toMatchObject({ ftsQuery: '"launch"*', needsLiteralScan: false });
    expect(compileTerm("AND")).toMatchObject({ ftsQuery: '"and"*', needsLiteralScan: false });
    expect(compileTerm("NOT")).toMatchObject({ ftsQuery: '"not"*', needsLiteralScan: false });
    expect(compileTerm("推数")).toMatchObject({ ftsQuery: '"推数"', needsLiteralScan: false });
    expect(compileTerm("推数实例")).toMatchObject({ ftsQuery: '"推数" AND "数实" AND "实例"', needsLiteralScan: false });
    expect(compileTerm('say"hi')).toMatchObject({ ftsQuery: '"say" AND "hi"', needsLiteralScan: false });
    expect(compileTerm("c:\\tmp9")).toMatchObject({ ftsQuery: '"c" AND "tmp9"', needsLiteralScan: false });
    expect(compileTerm("锁")).toMatchObject({ ftsQuery: null, needsLiteralScan: true });
    expect(compileTerm("->")).toMatchObject({ ftsQuery: null, needsLiteralScan: true });
    expect(compileTerm("a".repeat(70))).toMatchObject({ ftsQuery: null, needsLiteralScan: true });
  });
});

describe("SQLite FTS5 + BM25F SearchIndex", () => {
  test("ranks focused topic sessions above casual newer mentions and handles df > N/2 ubiquitous terms", async () => {
    const { home } = makeHome();
    const now = Math.floor(Date.now() / 1000);
    // Create 10 sessions; 8 contain "DataMax" (df = 8 > N/2 = 5 so SQLite raw bm25() clamps IDF to 0).
    writeClaude(home, "deep-topic", [
      { type: "user", message: { role: "user", content: "优化 StarRocks 推数实例 ExportInstanceRest 超时问题" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "分析 StarRocks 推数实例 与 ExportInstanceRest 并发锁竞争，调整 StarRocks 超时参数" }] } },
      { type: "user", message: { role: "user", content: "StarRocks 推数实例 第二轮压测结果" } },
    ], now - 86400 * 3);

    writeClaude(home, "casual-recent", [
      { type: "user", message: { role: "user", content: "今天帮我看一下日常任务，顺便提一句 StarRocks" } },
      { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "好的，我们先看别的日常任务 ".repeat(30) }] } },
    ], now - 60);

    // Ubiquitous term "DataMax": one title/user hit (older) vs 7 tool_output-only hits (newer)
    writeClaude(home, "datamax-title", [
      { type: "custom-title", customTitle: "DataMax 核心架构评审", sessionId: "datamax-title" },
      { type: "user", message: { role: "user", content: "讨论 DataMax 架构" } },
    ], now - 86400 * 5);

    for (let i = 0; i < 7; i++) {
      writeClaude(home, `datamax-noise-${i}`, [
        { type: "user", message: { role: "user", content: `无关任务 ${i}` } },
        { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: `log: /repo/DataMax/file-${i}` }] }, toolUseResult: { stdout: "ok" } },
      ], now - 10 * (i + 1));
    }

    const catalog = new SessionCatalog({ home });
    try {
      // CJK 2-char, 4-char, camelCase subword
      expect((await catalog.find({ terms: ["推数"] })).results.map((r) => r.id)).toEqual(["deep-topic"]);
      expect((await catalog.find({ terms: ["推数实例"] })).results.map((r) => r.id)).toEqual(["deep-topic"]);
      expect((await catalog.find({ terms: ["Instance"] })).results.map((r) => r.id)).toEqual(["deep-topic"]);

      // Relevance puts focused deep-topic ahead of casual-recent; --sort time puts casual-recent first
      const byRelevance = await catalog.find({ terms: ["StarRocks"] });
      expect(byRelevance.results.map((r) => r.id)).toEqual(["deep-topic", "casual-recent"]);
      const byTime = await catalog.find({ terms: ["StarRocks"], sort: "time" });
      expect(byTime.results.map((r) => r.id)).toEqual(["casual-recent", "deep-topic"]);

      // Ubiquitous df > N/2 term still ranks Tier-1 title/user hit above newer tool_output noise
      const ubiquitous = await catalog.find({ terms: ["DataMax"] });
      expect(ubiquitous.results[0]!.id).toBe("datamax-title");
      expect(ubiquitous.results[0]!.match.tier).toBe(1);

      // Single CJK char fallback works without rg
      const singleCjk = await catalog.find({ terms: ["锁"] });
      expect(singleCjk.results.map((r) => r.id)).toEqual(["deep-topic"]);
    } finally {
      catalog.close();
    }
  });

  test("incrementally updates edits, deletes, star notes, and chmod 000 recovery", async () => {
    const fixture = fixtureHome();
    cleanups.push(fixture.cleanup);
    const catalog = new SessionCatalog({ home: fixture.home });
    try {
      expect((await catalog.find({ terms: ["fresh-append-needle"] })).results).toEqual([]);

      const claudeFile = join(fixture.home, ".claude/projects/-tmp-alpha/claude-a.jsonl");
      appendFileSync(claudeFile, JSON.stringify({
        type: "user", message: { role: "user", content: "fresh-append-needle" },
      }) + "\n");
      expect((await catalog.find({ terms: ["fresh-append-needle"] })).results.map((r) => r.id)).toEqual(["claude-a"]);

      // Star note becomes searchable immediately
      await catalog.updateMark("codex-b", { star: true, note: "unique-star-note-99" });
      expect((await catalog.find({ terms: ["unique-star-note-99"] })).results.map((r) => r.id)).toEqual(["codex-b"]);

      // chmod 000 child marks unreadable; restoring chmod 644 re-indexes it
      const offloaded = join(fixture.home, ".claude/projects/-tmp-alpha/claude-a/tool-results/toolu_big.txt");
      chmodSync(offloaded, 0o000);
      try {
        const blocked = await catalog.find({ terms: ["fixture-offloaded-result"] });
        expect(blocked.results).toEqual([]);
        expect(blocked.coverage.unreadable).toContain(offloaded);
      } finally {
        chmodSync(offloaded, 0o644);
      }
      expect((await catalog.find({ terms: ["fixture-offloaded-result"] })).results.map((r) => r.id)).toEqual(["claude-a"]);

      // Deleting a session file removes it from FTS5
      rmSync(claudeFile);
      expect((await catalog.find({ terms: ["fresh-append-needle"] })).results).toEqual([]);
    } finally {
      catalog.close();
    }
  });

  test("enforces storage guardrail by evicting oldest archive tool_output while preserving dialog search", async () => {
    const { root, home } = makeHome();
    const archiveDir = join(root, "archive-claude");
    mkdirSync(archiveDir, { recursive: true });
    const now = Math.floor(Date.now() / 1000);
    for (let i = 0; i < 6; i++) {
      const bigOut = Array.from({ length: 400 }, (_, j) => `archtok${i}x${j}`).join(" ");
      const file = join(archiveDir, `arch-${i}.jsonl`);
      writeFileSync(file, [
        JSON.stringify({ type: "system", sessionId: `arch-${i}`, cwd: "/tmp/arch", timestamp: "2026-01-01T00:00:00Z" }),
        JSON.stringify({ type: "user", message: { role: "user", content: `archive-dialog-keep-${i}` } }),
        JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: bigOut }] }, toolUseResult: { stdout: bigOut } }),
      ].join("\n") + "\n");
      utimesSync(file, now - 86400 * (30 - i), now - 86400 * (30 - i));
    }
    const sourcesFile = join(root, "sources.json");
    writeFileSync(sourcesFile, JSON.stringify({
      version: 1,
      sources: [{ id: "old", label: "old", roots: [{ id: "claude", tool: "claude", path: archiveDir }] }],
    }));

    // Trigger guardrail with tiny limits (soft=1KB, hard=2KB) so oldest archive tool_output gets evicted
    const catalog = new SessionCatalog({ home, sourcesFile, softLimitBytes: 1024, hardLimitBytes: 2048 });
    try {
      const status = await catalog.indexStatus();
      expect(status.evicted_tool_out_files).toBeGreaterThan(0);
      expect(status.tool_out_token_cap).toBeGreaterThan(0);

      // Dialog text in archives remains 100% searchable even after tool_output eviction
      const dialogHit = await catalog.find({ terms: ["archive-dialog-keep-0"] });
      expect(dialogHit.results.map((r) => r.session_id)).toEqual(["arch-0"]);
      expect(dialogHit.coverage.evicted_tool_out_files).toBeGreaterThan(0);
    } finally {
      catalog.close();
    }
  });

  test("rebuildIndex performs crash-safe atomic swap and cleans stale temp files", async () => {
    const fixture = fixtureHome();
    cleanups.push(fixture.cleanup);
    const dataDir = join(fixture.home, ".local/share/session-snapshots");
    mkdirSync(dataDir, { recursive: true });
    const staleTmp = join(dataDir, "search-index.sqlite.tmp.99999.stale");
    writeFileSync(staleTmp, "partial");
    const oldTime = Math.floor(Date.now() / 1000) - 600;
    utimesSync(staleTmp, oldTime, oldTime);

    const catalog = new SessionCatalog({ home: fixture.home });
    try {
      const status = await catalog.rebuildIndex();
      expect(existsSync(status.db_path)).toBe(true);
      expect(existsSync(staleTmp)).toBe(false);
      expect(status.live_sessions).toBe(3);
    } finally {
      catalog.close();
    }
  });
});
