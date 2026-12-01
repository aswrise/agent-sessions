import { appendFileSync, mkdtempSync, readFileSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, test } from "bun:test";
import { SessionCatalog } from "../src/catalog.ts";
import { formatResumeCommand } from "../src/resume.ts";
import { startServer } from "../src/server.ts";
import { fixtureHome } from "./fixture-home.ts";

const stops: (() => void)[] = [];
afterEach(() => stops.splice(0).forEach((stop) => stop()));

async function setup() {
  const fixture = fixtureHome();
  const server = startServer({ catalog: new SessionCatalog({ home: fixture.home }), port: 0, nonce: "fixture-nonce", html: "<!doctype html><main>fixture app</main>", platform: "linux", home: fixture.home });
  stops.push(() => { server.stop(true); fixture.cleanup(); });
  return { home: fixture.home, base: `http://127.0.0.1:${server.port}` };
}

describe("resume commands", () => {
  test("quotes POSIX and native Windows PowerShell values", () => {
    const session = { tool: "pi", id: "id'; touch nope", cwd: "/tmp/a b's", model: "provider/model x" } as const;
    expect(formatResumeCommand(session, "linux")).toBe("cd -- '/tmp/a b'\"'\"'s' && pi --session 'id'\"'\"'; touch nope' --model 'provider/model x'");
    expect(formatResumeCommand(session, "win32")).toBe("Set-Location -LiteralPath '/tmp/a b''s'; if ($?) { & 'pi' '--session' 'id''; touch nope' '--model' 'provider/model x' }");
    expect(() => formatResumeCommand({ ...session, id: "bad\0id" }, "linux")).toThrow("NUL");
  });

  test("restores Codex thinking level", () => {
    expect(formatResumeCommand({ tool: "codex", id: "codex-id", cwd: "/tmp", model: "gpt-fixture", thinking_level: "high" }, "linux"))
      .toBe("cd -- /tmp && codex resume codex-id -m gpt-fixture -c 'model_reasoning_effort=\"high\"'");
  });

  test("restores Claude effort", () => {
    expect(formatResumeCommand({ tool: "claude", id: "claude-id", cwd: "/tmp", model: "claude-fixture", thinking_level: "medium" }, "linux"))
      .toBe("cd -- /tmp && claude -r claude-id --model claude-fixture --effort medium");
  });
});

describe("Bun HTTP seam", () => {
  test("serves the app, list, detail, and nonce health over GET", async () => {
    const { base, home } = await setup();
    expect(await (await fetch(base + "/")).text()).toContain("fixture app");
    expect((await fetch(base + "/health?nonce=fixture-nonce")).status).toBe(200);
    expect((await fetch(base + "/health?nonce=wrong")).status).toBe(404);
    expect((await fetch(base + "/", { method: "HEAD" })).status).toBe(404);
    const envelope = await (await fetch(base + "/api/sessions?fresh=1")).json();
    expect(envelope.sessions.map(({ id }: { id: string }) => id)).toEqual(["pi-c", "codex-b", "claude-a"]);
    expect(envelope.sessions.find(({ id }: { id: string }) => id === "codex-b").source_path)
      .toBe(join(home, ".codex/sessions/2026/07/14/rollout-codex-b.jsonl"));
    expect(envelope.generatedAt).toBeString();
    expect(envelope.home).toBe(home);
    const detail = await (await fetch(base + "/api/session?id=codex-b")).json();
    expect(detail.id).toBe("codex-b");
    expect(detail.messages).toHaveLength(2);
    expect(detail.resume_command).toBe("cd -- /tmp/beta && codex resume codex-b -m gpt-fixture -c 'model_reasoning_effort=\"high\"'");
  });

  test("validates routes and applies mutations", async () => {
    const { base } = await setup();
    expect((await fetch(base + "/missing")).status).toBe(404);
    expect((await fetch(base + "/api/session?id=missing")).status).toBe(404);
    expect((await fetch(base + "/star", { method: "POST", body: "{" })).status).toBe(400);
    expect((await fetch(base + "/star", { method: "POST", body: JSON.stringify({ star: true }) })).status).toBe(400);
    expect((await fetch(base + "/star", { method: "POST", body: JSON.stringify({ id: "codex-b", status: "waiting" }) })).status).toBe(400);
    const badPin = await fetch(base + "/star", { method: "POST", body: JSON.stringify({ id: "codex-b", pin: "yes" }) });
    expect(badPin.status).toBe(400);
    expect(await badPin.json()).toEqual({ error: "pin 必须是 boolean" });
    expect((await fetch(base + "/star", { method: "POST", body: JSON.stringify({ id: "missing", star: true }) })).status).toBe(404);
    expect((await fetch(base + "/star", { method: "POST", body: JSON.stringify({ id: "codex-b", star: true, note: "kept", archive: true, pin: true, status: "done" }) })).status).toBe(200);
    expect((await fetch(base + "/rename", { method: "POST", body: JSON.stringify({ id: "claude-a", name: "HTTP name" }) })).status).toBe(200);
    expect((await fetch(base + "/api/star", { method: "POST", body: JSON.stringify({ id: "codex-b", star: true }) })).status).toBe(404);
    const rows = (await (await fetch(base + "/api/sessions?fresh=1")).json()).sessions;
    expect(rows.find(({ id }: { id: string }) => id === "codex-b"))
      .toMatchObject({ starred: true, star_note: "kept", archived: true, pinned: true, status: "done", name: "Codex explicit" });
    expect(rows.find(({ id }: { id: string }) => id === "claude-a")).toMatchObject({ name: "HTTP name" });
  });

  test("searches readable Transcript text through a validated GET route", async () => {
    const { base } = await setup();
    const response = await fetch(base + "/api/search?q=FIXTURE-ASSISTANT-CODEX&limit=10");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({
      total: 1,
      results: [{ id: "codex-b", snippet: "fixture-assistant-codex", resume_command: "cd -- /tmp/beta && codex resume codex-b -m gpt-fixture -c 'model_reasoning_effort=\"high\"'",
        match: { tier: 2, best: [{ kind: "assistant", thread: "main", snippet: "fixture-assistant-codex" }] } }],
      coverage: { matched_files: 1, unreadable_files: 0 },
    });
    const phrase = await (await fetch(base + "/api/search?q=" + encodeURIComponent("fixture-user-claude fixture-child-output"))).json();
    expect(phrase.total).toBe(0);
    expect((await fetch(base + "/api/search")).status).toBe(400);
    expect((await fetch(base + "/api/search?q=fixture&limit=0")).status).toBe(400);
    expect((await fetch(base + "/api/search?q=fixture&limit=501")).status).toBe(200);
    expect((await fetch(base + "/api/search?q=fixture&limit=1.5")).status).toBe(400);
    expect((await fetch(base + "/api/search?q=fixture&offset=-1")).status).toBe(400);
    expect((await fetch(base + "/api/search?q=fixture&tool=unknown")).status).toBe(400);
    const page1 = await (await fetch(base + "/api/search?q=fixture&limit=1&offset=0")).json();
    const page2 = await (await fetch(base + "/api/search?q=fixture&limit=2&offset=1")).json();
    expect(page1.total).toBe(3);
    expect(page1.results).toHaveLength(1);
    expect(page2.total).toBe(3);
    expect(page2.results).toHaveLength(2);
    expect(page2.results.map((r: { id: string }) => r.id)).not.toContain(page1.results[0].id);
    const onlyCodex = await (await fetch(base + "/api/search?q=fixture&tool=codex")).json();
    expect(onlyCodex.results.map((r: { id: string }) => r.id)).toEqual(["codex-b"]);
  });

  test("returns safe JSON when detail parsing fails", async () => {
    const catalog = {
      list: async () => [],
      detail: async () => { throw new Error("private parser detail"); },
    } as unknown as SessionCatalog;
    const server = startServer({ catalog, port: 0, platform: "linux" });
    stops.push(() => server.stop(true));
    const response = await fetch(`http://127.0.0.1:${server.port}/api/session?id=broken`);
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "操作失败" });
  });

  test("returns a safe 500 when persistence fails", async () => {
    const fixture = fixtureHome();
    const data = join(fixture.home, ".local/share/session-snapshots");
    rmSync(data, { recursive: true });
    mkdirSync(dirname(data), { recursive: true });
    writeFileSync(data, "not a directory");
    const server = startServer({ catalog: new SessionCatalog({ home: fixture.home }), port: 0, nonce: "n", html: "ok", platform: "linux" });
    stops.push(() => { server.stop(true); fixture.cleanup(); });
    const response = await fetch(`http://127.0.0.1:${server.port}/star`, { method: "POST", body: JSON.stringify({ id: "claude-a", star: false }) });
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "操作失败" });
  });

  test("previews local file:// markdown links with UTF-8 paths and fragments, and rejects remote or unlinked targets", async () => {
    const { base, home } = await setup();
    const doc = join(home, "详细解读访谈演讲.md");
    const secret = join(home, "unlinked.md");
    writeFileSync(doc, "# 访谈解读\n\n正文内容");
    writeFileSync(secret, "secret");
    const fileHref = `${pathToFileURL(doc).href}#L10-L20`;
    appendFileSync(join(home, ".claude/projects/-tmp-alpha/claude-a.jsonl"), JSON.stringify({
      type: "assistant",
      sessionId: "claude-a",
      timestamp: "2026-11-25T10:00:00Z",
      message: { role: "assistant", content: [{ type: "text", text: `见 [详细解读访谈演讲.md](${fileHref}) 与 [remote](file://evil-host/tmp/a.md) 与 [web](https://example.com/a.md)` }] },
    }) + "\n");

    const ok = await fetch(`${base}/api/file-preview?${new URLSearchParams({ id: "claude-a", href: fileHref })}`);
    expect(ok.status).toBe(200);
    expect(await ok.json()).toMatchObject({ path: doc, extension: ".md", content: "# 访谈解读\n\n正文内容" });

    const unlinked = await fetch(`${base}/api/file-preview?${new URLSearchParams({ id: "claude-a", href: pathToFileURL(secret).href })}`);
    expect(unlinked.status).toBe(403);

    const remote = await fetch(`${base}/api/file-preview?${new URLSearchParams({ id: "claude-a", href: "file://evil-host/tmp/a.md" })}`);
    expect(remote.status).toBe(403);

    const web = await fetch(`${base}/api/file-preview?${new URLSearchParams({ id: "claude-a", href: "https://example.com/a.md" })}`);
    expect(web.status).toBe(400);
  });
});

describe("service settings", () => {
  test("shares disk settings across clients and service restarts without listing Sessions", async () => {
    const directory = mkdtempSync(join(tmpdir(), "settings-http-"));
    let server!: ReturnType<typeof startServer>;
    const start = () => {
      const catalog = new SessionCatalog({ home: directory, dataDirectory: directory });
      catalog.list = async () => { throw new Error("must not scan histories"); };
      server = startServer({ catalog, port: 0 });
      return `http://127.0.0.1:${server.port}/api/settings`;
    };
    let url = start();
    stops.push(() => { server.stop(true); rmSync(directory, { recursive: true, force: true }); });
    const post = (body: string) => fetch(url, { method: "POST", body });
    expect(await (await fetch(url)).json()).toEqual({ claudeResumeCutoff: "" });
    expect(await (await post(JSON.stringify({ claudeResumeCutoff: "2026-07-01" }))).json()).toEqual({ claudeResumeCutoff: "2026-07-01" });
    const saved = readFileSync(join(directory, "settings.json"), "utf8");
    for (const body of ["{", "[]", "null", "{}", '{"claudeResumeCutoff":"2026-02-30"}']) {
      expect((await post(body)).status).toBe(400);
      expect(readFileSync(join(directory, "settings.json"), "utf8")).toBe(saved);
    }
    server.stop(true); url = start();
    expect(await (await fetch(url)).json()).toEqual({ claudeResumeCutoff: "2026-07-01" });
    await post('{"claudeResumeCutoff":""}');
    server.stop(true); url = start();
    expect(await (await fetch(url)).json()).toEqual({ claudeResumeCutoff: "" });
    for (const corrupt of ["{", '{"claudeResumeCutoff":"2026-02-30"}']) {
      writeFileSync(join(directory, "settings.json"), corrupt);
      expect(await (await fetch(url)).json()).toEqual({ error: "操作失败" });
      expect((await fetch(url)).status).toBe(500);
    }
    expect((await post('{"claudeResumeCutoff":"2024-02-29"}')).status).toBe(200);
    rmSync(join(directory, "settings.json")); mkdirSync(join(directory, "settings.json"));
    expect((await fetch(url)).status).toBe(500);
    const failed = await post('{"claudeResumeCutoff":""}');
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "操作失败" });
  });
});
