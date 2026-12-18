import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  chatgptMirrorDirectory,
  discoverActiveTppFromCodexDb,
  parseArchivedTppItem,
  projectChatGptConversation,
  syncChatGptWork,
} from "../src/chatgptSync.ts";

const tempDirs: string[] = [];
function makeTmpDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "chatgpt-sync-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    const dir = tempDirs.pop()!;
    try { rmSync(dir, { recursive: true, force: true }); } catch {}
  }
});

function createCodexFixture(home: string, rows: Array<{
  id: string;
  title: string;
  sourceKind: string;
  origin: string | null;
  updatedAt: number;
  missing?: number;
}>, watermark = 1797500000): void {
  const sqliteDir = join(home, ".codex", "sqlite");
  mkdirSync(sqliteDir, { recursive: true });
  const dbPath = join(sqliteDir, "codex.db");
  try { rmSync(dbPath, { force: true }); } catch {}
  const db = new Database(dbPath);
  db.exec(`
    CREATE TABLE local_thread_catalog_sync_state (
      host_id TEXT PRIMARY KEY,
      watermark_updated_at REAL
    );
    CREATE TABLE local_thread_catalog (
      host_id TEXT NOT NULL,
      thread_id TEXT NOT NULL,
      display_title TEXT NOT NULL,
      source_created_at REAL NOT NULL,
      source_updated_at REAL NOT NULL,
      cwd TEXT,
      source_kind TEXT NOT NULL,
      missing_candidate INTEGER NOT NULL DEFAULT 0,
      project_id TEXT,
      conversation_origin TEXT,
      PRIMARY KEY (host_id, thread_id)
    );
  `);
  db.query("INSERT INTO local_thread_catalog_sync_state (host_id, watermark_updated_at) VALUES (?, ?)").run("chatgpt:acct:user", watermark);
  const stmt = db.query(`
    INSERT INTO local_thread_catalog
      (host_id, thread_id, display_title, source_created_at, source_updated_at, cwd, source_kind, missing_candidate, project_id, conversation_origin)
    VALUES ('chatgpt:acct:user', ?, ?, ?, ?, NULL, ?, ?, NULL, ?)
  `);
  for (const r of rows) {
    stmt.run(r.id, r.title, r.updatedAt - 60, r.updatedAt, r.sourceKind, r.missing ?? 0, r.origin);
  }
  db.close();
}

function makeConversationPayload(id: string, title: string, updatedAt: number, archived = false) {
  return {
    conversation_id: id,
    title,
    create_time: updatedAt - 100,
    update_time: updatedAt,
    is_archived: archived,
    default_model_slug: "gpt-6.3-astra-wm",
    current_node: "n5",
    mapping: {
      root: { id: "root", parent: null, children: ["n1"] },
      n1: {
        id: "n1",
        parent: "root",
        message: {
          author: { role: "user" },
          create_time: updatedAt - 90,
          content: { content_type: "text", parts: ["调研 Software Factory"] },
        },
      },
      abandoned: {
        id: "abandoned",
        parent: "n1",
        message: {
          author: { role: "assistant" },
          create_time: updatedAt - 85,
          content: { content_type: "text", parts: ["废弃分支不应出现"] },
        },
      },
      n2: {
        id: "n2",
        parent: "n1",
        message: {
          author: { role: "assistant" },
          create_time: updatedAt - 80,
          content: {
            content_type: "thoughts",
            thoughts: [{ summary: "先检索", content: "对比 Shopify 与 Warp" }],
          },
        },
      },
      n3: {
        id: "n3",
        parent: "n2",
        message: {
          author: { role: "assistant" },
          recipient: "container.exec",
          create_time: updatedAt - 70,
          content: { content_type: "code", text: "ls -la" },
        },
      },
      n4: {
        id: "n4",
        parent: "n3",
        message: {
          author: { role: "tool", name: "container.exec" },
          create_time: updatedAt - 60,
          content: { content_type: "execution_output", text: "README.md" },
        },
      },
      n5: {
        id: "n5",
        parent: "n4",
        message: {
          author: { role: "assistant" },
          create_time: updatedAt - 50,
          content: { content_type: "text", parts: ["总结如下\ue200cite\ue202turn0search0\ue201。"] },
        },
      },
    },
  };
}

describe("chatgptSync privacy & projection", () => {
  test("parseArchivedTppItem rejects non-tpp, temporary, and do-not-remember conversations", () => {
    expect(parseArchivedTppItem({ id: "6b195f58-aaaa-bbbb-cccc-111111111111", conversation_origin: null, title: "私密日记" })).toBeNull();
    expect(parseArchivedTppItem({ id: "6b195f58-aaaa-bbbb-cccc-111111111111", conversation_origin: "web", title: "普通会话" })).toBeNull();
    expect(parseArchivedTppItem({ id: "6b195f58-aaaa-bbbb-cccc-111111111111", conversation_origin: "tpp", is_temporary_chat: true })).toBeNull();
    expect(parseArchivedTppItem({ id: "6b195f58-aaaa-bbbb-cccc-111111111111", conversation_origin: "tpp", is_do_not_remember: true })).toBeNull();

    const ok = parseArchivedTppItem({
      id: "6b195f58-aaaa-bbbb-cccc-111111111111",
      conversation_origin: "tpp",
      is_archived: true,
      title: "归档 Work 会话",
      create_time: "2026-12-09T14:00:00Z",
      update_time: "2026-12-09T14:04:03.420042Z",
    });
    expect(ok).not.toBeNull();
    expect(ok?.origin).toBe("tpp");
    expect(ok?.archived).toBe(true);
    expect(ok?.title).toBe("归档 Work 会话");
  });

  test("discoverActiveTppFromCodexDb only discovers tpp non-missing sessions", () => {
    const root = makeTmpDir();
    createCodexFixture(root, [
      { id: "6b239637-5450-83e8-b97b-371279553edb", title: "Work 会话", sourceKind: "chatgpt", origin: "tpp", updatedAt: 1797500000 },
      { id: "6b1f4de9-7cdc-83e8-9148-c1272273053e", title: "普通个人会话", sourceKind: "chatgpt", origin: null, updatedAt: 1797500001 },
      { id: "6b239637-0000-0000-0000-000000000000", title: "已丢失 Work", sourceKind: "chatgpt", origin: "tpp", updatedAt: 1797500002, missing: 1 },
    ]);
    const res = discoverActiveTppFromCodexDb(root, join(root, "snap"));
    expect(res.watermark).toBe(1797500000);
    expect(res.candidates.map((c) => c.id)).toEqual(["6b239637-5450-83e8-b97b-371279553edb"]);
  });

  test("projectChatGptConversation follows current_node chain and strips citations", () => {
    const candidate = {
      id: "6b239637-5450-83e8-b97b-371279553edb",
      origin: "tpp" as const,
      archived: false,
      createdAt: 1797499900,
      updatedAt: 1797500000,
      title: "调研 Software Factory",
      cwd: "?",
    };
    const projected = projectChatGptConversation(makeConversationPayload(candidate.id, candidate.title, 1797500000), candidate);
    expect(projected).not.toBeNull();
    expect(projected!.events.map((e) => e.type)).toEqual(["user", "thinking", "tool_call", "tool_output", "assistant"]);
    expect(projected!.events.some((e) => e.text.includes("废弃分支"))).toBe(false);
    expect(projected!.events[4]!.text).toBe("总结如下。");
  });

  test("syncChatGptWork syncs active + archived tpp, reuses on active->archived transition, and preserves mirror on 401", async () => {
    const root = makeTmpDir();
    const dataDir = join(root, "data");
    const activeId = "6b239637-5450-83e8-b97b-371279553edb";
    const archivedId = "6b195f58-aaaa-bbbb-cccc-111111111111";
    createCodexFixture(root, [
      { id: activeId, title: "调研 Software Factory", sourceKind: "chatgpt", origin: "tpp", updatedAt: 1797500000 },
      { id: "6b1f4de9-7cdc-83e8-9148-c1272273053e", title: "普通个人会话", sourceKind: "chatgpt", origin: null, updatedAt: 1797500005 },
    ], 1797500000);

    const requestedUrls: string[] = [];
    const mockFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes("/conversations?")) {
        expect(url).toContain("is_archived=true");
        expect(url).toContain("conversation_origin=tpp");
        return new Response(JSON.stringify({
          total: 2,
          limit: 100,
          offset: 0,
          items: [
            { id: archivedId, conversation_origin: "tpp", is_archived: true, title: "归档 Work", create_time: 1797400000, update_time: 1797400100 },
            // Even if server leaked a non-tpp item, boundary parser must drop it
            { id: "6b000000-0000-0000-0000-000000000001", conversation_origin: null, is_archived: true, title: "隐私归档", create_time: 1797400000, update_time: 1797400100 },
          ],
        }), { status: 200 });
      }
      if (url.endsWith(`/conversation/${activeId}`)) {
        return new Response(JSON.stringify(makeConversationPayload(activeId, "调研 Software Factory", 1797500000, false)), { status: 200 });
      }
      if (url.endsWith(`/conversation/${archivedId}`)) {
        return new Response(JSON.stringify(makeConversationPayload(archivedId, "归档 Work", 1797400100, true)), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    }) as typeof fetch;

    const r1 = await syncChatGptWork({
      home: root,
      dataDirectory: dataDir,
      authOverride: { accessToken: "tok", accountId: "acct" },
      fetchImpl: mockFetch,
      nowMs: 1_000_000,
    });
    expect(r1.fetched).toBe(2);
    expect(r1.failed).toBe(0);
    const mirrorDir = chatgptMirrorDirectory(dataDir);
    expect(existsSync(join(mirrorDir, `${activeId}.jsonl.zst`))).toBe(true);
    expect(existsSync(join(mirrorDir, `${archivedId}.jsonl.zst`))).toBe(true);
    expect(existsSync(join(mirrorDir, "6b000000-0000-0000-0000-000000000001.jsonl.zst"))).toBe(false);

    // Verify zstd content decompresses to clean JSONL
    const raw = Buffer.from(Bun.zstdDecompressSync(readFileSync(join(mirrorDir, `${activeId}.jsonl.zst`)))).toString("utf8");
    const lines = raw.trim().split("\n").map((l) => JSON.parse(l));
    expect(lines[0].type).toBe("meta");
    expect(lines[0].origin).toBe("tpp");
    expect(lines.length).toBe(6);

    // Second run with no changes: 0 network calls
    requestedUrls.length = 0;
    const r2 = await syncChatGptWork({
      home: root,
      dataDirectory: dataDir,
      authOverride: { accessToken: "tok", accountId: "acct" },
      fetchImpl: mockFetch,
      nowMs: 1_001_000,
    });
    expect(r2.skipped).toBe(true);
    expect(requestedUrls.length).toBe(0);

    // Transition: activeId moves from codex.db to archived list with SAME updatedAt -> 0 body re-downloads
    createCodexFixture(root, [], 1797500010);
    requestedUrls.length = 0;
    const transitionFetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      if (url.includes("/conversations?")) {
        return new Response(JSON.stringify({
          total: 2,
          limit: 100,
          offset: 0,
          items: [
            { id: activeId, conversation_origin: "tpp", is_archived: true, title: "调研 Software Factory", create_time: 1797499900, update_time: 1797500000 },
            { id: archivedId, conversation_origin: "tpp", is_archived: true, title: "归档 Work", create_time: 1797400000, update_time: 1797400100 },
          ],
        }), { status: 200 });
      }
      throw new Error(`unexpected body fetch: ${url}`);
    }) as typeof fetch;

    const r3 = await syncChatGptWork({
      home: root,
      dataDirectory: dataDir,
      force: true,
      authOverride: { accessToken: "tok", accountId: "acct" },
      fetchImpl: transitionFetch,
      nowMs: 5_000_000,
    });
    expect(r3.fetched).toBe(0);
    expect(r3.reused).toBe(2);
    expect(requestedUrls.length).toBe(1);

    // 401 auth expired: existing mirrors preserved
    const authPath = join(root, ".codex", "auth.json");
    writeFileSync(authPath, JSON.stringify({ tokens: { access_token: "expired", account_id: "acct" } }));
    const authBefore = readFileSync(authPath, "utf8");
    const r4 = await syncChatGptWork({
      home: root,
      dataDirectory: dataDir,
      force: true,
      fetchImpl: (async () => new Response("unauthorized", { status: 401 })) as unknown as typeof fetch,
      nowMs: 9_000_000,
    });
    expect(r4.authError).toBeDefined();
    expect(existsSync(join(mirrorDir, `${activeId}.jsonl.zst`))).toBe(true);
    expect(readFileSync(authPath, "utf8")).toBe(authBefore);
  });
});
