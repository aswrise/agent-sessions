import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const NATIVE_BIN = resolve(import.meta.dir, "../build/sessions");
const CORE_BIN = resolve(import.meta.dir, "../build/sessions-core");
const HAS_BINARIES = process.platform === "darwin" && existsSync(NATIVE_BIN) && existsSync(CORE_BIN);

function runBin(bin: string, args: string[], env: Record<string, string>) {
  const proc = Bun.spawnSync([bin, ...args], {
    env: { ...process.env, ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stdout: new TextDecoder().decode(proc.stdout),
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

describe("native C fast-path parity with sessions-core", () => {
  test.skipIf(!HAS_BINARIES)("uses native find for upstream archives and refreshes missing roots or new rollouts", async () => {
    const home = mkdtempSync(join(tmpdir(), "sessions-native-archives-"));
    try {
      const env = { HOME: home, SESSIONS_NO_DAEMON: "1", SESSIONS_CORE_BIN: CORE_BIN };
      const nativeOnly = { ...env, SESSIONS_CORE_BIN: "/usr/bin/false" };
      const dir = join(home, ".codex/archived_sessions");
      const nested = join(dir, "2026/12");
      mkdirSync(nested, { recursive: true });
      const rollout = (id: string, text: string) => [
        JSON.stringify({ type: "session_meta", payload: { id, cwd: "/tmp/project" } }),
        JSON.stringify({ type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text }] } }),
        JSON.stringify({ padding: "x".repeat(2200) }),
      ].join("\n") + "\n";
      writeFileSync(join(dir, "rollout-plain.jsonl"), rollout("plain", "savedneedle"));
      writeFileSync(join(dir, "rollout-packed.jsonl.zst"), Bun.zstdCompressSync(rollout("packed", "savedneedle")));
      const agy = join(home, ".gemini/antigravity");
      const logs = join(agy, "brain/agychat/.system_generated/logs");
      mkdirSync(logs, { recursive: true });
      mkdirSync(join(agy, "annotations"));
      const annotation = join(agy, "annotations/agychat.pbtxt");
      writeFileSync(annotation, 'title:"oldannotation" archived:true\n');
      writeFileSync(join(logs, "transcript_full.jsonl"), JSON.stringify({ type: "USER_INPUT", source: "USER_EXPLICIT", content: "savedneedle" }) + "\n");

      const ids = ["agychat", "packed", "plain"];
      const listed = runBin(NATIVE_BIN, ["list", "--json"], env);
      expect(JSON.parse(listed.stdout).sessions.map((row: { id: string }) => row.id).sort()).toEqual(ids);
      for (const id of ids) {
        const shown = runBin(NATIVE_BIN, ["show", id, "--json"], env);
        expect(JSON.parse(shown.stdout)).toMatchObject({ id, messages: [{ text: "savedneedle" }] });
      }

      const args = ["find", "savedneedle", "--json"];
      const core = runBin(CORE_BIN, args, env);
      expect(JSON.parse(core.stdout).results.map((row: { id: string }) => row.id).sort()).toEqual(ids);
      const fast = () => runBin(NATIVE_BIN, args, nativeOnly);
      expect(JSON.parse(fast().stdout)).toEqual(JSON.parse(core.stdout));

      const db = new Database(join(home, ".local/share/session-snapshots/search-index.sqlite"));
      db.run("DELETE FROM meta_kv WHERE key = 'live_roots_version'");
      db.close();
      expect(fast().exitCode).toBe(1);
      expect(runBin(NATIVE_BIN, args, env).exitCode).toBe(0);
      await Bun.sleep(1100);
      expect(fast().exitCode).toBe(0);
      writeFileSync(join(dir, "rollout-late.jsonl"), rollout("late", "lateneedle"));
      expect(fast().exitCode).toBe(1);
      const refreshed = runBin(NATIVE_BIN, ["find", "lateneedle", "--json"], env);
      expect(JSON.parse(refreshed.stdout)).toMatchObject({ total: 1, results: [{ id: "late" }] });

      await Bun.sleep(1100);
      expect(fast().exitCode).toBe(0);
      writeFileSync(join(nested, "rollout-nested.jsonl"), rollout("nested", "nestedneedle"));
      expect(fast().exitCode).toBe(1);
      const nestedHit = runBin(NATIVE_BIN, ["find", "nestedneedle", "--json"], env);
      expect(JSON.parse(nestedHit.stdout)).toMatchObject({ total: 1, results: [{ id: "nested" }] });

      await Bun.sleep(1100);
      expect(fast().exitCode).toBe(0);
      writeFileSync(annotation, 'title:"newannotation" archived:true\n');
      expect(fast().exitCode).toBe(1);
      const renamed = runBin(NATIVE_BIN, ["find", "newannotation", "--json"], env);
      expect(JSON.parse(renamed.stdout)).toMatchObject({ total: 1, results: [{ id: "agychat" }] });
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  }, 15_000);

  test.skipIf(!HAS_BINARIES)("matches sessions-core output across find, index --status, stars, filters, CJK, and --json", () => {
    const home = mkdtempSync(join(tmpdir(), "sessions-native-parity-"));
    try {
      const claudeDir = join(home, ".claude", "projects", "-tmp-proj");
      const codexDir = join(home, ".codex", "sessions", "2026", "12", "08");
      const dataDir = join(home, ".local", "share", "session-snapshots");
      mkdirSync(claudeDir, { recursive: true });
      mkdirSync(codexDir, { recursive: true });
      mkdirSync(dataDir, { recursive: true });

      const pad = "x".repeat(2200);
      writeFileSync(
        join(claudeDir, "11111111-1111-4111-8111-111111111111.jsonl"),
        [
          JSON.stringify({
            type: "user",
            sessionId: "11111111-1111-4111-8111-111111111111",
            cwd: "/tmp/proj",
            timestamp: "2026-12-08T10:00:00.000Z",
            message: { role: "user", content: "排查 DataMax 数据服务推数超时问题" },
          }),
          JSON.stringify({
            type: "assistant",
            sessionId: "11111111-1111-4111-8111-111111111111",
            cwd: "/tmp/proj",
            timestamp: "2026-12-08T10:01:00.000Z",
            message: { role: "assistant", model: "claude-opus-4-6", content: [{ type: "text", text: `已定位 StarRocks 连接池耗尽。${pad}` }] },
          }),
        ].join("\n") + "\n",
      );

      writeFileSync(
        join(codexDir, "rollout-2026-12-08T11-00-00-22222222-2222-4222-8222-222222222222.jsonl"),
        [
          JSON.stringify({
            type: "session_meta",
            timestamp: "2026-12-08T11:00:00.000Z",
            payload: { id: "22222222-2222-4222-8222-222222222222", cwd: "/tmp/other" },
          }),
          JSON.stringify({
            type: "response_item",
            timestamp: "2026-12-08T11:00:01.000Z",
            payload: { type: "message", role: "user", content: [{ type: "input_text", text: "优化 datamax 索引性能与内存占用" }] },
          }),
          JSON.stringify({
            type: "response_item",
            timestamp: "2026-12-08T11:00:05.000Z",
            payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: `已完成原生 C 加速方案。${pad}` }] },
          }),
        ].join("\n") + "\n",
      );

      writeFileSync(
        join(dataDir, "stars.json"),
        JSON.stringify({
          "11111111-1111-4111-8111-111111111111": { starred: true, note: "重点案例", added: "2026-12-08 10:05" },
        }),
      );

      const env = {
        HOME: home,
        SESSIONS_NO_DAEMON: "1",
        SESSIONS_CORE_BIN: CORE_BIN,
        CLAUDE_CODE_SESSION_ID: "",
        ANTIGRAVITY_CONVERSATION_ID: "",
      };

      // Initial sync & cache population via sessions-core
      const init = runBin(CORE_BIN, ["find", "datamax"], env);
      expect(init.exitCode).toBe(0);
      expect(init.stdout).toContain("共 2 个匹配 session");

      const cases: string[][] = [
        ["--version"],
        ["--help"],
        ["stars"],
        ["index", "--status"],
        ["index", "--status", "--json"],
        ["find", "datamax"],
        ["find", "datamax", "--json"],
        ["find", "数据服务"],
        ["find", "数据服务", "--json"],
        ["find", "datamax", "--tool", "claude"],
        ["find", "datamax", "--cwd", "/tmp/proj"],
        ["find", "datamax", "--since", "2026-12-01", "--sort", "time"],
        ["find", "StarRocks", "重点案例"],
        ["find", "nomatchtoken98765"],
        ["find", "nomatchtoken98765", "--json"],
      ];

      for (const args of cases) {
        const core = runBin(CORE_BIN, args, env);
        const nat = runBin(NATIVE_BIN, args, env);
        expect(nat.exitCode).toBe(core.exitCode);
        if (args.includes("--json")) {
          expect(JSON.parse(nat.stdout)).toEqual(JSON.parse(core.stdout));
        } else {
          expect(nat.stdout).toBe(core.stdout);
        }
      }
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });
});
