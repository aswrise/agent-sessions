import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "bun:test";
import { SessionCatalog } from "../src/catalog.ts";
import type { Session } from "../src/contracts.ts";
import { platformStateDirectory } from "../src/lifecycle.ts";
import { homeDirectory } from "../src/paths.ts";
import { clip, mergeWindows, parseTerms } from "../src/search.ts";
import { startServer } from "../src/server.ts";

const SEEDS = Number(process.env.PROPERTY_SEEDS ?? 5);

const roots: string[] = [];
const locked: string[] = [];
const openCatalogs: SessionCatalog[] = [];
const servers: Bun.Server<undefined>[] = [];

function cleanup(): void {
  for (const srv of servers.splice(0)) srv.stop(true);
  for (const cat of openCatalogs.splice(0)) cat.close();
  for (const p of locked.splice(0)) {
    try { chmodSync(p, 0o644); } catch {}
  }
  for (const root of roots.splice(0)) {
    try { rmSync(root, { recursive: true, force: true }); } catch {}
  }
}

afterEach(cleanup);

function prng(seed: number): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  roots.push(dir);
  return dir;
}

function writeLines(path: string, lines: string[], mtimeSec?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, lines.join("\n") + "\n");
  if (mtimeSec !== undefined) utimesSync(path, mtimeSec, mtimeSec);
}

function writeZstLines(path: string, lines: string[], mtimeSec?: number): void {
  mkdirSync(dirname(path), { recursive: true });
  const compressed = Bun.zstdCompressSync(Buffer.from(lines.join("\n") + "\n", "utf8"));
  writeFileSync(path, compressed);
  if (mtimeSec !== undefined) utimesSync(path, mtimeSec, mtimeSec);
}

function sha256(path: string): string {
  return createHash("sha256").update(readFileSync(path)).digest("hex");
}

function normalizeSession(s: Session): Record<string, unknown> {
  return {
    id: s.id,
    tool: s.tool,
    client: s.client ?? null,
    source_kind: s.source_kind,
    source_id: s.source_id ?? null,
    source_label: s.source_label ?? null,
    source_scope: s.source_scope ?? null,
    root_id: s.root_id,
    session_id: s.session_id ?? null,
    cwd: s.cwd,
    name: s.name,
    first_msg: s.first_msg,
    model: s.model,
    starred: s.starred,
    star_note: s.star_note,
    primary_action: s.primary_action ?? null,
  };
}

const PAD = JSON.stringify({ padding: "p".repeat(2200) });

describe("Property 1: multi-tool sync convergence, overlap dedup, warm silence & incremental == coldBuild", () => {
  test("converges across overlapping live/archive roots, .zst, subagents, upstream DB updates, cwdMappings & mutations", async () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const rand = prng(seed * 1013);
      const root = makeTempDir(`agent-sessions-prop1-s${seed}-`);
      const home = join(root, "home");
      const dataDir = join(root, "data");
      const coldDataDir = join(root, "cold-data");
      const archiveRoot = join(root, "archive-bundle");
      const sourcesFile = join(root, "sources.json");
      const now = Math.floor(Date.now() / 1000);
      const label = `seed=${seed}`;

      // 1. Claude live main + subagent + tool-result + malformed file
      const claudeId = `cl-${seed}`;
      const claudeFile = join(home, ".claude/projects/-tmp-ws", `${claudeId}.jsonl`);
      writeLines(claudeFile, [
        JSON.stringify({ type: "system", sessionId: claudeId, cwd: "/tmp/ws", timestamp: "2026-10-01T00:00:00Z" }),
        JSON.stringify({ type: "user", message: { role: "user", content: `claude alpha${seed} topic` } }),
        JSON.stringify({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `reply beta${seed}` }] } }),
        PAD,
      ], now - 500);
      const claudeSub = join(home, ".claude/projects/-tmp-ws", claudeId, "subagents", `agent-sub${seed}.jsonl`);
      writeLines(claudeSub, [
        JSON.stringify({ isSidechain: true, type: "user", message: { role: "user", content: `subneedle${seed}` } }),
      ], now - 490);
      const claudeToolOut = join(home, ".claude/projects/-tmp-ws", claudeId, "tool-results", `out${seed}.txt`);
      writeLines(claudeToolOut, [`offloaded-tool-${seed}`], now - 480);
      const claudeMalformed = join(home, ".claude/projects/-tmp-ws", `broken-${seed}.jsonl`);
      writeLines(claudeMalformed, ["not json at all", "still broken", "x".repeat(2200)], now - 470);

      // 2. Codex live main + .jsonl.zst + history_base + subagent + superseded duplicate rollout
      const codexId = `cx-${seed}`;
      const codexOldId = `cx-old-${seed}`;
      const codexOldFile = join(home, ".codex/sessions/2026/10/01", `rollout-${codexOldId}.jsonl`);
      const oldBody = [
        JSON.stringify({ type: "session_meta", payload: { id: codexOldId, cwd: "/tmp/ws", timestamp: "2026-10-01T00:00:00Z" } }),
        JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `chain-origin-${seed}` }] } }),
      ].join("\n") + "\n";
      mkdirSync(dirname(codexOldFile), { recursive: true });
      writeFileSync(codexOldFile, oldBody + PAD + "\n");
      utimesSync(codexOldFile, now - 600, now - 600);

      const codexMain = join(home, ".codex/sessions/2026/10/01", `rollout-${codexId}.jsonl`);
      writeLines(codexMain, [
        JSON.stringify({
          type: "session_meta",
          payload: {
            id: codexId,
            cwd: "/tmp/ws",
            timestamp: "2026-10-02T00:00:00Z",
            history_base: { thread_id: codexOldId, end_byte_offset: Buffer.byteLength(oldBody) },
          },
        }),
        JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `codex-main-${seed}` }] } }),
        PAD,
      ], now - 400);

      // Superseded older duplicate with the same Codex ID (must be negative-cached as role='skip', never re-parsed every run)
      const codexDup = join(home, ".codex/sessions/2026/09/30", `rollout-dup-${codexId}.jsonl`);
      writeLines(codexDup, [
        JSON.stringify({ type: "session_meta", payload: { id: codexId, cwd: "/tmp/ws", timestamp: "2026-09-30T00:00:00Z" } }),
        JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "older dup" }] } }),
        PAD,
      ], now - 900);

      // Compressed .jsonl.zst Codex session
      const codexZstId = `cx-zst-${seed}`;
      const codexZstFile = join(home, ".codex/sessions/2026/10/02", `rollout-${codexZstId}.jsonl.zst`);
      writeZstLines(codexZstFile, [
        JSON.stringify({ type: "session_meta", payload: { id: codexZstId, cwd: "/tmp/zst", timestamp: "2026-10-02T01:00:00Z" } }),
        JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `zst-needle-${seed}` }] } }),
        PAD,
      ], now - 350);

      // Codex subagent (must NEVER appear in list(), MUST be searchable under parent)
      const codexSubId = `cx-sub-${seed}`;
      const codexSubFile = join(home, ".codex/sessions/2026/10/02", `rollout-${codexSubId}.jsonl`);
      writeLines(codexSubFile, [
        JSON.stringify({ type: "session_meta", payload: { id: codexSubId, thread_source: "subagent", parent_thread_id: codexId } }),
        JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `codex-sub-needle-${seed}` }] } }),
        PAD,
      ], now - 340);

      // 3. pi session (model + append-only rename)
      const piId = `pi-${seed}`;
      const piFile = join(home, ".pi/agent/sessions/-tmp-pi", `${piId}.jsonl`);
      writeLines(piFile, [
        JSON.stringify({ type: "session", id: piId, cwd: "/tmp/pi", timestamp: "2026-10-01T00:00:00Z" }),
        JSON.stringify({ type: "model_change", provider: "openai", modelId: "gpt-5" }),
        JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: `pi-topic-${seed}` }] } }),
        PAD,
      ], now - 300);

      // 4. Agy CLI session with EMPTY workspace_uris -> must fill cwd from history.jsonl, plus subagent + SQLite title
      const agyId = `agy-${seed}`;
      const agySubId = `agy-sub-${seed}`;
      const agyRoot = join(home, ".gemini/antigravity-cli");
      writeLines(join(agyRoot, `brain/${agyId}/.system_generated/logs/transcript_full.jsonl`), [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: `<USER_REQUEST>\nagy-main-${seed}\n</USER_REQUEST>` }),
        PAD,
      ], now - 250);
      writeLines(join(agyRoot, `brain/${agySubId}/.system_generated/logs/transcript_full.jsonl`), [
        JSON.stringify({ step_index: 0, source: "USER_EXPLICIT", type: "USER_INPUT", status: "DONE", content: `<USER_REQUEST>\nagy-sub-needle-${seed}\n</USER_REQUEST>` }),
      ], now - 240);
      writeLines(join(agyRoot, "history.jsonl"), [
        JSON.stringify({ conversationId: agyId, workspace: `/tmp/agy-ws-${seed}` }),
      ], now - 230);
      const agyDbPath = join(agyRoot, "conversation_summaries.db");
      mkdirSync(dirname(agyDbPath), { recursive: true });
      const agyDb = new Database(agyDbPath, { create: true });
      agyDb.run("CREATE TABLE conversation_summaries (conversation_id TEXT PRIMARY KEY, title TEXT, parent_conversation_id TEXT, workspace_uris TEXT)");
      agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)").run(agyId, `AgyInitialTitle-${seed}`, null, "[]");
      agyDb.prepare("INSERT INTO conversation_summaries VALUES (?, ?, ?, ?)").run(agySubId, "", agyId, "[]");
      agyDb.close();

      // 5. Archive bundle: intentionally includes an OVERLAPPING live root + a dedicated legacy archive root
      const legacyCodexId = `legacy-cx-${seed}`;
      const legacyCodexFile = join(archiveRoot, "codex", `export-${seed}.jsonl`);
      writeLines(legacyCodexFile, [
        JSON.stringify({ id: legacyCodexId, timestamp: "2026-08-01T00:00:00Z", instructions: null, cwd: `/remote/repo-${seed}` }),
        JSON.stringify({ type: "message", role: "user", content: [{ type: "input_text", text: `archive-needle-${seed}` }] }),
        PAD,
      ], now - 800);
      const legacyClaudeId = `legacy-cl-${seed}`;
      const legacyClaudeFile = join(archiveRoot, "claude", `random-filename-${seed}.jsonl`);
      writeLines(legacyClaudeFile, [
        JSON.stringify({ type: "user", sessionId: legacyClaudeId, cwd: `/remote/repo-${seed}`, timestamp: "2026-08-02T00:00:00Z", content: `legacy-claude-${seed}` }),
        PAD,
      ], now - 790);

      writeFileSync(sourcesFile, JSON.stringify({
        version: 1,
        sources: [
          {
            id: "arch",
            label: "OldLaptop",
            scope: "work",
            roots: [
              // Intentional overlap with live Claude root (previously caused UNIQUE constraint failed: files.path!)
              { id: "overlap-live", tool: "claude", path: join(home, ".claude/projects") },
              { id: "arch-codex", tool: "codex", path: join(archiveRoot, "codex") },
              { id: "arch-claude", tool: "claude", path: join(archiveRoot, "claude") },
            ],
            cwdMappings: [],
          },
        ],
      }));

      // --- Phase A: Cold sync ---
      const cat1 = new SessionCatalog({ home, dataDirectory: dataDir, sourcesFile, codexPath: null });
      openCatalogs.push(cat1);
      const coldRows = await cat1.list({ fresh: true });
      const coldDiagnostics = cat1.sourceDiagnostics();
      expect(coldDiagnostics.length, label).toBeGreaterThan(0);

      // Verify historical bug invariants immediately on cold build
      const agyRow = coldRows.find((r) => r.id === agyId);
      expect(agyRow?.cwd, `${label}: Agy cwd fallback from history.jsonl`).toBe(`/tmp/agy-ws-${seed}`);
      expect(agyRow?.name, `${label}: Agy initial title`).toBe(`AgyInitialTitle-${seed}`);
      expect(coldRows.some((r) => r.id === codexSubId), `${label}: Codex subagent hidden from list`).toBe(false);
      expect(coldRows.some((r) => r.id === codexZstId), `${label}: .jsonl.zst Codex listed`).toBe(true);
      expect((await cat1.find({ terms: [`zst-needle-${seed}`] })).results.map((r) => r.id), label).toEqual([codexZstId]);
      expect((await cat1.find({ terms: [`codex-sub-needle-${seed}`] })).results.map((r) => r.id), label).toEqual([codexId]);
      expect((await cat1.find({ terms: [`agy-sub-needle-${seed}`] })).results.map((r) => r.id), label).toEqual([agyId]);
      expect((await cat1.find({ terms: [legacyClaudeId] })).results.some((r) => r.session_id === legacyClaudeId), `${label}: archive searchable by real session_id`).toBe(true);
      cat1.close();

      // Snapshot file_ids in SQLite after cold build
      const inspectFiles = () => {
        const db = new Database(join(dataDir, "search-index.sqlite"), { readonly: true });
        try {
          return db.query("SELECT file_id, path, role FROM files ORDER BY path").all() as { file_id: number; path: string; role: string }[];
        } finally {
          db.close();
        }
      };
      const filesAfterCold = inspectFiles();
      expect(filesAfterCold.some((f) => f.role === "skip"), `${label}: malformed/dup files negative-cached as skip`).toBe(true);

      // --- Phase B: Warm no-op sync (must NOT wipe Agy titles, drop diagnostics, or churn file_ids) ---
      const cat2 = new SessionCatalog({ home, dataDirectory: dataDir, sourcesFile, codexPath: null });
      openCatalogs.push(cat2);
      const warmRows = await cat2.list({ fresh: true });
      expect(warmRows.find((r) => r.id === agyId)?.name, `${label}: warm sync keeps Agy title`).toBe(`AgyInitialTitle-${seed}`);
      expect(cat2.sourceDiagnostics().length, `${label}: warm sync keeps archive diagnostics`).toBe(coldDiagnostics.length);
      expect(inspectFiles(), `${label}: warm no-op does not churn file_ids`).toEqual(filesAfterCold);
      expect((await cat2.find({ terms: [`agy-sub-needle-${seed}`] })).results.map((r) => r.id), `${label}: warm sync keeps Agy subagent searchable`).toEqual([agyId]);

      // --- Phase C: Mutation wave ---
      // C1. Upstream-only Agy DB title update (must update title WITHOUT churning existing file_ids!)
      const agyDb2 = new Database(agyDbPath);
      agyDb2.prepare("UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?").run(`AgyRenamed-${seed}`, agyId);
      agyDb2.close();
      utimesSync(agyDbPath, now + 10, now + 10);
      const afterUpRows = await cat2.list({ fresh: true });
      expect(afterUpRows.find((r) => r.id === agyId)?.name, `${label}: upstreamUpdate applies new Agy title`).toBe(`AgyRenamed-${seed}`);
      expect(inspectFiles(), `${label}: upstreamUpdate does not re-insert files`).toEqual(filesAfterCold);

      // C2. Append to Claude live file
      const appendedTerm = `appended-wave-${seed}`;
      appendFileSync(claudeFile, JSON.stringify({ type: "user", message: { role: "user", content: appendedTerm } }) + "\n");
      utimesSync(claudeFile, now + 20, now + 20);

      // C3. chmod 000 on claudeToolOut -> verify unreadable coverage -> restore chmod 644
      chmodSync(claudeToolOut, 0o000);
      locked.push(claudeToolOut);
      const blocked = await cat2.find({ terms: [`offloaded-tool-${seed}`] });
      expect(blocked.results, label).toEqual([]);
      expect(blocked.coverage.unreadable_files, label).toBeGreaterThanOrEqual(1);
      chmodSync(claudeToolOut, 0o644);

      // C4. Update sources.json cwdMappings (previously missed by hand-synced applyScopeSync diff!)
      const mappedLocal = join(root, `mapped-local-${seed}`);
      mkdirSync(mappedLocal, { recursive: true });
      writeFileSync(sourcesFile, JSON.stringify({
        version: 1,
        sources: [
          {
            id: "arch",
            label: "OldLaptop-v2",
            scope: "work-v2",
            roots: [
              { id: "overlap-live", tool: "claude", path: join(home, ".claude/projects") },
              { id: "arch-codex", tool: "codex", path: join(archiveRoot, "codex") },
              { id: "arch-claude", tool: "claude", path: join(archiveRoot, "claude") },
            ],
            cwdMappings: [{ from: `/remote/repo-${seed}`, to: mappedLocal }],
          },
        ],
      }));
      utimesSync(sourcesFile, now + 30, now + 30);

      // C5. Star mark + pi append-only rename
      await cat2.updateMark(claudeId, { star: true, note: `star-note-${seed}` });
      const piBefore = readFileSync(piFile, "utf8");
      await cat2.rename(piId, `PiTitle-${seed}`);
      const piAfter = readFileSync(piFile, "utf8");
      expect(piAfter.startsWith(piBefore), `${label}: pi rename is append-only`).toBe(true);

      // C6. Optional random delete of codexDup to exercise deletion path
      if (rand() < 0.7 && existsSync(codexDup)) rmSync(codexDup);

      // Trigger incremental sync on cat2
      const incRows = (await cat2.list({ fresh: true })).map(normalizeSession).sort((a, b) => String(a.id).localeCompare(String(b.id)));
      const incArchCodex = incRows.find((r) => r.session_id === legacyCodexId);
      expect(incArchCodex?.source_label, `${label}: updated source_label persisted`).toBe("OldLaptop-v2");
      expect(incArchCodex?.source_scope, `${label}: updated source_scope persisted`).toBe("work-v2");

      // --- Phase D: Differential Oracle (fresh coldBuild on same home + sourcesFile + stars.json) ---
      mkdirSync(coldDataDir, { recursive: true });
      if (existsSync(join(dataDir, "stars.json"))) {
        writeFileSync(join(coldDataDir, "stars.json"), readFileSync(join(dataDir, "stars.json")));
      }
      const catCold = new SessionCatalog({ home, dataDirectory: coldDataDir, sourcesFile, codexPath: null });
      openCatalogs.push(catCold);
      const freshRows = (await catCold.list({ fresh: true })).map(normalizeSession).sort((a, b) => String(a.id).localeCompare(String(b.id)));
      expect(incRows, `${label}: incremental list() == coldBuild list()`).toEqual(freshRows);

      for (const term of [appendedTerm, `star-note-${seed}`, `offloaded-tool-${seed}`, `chain-origin-${seed}`, `archive-needle-${seed}`, `PiTitle-${seed}`]) {
        const incFind = await cat2.find({ terms: [term] }, 100);
        const coldFind = await catCold.find({ terms: [term] }, 100);
        expect(
          { ids: incFind.results.map((r) => r.id).sort(), unreadable: incFind.coverage.unreadable_files, orphans: incFind.coverage.orphan_files },
          `${label} term=${term}: incremental find() == coldBuild find()`,
        ).toEqual({
          ids: coldFind.results.map((r) => r.id).sort(),
          unreadable: coldFind.coverage.unreadable_files,
          orphans: coldFind.coverage.orphan_files,
        });
      }

      cleanup();
    }
  });
});

describe("Property 2: BM25F df > N/2 ranking, pagination partition, filter pushdown & adversarial FTS5 queries", () => {
  test("preserves tier ranking on ubiquitous terms, exact pagination partitions, filter equivalence & FTS5 safety", async () => {
    const ADVERSARIAL_QUERIES = [
      "AND",
      "OR",
      "NOT",
      "NEAR",
      '"unclosed',
      "foo:bar",
      "a*b",
      "c:\\tmp\\path",
      "锁",
      "推数实例",
      "ExportInstanceRest",
      "-> == != ()",
      "x".repeat(80),
    ];

    for (let seed = 1; seed <= SEEDS; seed++) {
      const rand = prng(seed * 3571);
      const root = makeTempDir(`agent-sessions-prop2-s${seed}-`);
      const home = join(root, "home");
      const now = Math.floor(Date.now() / 1000);
      const ubiq = `UbiqToken${seed}`;
      const tier1Ids = new Set<string>();
      const tier3Ids = new Set<string>();

      // Build 12 sessions: 3 older Tier-1 (meta/user) hits, 7 newer Tier-3 (tool_output-only) hits -> df = 10/12 > N/2!
      // Plus 2 non-matching sessions with mixed CJK / camelCase.
      for (let i = 0; i < 3; i++) {
        const id = `t1-${seed}-${i}`;
        tier1Ids.add(id);
        const cwd = i % 2 === 0 ? "/tmp/proj-a" : "/tmp/proj-b";
        const mtime = now - 86_400 * (3 + i);
        if (i % 2 === 0) {
          writeLines(join(home, ".claude/projects/-tmp-a", `${id}.jsonl`), [
            JSON.stringify({ type: "system", sessionId: id, cwd, timestamp: "2026-10-01T00:00:00Z" }),
            JSON.stringify({ type: "custom-title", customTitle: `${ubiq} 架构评审 ${i}`, sessionId: id }),
            JSON.stringify({ type: "user", message: { role: "user", content: `深入讨论 ${ubiq} 推数实例 ExportInstanceRest 锁` } }),
            PAD,
          ], mtime);
        } else {
          writeLines(join(home, ".codex/sessions/2026/10/01", `rollout-${id}.jsonl`), [
            JSON.stringify({ type: "session_meta", payload: { id, cwd, timestamp: "2026-10-01T00:00:00Z" } }),
            JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `${ubiq} 核心分析` }] } }),
            PAD,
          ], mtime);
        }
      }
      for (let i = 0; i < 7; i++) {
        const id = `t3-${seed}-${i}`;
        tier3Ids.add(id);
        const cwd = i % 2 === 0 ? "/tmp/proj-a" : "/tmp/proj-b";
        const mtime = now - 60 * (i + 1); // much newer than Tier-1!
        writeLines(join(home, ".claude/projects/-tmp-b", `${id}.jsonl`), [
          JSON.stringify({ type: "system", sessionId: id, cwd, timestamp: "2026-10-10T00:00:00Z" }),
          JSON.stringify({ type: "user", message: { role: "user", content: `unrelated task ${i}` } }),
          JSON.stringify({
            type: "user",
            message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t", content: `stderr: /logs/${ubiq}/line-${i}` }] },
            toolUseResult: { stdout: "ok" },
          }),
          PAD,
        ], mtime);
      }
      for (let i = 0; i < 2; i++) {
        const id = `other-${seed}-${i}`;
        writeLines(join(home, ".pi/agent/sessions/-tmp-c", `${id}.jsonl`), [
          JSON.stringify({ type: "session", id, cwd: "/tmp/proj-c", timestamp: "2026-10-05T00:00:00Z" }),
          JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: `misc note ${i}` }] } }),
          PAD,
        ], now - 5000 - i * 100);
      }

      const catalog = new SessionCatalog({ home, codexPath: null });
      openCatalogs.push(catalog);

      // 1. Ubiquitous df > N/2 Tier-1 strictly outranks Tier-3 despite older mtime
      const full = await catalog.find({ terms: [ubiq] }, 100);
      expect(full.total, `seed=${seed}`).toBe(10);
      const maxTier1Idx = Math.max(...full.results.map((r, idx) => tier1Ids.has(r.id) ? idx : -1));
      const minTier3Idx = Math.min(...full.results.map((r, idx) => tier3Ids.has(r.id) ? idx : Infinity));
      expect(maxTier1Idx, `seed=${seed}: all Tier-1 outrank all Tier-3 on df > N/2`).toBeLessThan(minTier3Idx);

      // 2. Pagination partition invariant across random page sizes
      const pageSize = 1 + Math.floor(rand() * 4);
      const pagedIds: string[] = [];
      for (let offset = 0; offset < full.total + pageSize; offset += pageSize) {
        const page = await catalog.find({ terms: [ubiq], offset }, pageSize);
        expect(page.total, `seed=${seed} offset=${offset}`).toBe(full.total);
        for (const row of page.results) pagedIds.push(row.id);
        if (!page.results.length) break;
      }
      expect(pagedIds, `seed=${seed} pageSize=${pageSize}: paginated concat == full`).toEqual(full.results.map((r) => r.id));
      expect(new Set(pagedIds).size, `seed=${seed}: 0 duplicates across pages`).toBe(pagedIds.length);

      // 3. Filter pushdown equivalence
      const toolChoice = rand() < 0.5 ? (["claude"] as const) : (["codex"] as const);
      const cwdChoice = rand() < 0.5 ? "/tmp/proj-a" : "/tmp/proj-b";
      const sinceChoice = now - 86_400 * 4;
      const filtered = await catalog.find({ terms: [ubiq], tools: [...toolChoice], cwd: cwdChoice, since: sinceChoice }, 100);
      const expectedFiltered = full.results
        .filter((r) => (toolChoice as readonly string[]).includes(r.tool) && r.cwd === cwdChoice && r.mtime >= sinceChoice)
        .map((r) => r.id);
      expect(filtered.results.map((r) => r.id), `seed=${seed}: filter pushdown == post-filter`).toEqual(expectedFiltered);

      // 4. Adversarial queries never throw FTS5 syntax errors
      for (const query of ADVERSARIAL_QUERIES) {
        const res = await catalog.find({ terms: [query] }, 20);
        expect(Array.isArray(res.results), `seed=${seed} q=${query}`).toBe(true);
      }

      cleanup();
    }
  });
});

describe("Property 3: excerpt mergeWindows, multi-term clip & end-to-end excerpt coverage", () => {
  test("mergeWindows bounds window span <= 24 and covers every hit; clip preserves every matched term", () => {
    for (let seed = 1; seed <= SEEDS * 4; seed++) {
      const rand = prng(seed * 919);
      const last = 30 + Math.floor(rand() * 120);
      const context = Math.floor(rand() * 4); // 2*context+1 <= 7 <= 24
      const hitSet = new Set<number>();
      // Include a dense consecutive run to stress WINDOW_SPAN = 24 splitting
      const runStart = Math.floor(rand() * Math.max(1, last - 35));
      for (let i = runStart; i < Math.min(last, runStart + 32); i++) hitSet.add(i);
      for (let k = 0; k < 15; k++) hitSet.add(Math.floor(rand() * (last + 1)));
      const hits = [...hitSet].sort(() => rand() - 0.5);

      const windows = mergeWindows(hits, context, last);
      for (let i = 0; i < windows.length; i++) {
        const w = windows[i]!;
        expect(w.from).toBeGreaterThanOrEqual(0);
        expect(w.to).toBeLessThanOrEqual(last);
        expect(w.from).toBeLessThanOrEqual(w.to);
        expect(w.to - w.from + 1, `seed=${seed}: window span <= 24`).toBeLessThanOrEqual(24);
        if (i > 0) expect(w.from).toBeGreaterThanOrEqual(windows[i - 1]!.from);
      }
      const coveredHits = new Set(windows.flatMap((w) => w.hits));
      expect(coveredHits.size, `seed=${seed}: all hits covered`).toBe(hitSet.size);
      for (const h of hitSet) {
        expect(windows.some((w) => h >= w.from && h <= w.to && w.hits.includes(h)), `seed=${seed} hit=${h}`).toBe(true);
      }

      // clip() multi-term invariant
      const termCount = 1 + Math.floor(rand() * 4);
      const rawTerms = Array.from({ length: termCount }, (_, idx) => `Needle${seed}T${idx}`);
      const terms = parseTerms(rawTerms);
      const segments = Array.from({ length: termCount + 1 }, () => "x".repeat(250 + Math.floor(rand() * 300)));
      const longText = segments.reduce((acc, seg, idx) => idx === 0 ? seg : `${acc} ${rawTerms[idx - 1]} ${seg}`, "");
      const budget = 100 * termCount;
      const clipped = clip(longText, terms, budget);
      expect(clipped.length).toBe(longText.length);
      for (const t of terms) {
        expect(clipped.text.toLowerCase(), `seed=${seed} term=${t.text}`).toContain(t.lower);
      }
      expect(clip(longText, terms, 0)).toEqual({ text: longText });
    }
  });

  test("end-to-end excerpt reserves at least one window per matched term and opens every find() hit ordinal", async () => {
    for (let seed = 1; seed <= SEEDS; seed++) {
      const root = makeTempDir(`agent-sessions-prop3-s${seed}-`);
      const home = join(root, "home");
      const id = `ex-${seed}`;
      const terms = [`kwA${seed}`, `kwB${seed}`, `kwC${seed}`];
      const records: unknown[] = [
        { type: "system", sessionId: id, cwd: "/tmp/ex", timestamp: "2026-10-01T00:00:00Z" },
      ];
      // Place 6 separated windows of kwA, then 1 window of kwB, then 1 window of kwC
      for (let i = 0; i < 6; i++) {
        records.push({ type: "user", message: { role: "user", content: `block ${i} ${terms[0]}` } });
        for (let pad = 0; pad < 5; pad++) records.push({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `filler ${i}-${pad}` }] } });
      }
      records.push({ type: "user", message: { role: "user", content: `late hit ${terms[1]}` } });
      for (let pad = 0; pad < 5; pad++) records.push({ type: "assistant", message: { role: "assistant", content: [{ type: "text", text: `mid ${pad}` }] } });
      records.push({ type: "user", message: { role: "user", content: `final hit ${terms[2]}` } });
      records.push({ padding: "p".repeat(2200) });

      writeLines(join(home, ".claude/projects/-tmp-ex", `${id}.jsonl`), records.map((r) => JSON.stringify(r)));

      const catalog = new SessionCatalog({ home, codexPath: null });
      openCatalogs.push(catalog);

      const found = await catalog.find({ terms }, 10);
      expect(found.results.map((r) => r.id)).toEqual([id]);

      const excerpt = await catalog.excerpt(id, { around: terms, windows: terms.length, context: 1 });
      expect(excerpt.windows.length).toBeLessThanOrEqual(terms.length);
      const joined = excerpt.windows.flatMap((w) => w.events.map((e) => e.text.toLowerCase())).join("\n");
      for (const term of terms) {
        expect(joined, `seed=${seed}: kept windows cover term ${term}`).toContain(term.toLowerCase());
      }

      // Every find() best event hit opens cleanly via excerpt --at
      for (const hit of found.results[0]!.match.best) {
        if (hit.kind === "meta") continue;
        const opened = await catalog.excerpt(id, {
          at: { ...(hit.thread === "main" ? {} : { thread: hit.thread }), from: hit.ordinal, to: hit.ordinal },
          context: 1,
        });
        expect(opened.windows.some((w) => w.events.some((e) => e.ordinal === hit.ordinal)), `seed=${seed} ordinal=${hit.ordinal}`).toBe(true);
      }

      cleanup();
    }
  });
});

describe("Property 4: read-only archive/upstream immutability & /api/file-preview security", () => {
  test("archive files and upstream Codex SQLite remain byte-for-byte unchanged across all catalog ops", async () => {
    const root = makeTempDir("agent-sessions-prop4-ro-");
    const home = join(root, "home");
    const archiveDir = join(root, "archive");
    const sourcesFile = join(root, "sources.json");

    // Upstream Codex SQLite + rollout
    const stateDb = join(home, ".codex/state_5.sqlite");
    mkdirSync(dirname(stateDb), { recursive: true });
    const db = new Database(stateDb, { create: true });
    db.run("CREATE TABLE threads (id TEXT, title TEXT, first_user_message TEXT, rollout_path TEXT, cwd TEXT)");
    const cxFile = join(home, ".codex/sessions/2026/10/01/rollout-ro1.jsonl");
    writeLines(cxFile, [
      JSON.stringify({ type: "session_meta", payload: { id: "ro1", cwd: "/tmp/ro" } }),
      JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "immutable-check" }] } }),
      PAD,
    ]);
    db.prepare("INSERT INTO threads VALUES (?, ?, ?, ?, ?)").run("ro1", "RO Title", "immutable-check", cxFile, "/tmp/ro");
    db.close();

    // Archive file
    const archFile = join(archiveDir, "arch-ro.jsonl");
    writeLines(archFile, [
      JSON.stringify({ type: "system", sessionId: "arch-ro", cwd: "/tmp/arch", timestamp: "2026-09-01T00:00:00Z" }),
      JSON.stringify({ type: "user", message: { role: "user", content: "archive-immutable-check" } }),
      PAD,
    ]);
    writeFileSync(sourcesFile, JSON.stringify({
      version: 1,
      sources: [{ id: "ro", label: "RO", roots: [{ id: "cl", tool: "claude", path: archiveDir }] }],
    }));

    const watched = [stateDb, cxFile, archFile];
    const before = watched.map((p) => ({ path: p, hash: sha256(p), mtimeMs: statSync(p).mtimeMs }));

    const catalog = new SessionCatalog({ home, sourcesFile, codexPath: null });
    openCatalogs.push(catalog);
    const rows = await catalog.list({ fresh: true });
    const archRow = rows.find((r) => r.source_kind === "archive")!;
    await catalog.find({ terms: ["immutable-check"] });
    await catalog.detail(archRow.id);
    await catalog.excerpt(archRow.id, { around: ["archive-immutable-check"] });
    await catalog.updateMark(archRow.id, { star: true, note: "mark ok" });
    await expect(catalog.rename(archRow.id, "nope")).rejects.toThrow();

    const after = watched.map((p) => ({ path: p, hash: sha256(p), mtimeMs: statSync(p).mtimeMs }));
    expect(after).toEqual(before);
  });

  test("/api/file-preview allows linked local UTF-8 file:// URLs and rejects unlinked, traversal, remote & cross-site", async () => {
    const root = makeTempDir("agent-sessions-prop4-preview-");
    const home = join(root, "home");
    const docsDir = join(root, "docs");
    mkdirSync(docsDir, { recursive: true });

    const linkedFiles = [
      join(docsDir, "中文 文档.md"),
      join(docsDir, "notes-plain.txt"),
    ];
    for (const file of linkedFiles) writeFileSync(file, `# content of ${file}\n`);
    const unlinkedSecret = join(docsDir, "secret-unlinked.md");
    writeFileSync(unlinkedSecret, "TOP_SECRET_UNLINKED\n");

    const fileLinks = [
      `${pathToFileURL(linkedFiles[0]!).href}#L1-L2`,
      `${pathToFileURL(linkedFiles[1]!).href}:1:1`,
    ];
    const sid = "preview-sec-1";
    writeLines(join(home, ".claude/projects/-tmp-sec", `${sid}.jsonl`), [
      JSON.stringify({ type: "system", sessionId: sid, cwd: docsDir, timestamp: "2026-10-01T00:00:00Z" }),
      JSON.stringify({
        type: "assistant",
        message: { role: "assistant", content: [{ type: "text", text: `See [doc1](${fileLinks[0]}) and [doc2](${fileLinks[1]})` }] },
      }),
      PAD,
    ]);

    const catalog = new SessionCatalog({ home, codexPath: null });
    openCatalogs.push(catalog);
    const server = startServer({ catalog, port: 0, home });
    servers.push(server);
    const base = `http://127.0.0.1:${server.port}`;

    // Allowed linked local file:// links
    for (const href of fileLinks) {
      const res = await fetch(`${base}/api/file-preview?${new URLSearchParams({ id: sid, href })}`);
      expect(res.status, `allowed href=${href}`).toBe(200);
    }

    // Rejected: unlinked sibling, traversal, remote schemes, cross-site header
    const rejectedHrefs = [
      pathToFileURL(unlinkedSecret).href,
      "../docs/secret-unlinked.md",
      "https://example.com/a.md",
      "javascript:alert(1)",
      "file://evil.example/etc/passwd.md",
    ];
    for (const href of rejectedHrefs) {
      const res = await fetch(`${base}/api/file-preview?${new URLSearchParams({ id: sid, href })}`);
      expect(res.status, `rejected href=${href}`).toBeGreaterThanOrEqual(400);
      expect(res.status).toBeLessThan(500);
    }

    const crossSite = await fetch(`${base}/api/file-preview?${new URLSearchParams({ id: sid, href: fileLinks[0]! })}`, {
      headers: { "sec-fetch-site": "cross-site" },
    });
    expect(crossSite.status).toBe(403);
  });
});

describe("Property 5: Snap homeDirectory() & platformStateDirectory() invariant", () => {
  test("always resolves under SNAP_REAL_HOME whenever HOME === SNAP_USER_DATA", () => {
    for (let seed = 1; seed <= SEEDS * 5; seed++) {
      const rand = prng(seed * 733);
      const user = `u${seed}_${Math.floor(rand() * 1000)}`;
      const realHome = `/home/${user}`;
      const snapData = `${realHome}/snap/code/${100 + seed}`;

      const snapEnv: Record<string, string | undefined> = {
        HOME: snapData,
        SNAP_USER_DATA: snapData,
        SNAP_REAL_HOME: realHome,
      };
      expect(homeDirectory(snapEnv)).toBe(realHome);
      const stateDir = platformStateDirectory(snapEnv, "linux");
      expect(stateDir.startsWith(realHome + "/")).toBe(true);
      expect(stateDir).not.toContain("/snap/");

      // When HOME differs from SNAP_USER_DATA, honor HOME
      const normalEnv: Record<string, string | undefined> = {
        HOME: `/custom/${user}`,
        SNAP_USER_DATA: snapData,
        SNAP_REAL_HOME: realHome,
      };
      expect(homeDirectory(normalEnv)).toBe(`/custom/${user}`);
    }
  });
});
