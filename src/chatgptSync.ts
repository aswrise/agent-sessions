import { Database } from "bun:sqlite";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { basename, join } from "node:path";

export const CHATGPT_MIRROR_DIR = "chatgpt-mirror";
export const SYNC_STATE_FILE = ".sync-state.json";
export const SYNC_LOCK_FILE = ".sync.lock";

export const ACTIVE_COOLDOWN_MS = 5 * 60 * 1000;
export const ARCHIVED_COOLDOWN_MS = 30 * 60 * 1000;
const LOCK_STALE_MS = 10 * 60 * 1000;
const DEFAULT_CONCURRENCY = 4;
const ARCHIVED_PAGE_LIMIT = 100;
const CHATGPT_API_BASE = "https://chatgpt.com/backend-api";

export type ChatGptWorkCandidate = {
  id: string;
  origin: "tpp";
  archived: boolean;
  createdAt: number;
  updatedAt: number;
  title: string;
  cwd: string;
  projectId?: string;
};

export type ChatGptMirrorMeta = {
  type: "meta";
  version: 1;
  id: string;
  origin: "tpp";
  archived: boolean;
  title: string;
  model: string;
  created_at: number;
  updated_at: number;
  cwd: string;
  project_id?: string;
};

export type ChatGptMirrorEvent = {
  type: "user" | "assistant" | "thinking" | "tool_call" | "tool_output";
  text: string;
  tool?: string;
  timestamp: string;
};

export type ChatGptSyncState = {
  version: 1;
  lastRunAtMs: number;
  codexDbWatermark: number;
  archivedCheckedAtMs: number;
  archivedTotal: number;
  archivedTopUpdatedAt: number;
  synced: Record<string, { updatedAt: number; archived: boolean }>;
};

export type ChatGptSyncSummary = {
  skipped: boolean;
  reason?: string;
  activeDiscovered: number;
  archivedDiscovered: number;
  fetched: number;
  reused: number;
  failed: number;
  authError?: string;
  errors: string[];
};

export type ChatGptAuth = {
  accessToken: string;
  accountId: string;
};

export type ChatGptSyncOptions = {
  home: string;
  dataDirectory: string;
  force?: boolean;
  includeArchived?: boolean;
  limit?: number;
  concurrency?: number;
  nowMs?: number;
  fetchImpl?: typeof fetch;
  authOverride?: ChatGptAuth | null;
  apiBase?: string;
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const str = (value: unknown): string => (typeof value === "string" ? value : "");

const num = (value: unknown): number =>
  typeof value === "number" && Number.isFinite(value) ? value : 0;

export function chatgptMirrorDirectory(dataDirectory: string): string {
  return join(dataDirectory, CHATGPT_MIRROR_DIR);
}

export function codexDbPath(home: string): string {
  return join(home, ".codex", "sqlite", "codex.db");
}

export function codexAuthPath(home: string): string {
  return join(home, ".codex", "auth.json");
}

export function parseIsoOrEpoch(value: unknown): number {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && value.trim()) {
    const ms = Date.parse(value);
    if (Number.isFinite(ms)) return ms / 1000;
  }
  return 0;
}

function emptySyncState(): ChatGptSyncState {
  return {
    version: 1,
    lastRunAtMs: 0,
    codexDbWatermark: 0,
    archivedCheckedAtMs: 0,
    archivedTotal: -1,
    archivedTopUpdatedAt: 0,
    synced: {},
  };
}

export function readSyncState(mirrorDir: string): ChatGptSyncState {
  const path = join(mirrorDir, SYNC_STATE_FILE);
  if (!existsSync(path)) return emptySyncState();
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(parsed) || parsed.version !== 1 || !isRecord(parsed.synced)) return emptySyncState();
    const synced: Record<string, { updatedAt: number; archived: boolean }> = {};
    for (const [id, entry] of Object.entries(parsed.synced)) {
      if (isRecord(entry) && typeof entry.updatedAt === "number" && Number.isFinite(entry.updatedAt)) {
        synced[id] = { updatedAt: entry.updatedAt, archived: Boolean(entry.archived) };
      }
    }
    return {
      version: 1,
      lastRunAtMs: num(parsed.lastRunAtMs),
      codexDbWatermark: num(parsed.codexDbWatermark),
      archivedCheckedAtMs: num(parsed.archivedCheckedAtMs),
      archivedTotal: typeof parsed.archivedTotal === "number" ? parsed.archivedTotal : -1,
      archivedTopUpdatedAt: num(parsed.archivedTopUpdatedAt),
      synced,
    };
  } catch {
    return emptySyncState();
  }
}

function writeFileAtomic(target: string, data: string | Uint8Array, mode = 0o600): void {
  const tmp = `${target}.tmp.${process.pid}.${Date.now()}`;
  writeFileSync(tmp, data, { mode });
  try { chmodSync(tmp, mode); } catch {}
  renameSync(tmp, target);
}

function writeSyncState(mirrorDir: string, state: ChatGptSyncState): void {
  writeFileAtomic(join(mirrorDir, SYNC_STATE_FILE), JSON.stringify(state, null, 2) + "\n", 0o600);
}

/**
 * Pure boundary parser for archived ChatGPT Work items.
 * Hard privacy invariant: rejects anything without conversation_origin === "tpp",
 * temporary chats, or do-not-remember chats.
 */
export function parseArchivedTppItem(raw: unknown): ChatGptWorkCandidate | null {
  if (!isRecord(raw)) return null;
  if (raw.conversation_origin !== "tpp") return null;
  if (raw.is_temporary_chat === true || raw.is_do_not_remember === true) return null;
  const id = str(raw.id).trim();
  if (!id || !/^[a-zA-Z0-9_-]{8,128}$/.test(id)) return null;
  const createdAt = parseIsoOrEpoch(raw.create_time);
  const updatedAt = parseIsoOrEpoch(raw.update_time) || createdAt;
  const title = str(raw.title).trim();
  const projectId = str(raw.gizmo_id).startsWith("g-p-") ? str(raw.gizmo_id) : undefined;
  return {
    id,
    origin: "tpp",
    archived: true,
    createdAt,
    updatedAt,
    title,
    cwd: "?",
    ...(projectId ? { projectId } : {}),
  };
}

/** Strip ChatGPT private-use citation markers (\ue200...\ue201) to keep FTS tokens clean. */
function cleanChatGptText(text: string): string {
  return text
    .replace(/\ue200[^\ue201]*\ue201/g, "")
    .replace(/[\ue200-\ue20f]/g, "")
    .trim();
}

function extractPartsText(parts: unknown): string {
  if (!Array.isArray(parts)) return "";
  const chunks: string[] = [];
  for (const part of parts) {
    if (typeof part === "string") {
      if (part.trim()) chunks.push(part);
    } else if (isRecord(part)) {
      const text = str(part.text) || str(part.content);
      if (text.trim()) chunks.push(text);
    }
  }
  return cleanChatGptText(chunks.join("\n"));
}

function epochToIso(epochSec: number): string {
  if (!Number.isFinite(epochSec) || epochSec <= 0) return "";
  return new Date(epochSec * 1000).toISOString();
}

/**
 * Pure projection of a raw ChatGPT backend-api conversation payload along its active
 * `current_node` chain into normalized mirror metadata + events.
 */
export function projectChatGptConversation(
  raw: unknown,
  candidate: ChatGptWorkCandidate,
): { meta: ChatGptMirrorMeta; events: ChatGptMirrorEvent[] } | null {
  if (!isRecord(raw) || !isRecord(raw.mapping)) return null;
  const mapping = raw.mapping;
  const currentNode = str(raw.current_node);
  const chain: Record<string, unknown>[] = [];
  const seen = new Set<string>();
  let cursor = currentNode;
  while (cursor && !seen.has(cursor)) {
    seen.add(cursor);
    const node = mapping[cursor];
    if (!isRecord(node)) break;
    chain.push(node);
    cursor = str(node.parent);
  }
  chain.reverse();

  const events: ChatGptMirrorEvent[] = [];
  for (const node of chain) {
    const msg = isRecord(node.message) ? node.message : null;
    if (!msg) continue;
    const author = isRecord(msg.author) ? msg.author : null;
    const role = str(author?.role);
    const authorName = str(author?.name);
    const recipient = str(msg.recipient);
    const content = isRecord(msg.content) ? msg.content : null;
    if (!content) continue;
    const contentType = str(content.content_type);
    const ts = epochToIso(parseIsoOrEpoch(msg.create_time));

    if (role === "user") {
      if (contentType === "text" || contentType === "multimodal_text") {
        const text = extractPartsText(content.parts);
        if (text) events.push({ type: "user", text, timestamp: ts });
      }
      continue;
    }

    if (role === "assistant") {
      if (contentType === "text" || contentType === "multimodal_text") {
        const text = extractPartsText(content.parts);
        if (text) events.push({ type: "assistant", text, timestamp: ts });
      } else if (contentType === "thoughts" && Array.isArray(content.thoughts)) {
        const pieces: string[] = [];
        for (const item of content.thoughts) {
          if (!isRecord(item)) continue;
          const summary = str(item.summary).trim();
          const body = str(item.content).trim();
          const joined = [summary, body].filter(Boolean).join("\n");
          if (joined) pieces.push(joined);
        }
        const text = cleanChatGptText(pieces.join("\n\n"));
        if (text) events.push({ type: "thinking", text, timestamp: ts });
      } else if (contentType === "code") {
        const text = cleanChatGptText(str(content.text));
        if (text) {
          const tool = recipient && recipient !== "all" ? recipient : "code";
          events.push({ type: "tool_call", tool, text, timestamp: ts });
        }
      }
      continue;
    }

    if (role === "tool") {
      const tool = authorName || "tool";
      if (contentType === "execution_output") {
        const text = cleanChatGptText(str(content.text));
        if (text) events.push({ type: "tool_output", tool, text, timestamp: ts });
      } else if (contentType === "text" || contentType === "multimodal_text") {
        const text = extractPartsText(content.parts);
        if (text) events.push({ type: "tool_output", tool, text, timestamp: ts });
      }
    }
  }

  const createdAt = parseIsoOrEpoch(raw.create_time) || candidate.createdAt;
  const updatedAt = parseIsoOrEpoch(raw.update_time) || candidate.updatedAt || createdAt;
  const title = str(raw.title).trim() || candidate.title;
  const model = str(raw.default_model_slug).trim();
  const archived = typeof raw.is_archived === "boolean" ? raw.is_archived : candidate.archived;
  const meta: ChatGptMirrorMeta = {
    type: "meta",
    version: 1,
    id: candidate.id,
    origin: "tpp",
    archived,
    title,
    model,
    created_at: createdAt,
    updated_at: updatedAt,
    cwd: candidate.cwd || "?",
    ...(candidate.projectId ? { project_id: candidate.projectId } : {}),
  };
  return { meta, events };
}

export function serializeChatGptMirror(meta: ChatGptMirrorMeta, events: ChatGptMirrorEvent[]): Uint8Array {
  const lines = [JSON.stringify(meta), ...events.map((event) => JSON.stringify(event))];
  return Bun.zstdCompressSync(Buffer.from(lines.join("\n") + "\n", "utf8"));
}

export function readCodexAuth(home: string): ChatGptAuth | null {
  const path = codexAuthPath(home);
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, "utf8"));
    if (!isRecord(parsed) || !isRecord(parsed.tokens)) return null;
    const accessToken = str(parsed.tokens.access_token).trim();
    const accountId = str(parsed.tokens.account_id).trim();
    if (!accessToken) return null;
    return { accessToken, accountId };
  } catch {
    return null;
  }
}

/**
 * Reads active ChatGPT Work (`conversation_origin = 'tpp'`) metadata from a read-only
 * WAL snapshot copy of `~/.codex/sqlite/codex.db`. Never opens the source DB read-write.
 */
export function discoverActiveTppFromCodexDb(
  home: string,
  snapshotParentDir: string,
): { watermark: number; candidates: ChatGptWorkCandidate[] } {
  const srcDb = codexDbPath(home);
  if (!existsSync(srcDb)) return { watermark: 0, candidates: [] };
  mkdirSync(snapshotParentDir, { recursive: true, mode: 0o700 });
  const tmpDir = mkdtempSync(join(snapshotParentDir, ".codex-catalog-snap-"));
  try {
    const copyDb = join(tmpDir, basename(srcDb));
    copyFileSync(srcDb, copyDb);
    for (const suffix of ["-wal", "-shm"]) {
      const sidecar = `${srcDb}${suffix}`;
      if (existsSync(sidecar)) {
        try { copyFileSync(sidecar, `${copyDb}${suffix}`); } catch {}
      }
    }
    const db = new Database(copyDb, { readonly: true });
    try {
      let watermark = 0;
      try {
        const wmRow = db.query(
          "SELECT MAX(watermark_updated_at) AS wm FROM local_thread_catalog_sync_state WHERE host_id LIKE 'chatgpt:%'",
        ).get() as { wm?: number | null } | null;
        if (wmRow && typeof wmRow.wm === "number" && Number.isFinite(wmRow.wm)) watermark = wmRow.wm;
      } catch {}

      const rows = db.query(
        `SELECT thread_id, display_title, source_created_at, source_updated_at, cwd, project_id
         FROM local_thread_catalog
         WHERE source_kind = 'chatgpt' AND conversation_origin = 'tpp' AND missing_candidate = 0
         ORDER BY source_updated_at DESC`,
      ).all() as Array<{
        thread_id?: unknown;
        display_title?: unknown;
        source_created_at?: unknown;
        source_updated_at?: unknown;
        cwd?: unknown;
        project_id?: unknown;
      }>;

      const candidates: ChatGptWorkCandidate[] = [];
      for (const row of rows) {
        const id = str(row.thread_id).trim();
        if (!id || !/^[a-zA-Z0-9_-]{8,128}$/.test(id)) continue;
        const createdAt = num(row.source_created_at);
        const updatedAt = num(row.source_updated_at) || createdAt;
        const cwd = str(row.cwd).trim() || "?";
        const projectId = str(row.project_id).trim();
        candidates.push({
          id,
          origin: "tpp",
          archived: false,
          createdAt,
          updatedAt,
          title: str(row.display_title).trim(),
          cwd,
          ...(projectId ? { projectId } : {}),
        });
      }
      return { watermark, candidates };
    } finally {
      db.close();
    }
  } finally {
    try { rmSync(tmpDir, { recursive: true, force: true }); } catch {}
  }
}

class AuthExpiredError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "AuthExpiredError";
  }
}

async function fetchJsonWithRetry(
  url: string,
  auth: ChatGptAuth,
  fetchImpl: typeof fetch,
  maxRetries = 3,
): Promise<unknown> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${auth.accessToken}`,
    "User-Agent": "codex-cli",
    Accept: "application/json",
  };
  if (auth.accountId) headers["ChatGPT-Account-Id"] = auth.accountId;

  let delayMs = 600;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    const resp = await fetchImpl(url, { headers });
    if (resp.status === 401 || resp.status === 403) {
      throw new AuthExpiredError(`ChatGPT 认证失效 (HTTP ${resp.status})，请在 Codex App 中刷新登录态`);
    }
    if (resp.status === 429 || resp.status >= 500) {
      if (attempt < maxRetries) {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        delayMs *= 2;
        continue;
      }
      throw new Error(`HTTP ${resp.status} (${url})`);
    }
    if (!resp.ok) {
      throw new Error(`HTTP ${resp.status} (${url})`);
    }
    return await resp.json();
  }
  throw new Error(`请求重试耗尽 (${url})`);
}

async function discoverArchivedTppFromApi(
  auth: ChatGptAuth,
  state: ChatGptSyncState,
  apiBase: string,
  fetchImpl: typeof fetch,
): Promise<{ candidates: ChatGptWorkCandidate[]; total: number; topUpdatedAt: number; shortCircuited: boolean }> {
  const candidates: ChatGptWorkCandidate[] = [];
  let offset = 0;
  let total = 0;
  let topUpdatedAt = 0;

  while (true) {
    // Hard privacy filter at API boundary: only request archived ChatGPT Work (tpp) threads.
    const url = `${apiBase}/conversations?offset=${offset}&limit=${ARCHIVED_PAGE_LIMIT}&order=updated&is_archived=true&conversation_origin=tpp`;
    const payload = await fetchJsonWithRetry(url, auth, fetchImpl);
    if (!isRecord(payload) || !Array.isArray(payload.items)) break;
    total = typeof payload.total === "number" ? payload.total : payload.items.length;
    const items = payload.items;
    if (offset === 0) {
      const first = items.length > 0 ? parseArchivedTppItem(items[0]) : null;
      topUpdatedAt = first?.updatedAt ?? 0;
      if (state.archivedTotal === total && state.archivedTopUpdatedAt === topUpdatedAt && total >= 0) {
        return { candidates: [], total, topUpdatedAt, shortCircuited: true };
      }
    }
    for (const raw of items) {
      const parsed = parseArchivedTppItem(raw);
      if (parsed) candidates.push(parsed);
    }
    if (items.length < ARCHIVED_PAGE_LIMIT || offset + items.length >= total) break;
    offset += items.length;
  }
  return { candidates, total, topUpdatedAt, shortCircuited: false };
}

function acquireSyncLock(mirrorDir: string, nowMs: number): (() => void) | null {
  const lockPath = join(mirrorDir, SYNC_LOCK_FILE);
  try {
    if (existsSync(lockPath)) {
      const st = statSync(lockPath);
      if (nowMs - st.mtimeMs > LOCK_STALE_MS) {
        try { unlinkSync(lockPath); } catch {}
      }
    }
    const fd = openSync(lockPath, "wx", 0o600);
    try { writeFileSync(fd, `${process.pid}\n${nowMs}\n`); } finally { closeSync(fd); }
    return () => { try { unlinkSync(lockPath); } catch {} };
  } catch {
    return null;
  }
}

/**
 * Cheap O(1) stat check used by `sessions find` to decide whether to spawn a
 * non-blocking background `sessions sync chatgpt --quiet` short process.
 */
export function shouldTriggerBackgroundChatGptSync(
  home: string,
  dataDirectory: string,
  nowMs = Date.now(),
): boolean {
  const dbPath = codexDbPath(home);
  if (!existsSync(dbPath) || !existsSync(codexAuthPath(home))) return false;
  const mirrorDir = chatgptMirrorDirectory(dataDirectory);
  const lockPath = join(mirrorDir, SYNC_LOCK_FILE);
  if (existsSync(lockPath)) {
    try {
      if (nowMs - statSync(lockPath).mtimeMs < LOCK_STALE_MS) return false;
    } catch {}
  }
  const state = readSyncState(mirrorDir);
  if (state.lastRunAtMs > 0 && nowMs - state.lastRunAtMs < ACTIVE_COOLDOWN_MS) return false;
  if (state.lastRunAtMs === 0) return true;
  // Trigger if codex.db or its WAL changed since last run, or archived cooldown elapsed.
  const archivedDue = state.archivedCheckedAtMs === 0 || nowMs - state.archivedCheckedAtMs >= ARCHIVED_COOLDOWN_MS;
  if (archivedDue) return true;
  for (const p of [dbPath, `${dbPath}-wal`]) {
    try {
      if (statSync(p).mtimeMs > state.lastRunAtMs) return true;
    } catch {}
  }
  return false;
}

export async function syncChatGptWork(options: ChatGptSyncOptions): Promise<ChatGptSyncSummary> {
  const nowMs = options.nowMs ?? Date.now();
  const mirrorDir = chatgptMirrorDirectory(options.dataDirectory);
  mkdirSync(mirrorDir, { recursive: true, mode: 0o700 });
  try { chmodSync(mirrorDir, 0o700); } catch {}

  const releaseLock = acquireSyncLock(mirrorDir, nowMs);
  if (!releaseLock) {
    return {
      skipped: true,
      reason: "已有同步进程在运行",
      activeDiscovered: 0,
      archivedDiscovered: 0,
      fetched: 0,
      reused: 0,
      failed: 0,
      errors: [],
    };
  }

  try {
    const state = readSyncState(mirrorDir);
    const force = Boolean(options.force);
    const includeArchived = options.includeArchived ?? true;
    const fetchImpl = options.fetchImpl ?? fetch;
    const apiBase = options.apiBase ?? CHATGPT_API_BASE;
    const concurrency = Math.max(1, Math.min(8, options.concurrency ?? DEFAULT_CONCURRENCY));

    const { watermark, candidates: activeCandidates } = discoverActiveTppFromCodexDb(options.home, mirrorDir);

    const archivedDue = includeArchived && (force || state.archivedCheckedAtMs === 0 || nowMs - state.archivedCheckedAtMs >= ARCHIVED_COOLDOWN_MS);
    const activeDirty = force
      || watermark === 0
      || watermark !== state.codexDbWatermark
      || activeCandidates.some((c) => {
        const prev = state.synced[c.id];
        return !prev || c.updatedAt > prev.updatedAt + 1e-3 || !existsSync(join(mirrorDir, `${c.id}.jsonl.zst`));
      });

    if (!activeDirty && !archivedDue) {
      state.lastRunAtMs = nowMs;
      writeSyncState(mirrorDir, state);
      return {
        skipped: true,
        reason: "无新增或变更",
        activeDiscovered: activeCandidates.length,
        archivedDiscovered: 0,
        fetched: 0,
        reused: activeCandidates.length,
        failed: 0,
        errors: [],
      };
    }

    const auth = options.authOverride !== undefined ? options.authOverride : readCodexAuth(options.home);
    if (!auth) {
      return {
        skipped: true,
        reason: "未找到 ~/.codex/auth.json 登录凭据",
        activeDiscovered: activeCandidates.length,
        archivedDiscovered: 0,
        fetched: 0,
        reused: 0,
        failed: 0,
        authError: "未找到 ~/.codex/auth.json 登录凭据",
        errors: [],
      };
    }

    const merged = new Map<string, ChatGptWorkCandidate>();
    for (const c of activeCandidates) merged.set(c.id, c);

    let archivedDiscovered = 0;
    const errors: string[] = [];
    let authError: string | undefined;

    if (archivedDue) {
      try {
        const archivedRes = await discoverArchivedTppFromApi(auth, state, apiBase, fetchImpl);
        state.archivedCheckedAtMs = nowMs;
        state.archivedTotal = archivedRes.total;
        state.archivedTopUpdatedAt = archivedRes.topUpdatedAt;
        archivedDiscovered = archivedRes.shortCircuited ? archivedRes.total : archivedRes.candidates.length;
        for (const c of archivedRes.candidates) merged.set(c.id, c);
      } catch (error) {
        if (error instanceof AuthExpiredError) {
          authError = error.message;
          return {
            skipped: false,
            activeDiscovered: activeCandidates.length,
            archivedDiscovered: 0,
            fetched: 0,
            reused: 0,
            failed: 0,
            authError,
            errors: [error.message],
          };
        }
        errors.push(`归档列表拉取失败: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    const toFetch: ChatGptWorkCandidate[] = [];
    let reused = 0;
    for (const candidate of merged.values()) {
      const target = join(mirrorDir, `${candidate.id}.jsonl.zst`);
      const prev = state.synced[candidate.id];
      const hasFile = existsSync(target);
      if (hasFile && prev && candidate.updatedAt <= prev.updatedAt + 1e-3) {
        // Active -> archived transition with same updatedAt: reuse mirror without re-downloading.
        if (prev.archived !== candidate.archived) {
          state.synced[candidate.id] = { updatedAt: prev.updatedAt, archived: candidate.archived };
        }
        reused++;
        continue;
      }
      toFetch.push(candidate);
    }

    // Newest first so `--limit` always prioritizes recent threads.
    toFetch.sort((a, b) => b.updatedAt - a.updatedAt);
    const queue = options.limit && options.limit > 0 ? toFetch.slice(0, options.limit) : toFetch;

    let fetched = 0;
    let failed = 0;
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < queue.length && !authError) {
        const candidate = queue[cursor++]!;
        try {
          const payload = await fetchJsonWithRetry(`${apiBase}/conversation/${encodeURIComponent(candidate.id)}`, auth, fetchImpl);
          const projected = projectChatGptConversation(payload, candidate);
          if (!projected) {
            failed++;
            errors.push(`${candidate.id}: 会话结构无法解析`);
            continue;
          }
          const target = join(mirrorDir, `${candidate.id}.jsonl.zst`);
          const bytes = serializeChatGptMirror(projected.meta, projected.events);
          writeFileAtomic(target, bytes, 0o600);
          const mtimeSec = projected.meta.updated_at || candidate.updatedAt || nowMs / 1000;
          try { utimesSync(target, mtimeSec, mtimeSec); } catch {}
          state.synced[candidate.id] = { updatedAt: mtimeSec, archived: projected.meta.archived };
          fetched++;
        } catch (error) {
          if (error instanceof AuthExpiredError) {
            authError = error.message;
            errors.push(error.message);
            return;
          }
          failed++;
          errors.push(`${candidate.id}: ${error instanceof Error ? error.message : String(error)}`);
        }
      }
    };

    const workerCount = Math.min(concurrency, queue.length);
    await Promise.all(Array.from({ length: workerCount }, () => worker()));

    if (watermark > 0 && failed === 0 && !authError && (!options.limit || toFetch.length <= options.limit)) {
      state.codexDbWatermark = watermark;
    }
    state.lastRunAtMs = nowMs;
    writeSyncState(mirrorDir, state);

    return {
      skipped: false,
      activeDiscovered: activeCandidates.length,
      archivedDiscovered,
      fetched,
      reused,
      failed,
      ...(authError ? { authError } : {}),
      errors,
    };
  } finally {
    releaseLock();
  }
}
