import { describe, expect, test } from "bun:test";
import { isSessionClient, isSessionView, isStatus, isTool, parseDashboardSettings, parseSearchEnvelope, parseSessionsEnvelope, parseTranscriptView, SESSION_CLIENTS, STATUSES, toolLabel, TOOLS } from "../src/contracts.ts";

describe("shared contracts", () => {
  test("accept only supported tools, clients, and statuses", () => {
    expect(TOOLS).toEqual(["claude", "codex", "pi", "agy", "chatgpt"]);
    expect(SESSION_CLIENTS).toEqual(["cli", "app", "work"]);
    expect(STATUSES).toEqual(["", "todo", "in progress", "review", "blocked", "done", "archived"]);
    expect(isTool("codex")).toBe(true);
    expect(isTool("agy")).toBe(true);
    expect(isTool("other")).toBe(false);
    expect(isSessionClient("cli")).toBe(true);
    expect(isSessionClient("app")).toBe(true);
    expect(isSessionClient("web")).toBe(false);
    expect(toolLabel({ tool: "agy", client: "cli" })).toBe("agy cli");
    expect(toolLabel({ tool: "agy", client: "app" })).toBe("agy app");
    expect(toolLabel({ tool: "agy" })).toBe("agy");
    expect(toolLabel({ tool: "claude", client: "cli" })).toBe("claude");
    expect(isStatus("review")).toBe(true);
    expect(isStatus("waiting")).toBe(false);
  });

  test("validates optional session client on SessionView", () => {
    const base = {
      id: "agy-1", tool: "agy", source_path: "/tmp/t.jsonl", cwd: "/tmp", name: "t", first_msg: "hi",
      mtime: 1, birth: 1, size_kb: 1, model: "m", starred: false, star_note: "", archived: false, status: "",
      resume_command: "agy -r agy-1",
    };
    expect(isSessionView(base)).toBe(true);
    expect(isSessionView({ ...base, client: "cli" })).toBe(true);
    expect(isSessionView({ ...base, client: "app", resume_command: undefined, primary_action: { kind: "path", value: "/tmp/t.jsonl" } })).toBe(true);
    expect(isSessionView({ ...base, client: "desktop" })).toBe(false);
  });

  test("reject malformed HTTP boundary values", () => {
    expect(() => parseSessionsEnvelope({ generatedAt: "now", home: "/home/me", sessions: [{}] })).toThrow("响应无效");
    expect(() => parseSessionsEnvelope({ generatedAt: "now", sessions: [] })).toThrow("响应无效");
    expect(() => parseTranscriptView({ messages: [{ role: "system", text: "hidden", timestamp: "" }] })).toThrow("响应无效");
    expect(() => parseSearchEnvelope({ total: 1, results: [{}] })).toThrow("响应无效");
  });
});

describe("dashboard settings", () => {
  test.each(["", "2026-07-01", "2024-02-29", "0099-01-01"])("accepts saved calendar date %s", (date) => {
    expect(parseDashboardSettings({ claudeResumeCutoff: date, ignored: true })).toEqual({ claudeResumeCutoff: date });
  });
  test.each([null, { claudeResumeCutoff: null }, {}, { claudeResumeCutoff: 1 }, ...["2026-02-30", "2025-02-29", "2026-13-01", "2026-7-01", "2026-07-01T00:00:00Z"].map((date) => ({ claudeResumeCutoff: date }))])("rejects invalid settings %j", (value) => {
    expect(() => parseDashboardSettings(value)).toThrow();
  });
});
