import { Database } from "bun:sqlite";
import { existsSync, mkdirSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import type { PrimaryAction, SessionClient, Tool } from "./contracts.ts";
import { compileTerm, tokenizeText, type CompiledTerm } from "./tokenizer.ts";

export const INDEX_SCHEMA_VERSION = "2";
export const SOFT_LIMIT_BYTES = 750 * 1024 * 1024;
export const HARD_LIMIT_BYTES = 900 * 1024 * 1024;
export const TARGET_AFTER_EVICT_BYTES = 800 * 1024 * 1024;
export const BUDGET_BYTES = 1024 * 1024 * 1024;
export const GUARDRAIL_TOOL_OUT_CAP = 8000;

export interface SearchIndexOptions {
  dataDirectory: string;
  codeVersion: string;
  softLimitBytes?: number;
  hardLimitBytes?: number;
  targetAfterEvictBytes?: number;
}

export interface StoredSession {
  id: string;
  tool: Tool;
  client?: SessionClient;
  source_kind: "live" | "archive";
  source_id?: string;
  source_label?: string;
  source_scope?: string;
  root_id: string;
  session_id?: string;
  source_path: string;
  original_id: string;
  cwd: string;
  name: string;
  first_msg: string;
  birth: number;
  mtime: number;
  size_kb: number;
  model: string;
  thinking_level?: string;
  history_base?: string;
  primary_action?: PrimaryAction;
}

export interface FileTokenPayload {
  user: string;
  assistant: string;
  thinking: string;
  toolCall: string;
  toolOut: string;
}

export interface IndexedFileInput {
  path: string;
  owner_id: string | null;
  role: "main" | "child" | "orphan" | "skip";
  thread: string;
  label: string;
  tool: Tool;
  scope: "live" | "archive";
  root_id: string;
  signature: string;
  mtime: number;
  cwd: string;
  unreadable: boolean;
  /** Present when the file was parsed and its FTS rows should be written. */
  tokens?: FileTokenPayload;
}

export interface StoredFileRow {
  file_id: number;
  path: string;
  owner_id: string | null;
  role: "main" | "child" | "orphan" | "skip";
  thread: string;
  label: string;
  tool: Tool;
  scope: "live" | "archive";
  root_id: string;
  signature: string;
  mtime: number;
  cwd: string;
  unreadable: number;
  tool_out_evicted: number;
}

export interface UnreadableDirRow {
  path: string;
  tool: Tool;
  scope: "live" | "archive";
  source_id: string;
  root_id: string;
  reason: string;
}

export interface MetaFtsInput {
  sessionId: string;
  tier1: string;
  other: string;
}

export interface ScopeSyncPayload {
  scope: "live" | "archive";
  sessions: StoredSession[];
  historyEdges: { owner_id: string; segment_path: string }[];
  historyChanged?: boolean;
  /** New or changed files whose FTS tokens need writing (or unreadable status updating). */
  upsertFiles: IndexedFileInput[];
  /** Existing files whose owner/role/label/cwd changed without content changing. */
  relocateFiles: { file_id: number; owner_id: string | null; role: "main" | "child" | "orphan" | "skip"; thread: string; label: string; cwd: string }[];
  deleteFileIds: number[];
  unreadableDirs: UnreadableDirRow[];
  metaFtsUpdates: MetaFtsInput[];
  kvUpdates: Record<string, string>;
}

export interface IndexStatus {
  db_path: string;
  size_bytes: number;
  wal_bytes: number;
  budget_bytes: number;
  live_sessions: number;
  archive_sessions: number;
  indexed_files: number;
  unreadable_files: number;
  evicted_tool_out_files: number;
  tool_out_token_cap: number;
}

export interface CandidateOwner {
  session: StoredSession;
  score: number;
  tier: 1 | 2 | 3;
  matchedFiles: StoredFileRow[];
}

export interface CandidateOrphan {
  file: StoredFileRow;
  score: number;
}

export interface IndexQueryFilters {
  since?: number;
  until?: number;
  tools?: Tool[];
  cwd?: string;
  exclude?: string[];
  sort?: "relevance" | "time";
  nowSec: number;
}

export interface IndexSearchCandidates {
  needsLiteralScan: boolean;
  compiled: CompiledTerm[];
  owners: CandidateOwner[];
  orphans: CandidateOrphan[];
  indexedFilesCount: number;
  matchedFilesCount: number;
  evictedToolOutCount: number;
  unreadablePaths: string[];
  /** Populated only when needsLiteralScan is true so caller can scan filtered files in-process. */
  literalScope?: {
    sessions: StoredSession[];
    filesByOwner: Map<string, StoredFileRow[]>;
    historyByOwner: Map<string, StoredFileRow[]>;
    orphanFiles: StoredFileRow[];
  };
}

const SCHEMA_SQL = `
CREATE TABLE meta_kv (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE sessions (
  session_rowid      INTEGER PRIMARY KEY,
  id                 TEXT NOT NULL UNIQUE,
  tool               TEXT NOT NULL,
  client             TEXT,
  source_kind        TEXT NOT NULL,
  source_id          TEXT,
  source_label       TEXT,
  source_scope       TEXT,
  root_id            TEXT NOT NULL,
  session_id         TEXT,
  source_path        TEXT NOT NULL,
  original_id        TEXT NOT NULL,
  cwd                TEXT NOT NULL,
  name               TEXT NOT NULL,
  first_msg          TEXT NOT NULL,
  birth              REAL NOT NULL,
  mtime              REAL NOT NULL,
  size_kb            INTEGER NOT NULL,
  model              TEXT NOT NULL,
  thinking_level     TEXT,
  history_base       TEXT,
  primary_action_json TEXT
);
CREATE INDEX idx_sessions_mtime      ON sessions(mtime DESC);
CREATE INDEX idx_sessions_tool_mtime ON sessions(tool, mtime DESC);
CREATE INDEX idx_sessions_cwd_mtime  ON sessions(cwd, mtime DESC);
CREATE INDEX idx_sessions_scope      ON sessions(source_kind);

CREATE TABLE session_history (
  owner_id     TEXT NOT NULL,
  segment_path TEXT NOT NULL,
  PRIMARY KEY (owner_id, segment_path)
);
CREATE INDEX idx_session_history_segment ON session_history(segment_path);

CREATE TABLE files (
  file_id          INTEGER PRIMARY KEY,
  path             TEXT NOT NULL UNIQUE,
  owner_id         TEXT,
  role             TEXT NOT NULL,
  thread           TEXT NOT NULL,
  label            TEXT NOT NULL,
  tool             TEXT NOT NULL,
  scope            TEXT NOT NULL,
  root_id          TEXT NOT NULL,
  signature        TEXT NOT NULL,
  mtime            REAL NOT NULL,
  cwd              TEXT NOT NULL DEFAULT '',
  unreadable       INTEGER NOT NULL DEFAULT 0,
  tool_out_evicted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX idx_files_owner     ON files(owner_id);
CREATE INDEX idx_files_scope     ON files(scope);
CREATE INDEX idx_files_unreadable ON files(tool, unreadable);
CREATE INDEX idx_files_evict     ON files(scope, tool_out_evicted, mtime);

CREATE TABLE unreadable_dirs (
  path      TEXT NOT NULL,
  tool      TEXT NOT NULL,
  scope     TEXT NOT NULL,
  source_id TEXT NOT NULL,
  root_id   TEXT NOT NULL,
  reason    TEXT NOT NULL,
  PRIMARY KEY (path, scope)
);

CREATE VIRTUAL TABLE fts_meta USING fts5(
  meta_tier1, meta_other,
  content='', contentless_delete=1, detail=full,
  tokenize='unicode61'
);

CREATE VIRTUAL TABLE fts_dialog USING fts5(
  user_t, asst_t, think_t, call_t,
  content='', contentless_delete=1, detail=full,
  tokenize='unicode61'
);

CREATE VIRTUAL TABLE fts_tool_out USING fts5(
  out_t,
  content='', contentless_delete=1, detail=none,
  tokenize='unicode61'
);

CREATE TABLE IF NOT EXISTS file_events_cache (
  file_id    INTEGER PRIMARY KEY,
  signature  TEXT NOT NULL,
  events_zst BLOB NOT NULL
);
`;

function configurePragmas(db: Database): void {
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA synchronous = NORMAL;");
  db.exec("PRAGMA mmap_size = 0;");
  db.exec("PRAGMA cache_size = -2000;");
  db.exec("PRAGMA temp_store = FILE;");
  db.exec("PRAGMA busy_timeout = 5000;");
}

function rowToStoredSession(row: Record<string, unknown>): StoredSession {
  const session: StoredSession = {
    id: String(row.id),
    tool: row.tool as Tool,
    source_kind: row.source_kind as "live" | "archive",
    root_id: String(row.root_id),
    source_path: String(row.source_path),
    original_id: String(row.original_id),
    cwd: String(row.cwd),
    name: String(row.name),
    first_msg: String(row.first_msg),
    birth: Number(row.birth),
    mtime: Number(row.mtime),
    size_kb: Number(row.size_kb),
    model: String(row.model),
  };
  if (row.client) session.client = row.client as SessionClient;
  if (row.source_id) session.source_id = String(row.source_id);
  if (row.source_label) session.source_label = String(row.source_label);
  if (row.source_scope) session.source_scope = String(row.source_scope);
  if (row.session_id) session.session_id = String(row.session_id);
  if (row.thinking_level) session.thinking_level = String(row.thinking_level);
  if (row.history_base) session.history_base = String(row.history_base);
  if (typeof row.primary_action_json === "string" && row.primary_action_json) {
    try { session.primary_action = JSON.parse(row.primary_action_json) as PrimaryAction; } catch {}
  }
  return session;
}

function storedSessionValues(s: StoredSession): (string | number | null)[] {
  return [
    s.tool,
    s.client ?? null,
    s.source_kind,
    s.source_id ?? null,
    s.source_label ?? null,
    s.source_scope ?? null,
    s.root_id,
    s.session_id ?? null,
    s.source_path,
    s.original_id,
    s.cwd,
    s.name,
    s.first_msg,
    s.birth,
    s.mtime,
    s.size_kb,
    s.model,
    s.thinking_level ?? null,
    s.history_base ?? null,
    s.primary_action ? JSON.stringify(s.primary_action) : null,
  ];
}

function storedSessionEqual(a: StoredSession, b: StoredSession): boolean {
  const left = storedSessionValues(a);
  const right = storedSessionValues(b);
  if (left.length !== right.length) return false;
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return false;
  }
  return true;
}

export function buildMetaFtsInput(session: StoredSession, starNote = "", localName = ""): MetaFtsInput {
  const displayName = session.tool === "codex" || session.tool === "agy" || session.tool === "chatgpt"
    ? session.name || localName
    : localName || session.name;
  const tier1Raw = [displayName, starNote, session.first_msg].filter(Boolean).join(" ");
  const otherRaw = [session.id, session.session_id ?? "", session.source_path, session.cwd].filter(Boolean).join(" ");
  return {
    sessionId: session.id,
    tier1: tokenizeText(tier1Raw),
    other: tokenizeText(otherRaw),
  };
}

export class SearchIndex {
  readonly dbPath: string;
  private codeVersion: string;
  private softLimitBytes: number;
  private hardLimitBytes: number;
  private targetAfterEvictBytes: number;
  private db: Database | undefined;
  private writeGen = 0;
  private snapshot: {
    dataVersion: number;
    writeGen: number;
    sessions: { rowid: number; session: StoredSession }[];
    files: StoredFileRow[];
    historyEdges: { owner_id: string; segment_path: string }[];
  } | undefined;

  constructor(options: SearchIndexOptions) {
    this.dbPath = join(options.dataDirectory, "search-index.sqlite");
    this.codeVersion = options.codeVersion;
    this.softLimitBytes = options.softLimitBytes ?? SOFT_LIMIT_BYTES;
    this.hardLimitBytes = options.hardLimitBytes ?? HARD_LIMIT_BYTES;
    this.targetAfterEvictBytes = options.targetAfterEvictBytes ?? Math.min(TARGET_AFTER_EVICT_BYTES, Math.floor(this.hardLimitBytes * 0.85));
  }

  private invalidateSnapshot(): void {
    this.writeGen++;
    this.snapshot = undefined;
  }

  /** Releases in-memory metadata snapshot and asks SQLite to shrink its page cache. */
  releaseMemory(): void {
    this.snapshot = undefined;
    if (this.db) {
      try { this.db.exec("PRAGMA shrink_memory;"); } catch {}
    }
  }

  private loadSnapshot(db: Database) {
    const dv = (db.query("PRAGMA data_version").get() as { data_version: number } | null)?.data_version ?? 0;
    if (this.snapshot && this.snapshot.dataVersion === dv && this.snapshot.writeGen === this.writeGen) {
      return this.snapshot;
    }
    const sessionRows = db.query("SELECT session_rowid, * FROM sessions").all() as Record<string, unknown>[];
    const sessions = sessionRows.map((row) => ({ rowid: Number(row.session_rowid), session: rowToStoredSession(row) }));
    const files = db.query("SELECT * FROM files").all() as StoredFileRow[];
    const historyEdges = db.query("SELECT owner_id, segment_path FROM session_history").all() as { owner_id: string; segment_path: string }[];
    this.snapshot = { dataVersion: dv, writeGen: this.writeGen, sessions, files, historyEdges };
    return this.snapshot;
  }

  close(): void {
    this.invalidateSnapshot();
    if (this.db) {
      try { this.db.close(); } catch {}
      this.db = undefined;
    }
  }

  /** Removes orphaned temporary build files left behind by crashed processes (> 5 min old). */
  cleanupStaleTempFiles(): void {
    const dir = dirname(this.dbPath);
    const prefix = `${basename(this.dbPath)}.tmp.`;
    if (!existsSync(dir)) return;
    const cutoff = Date.now() - 5 * 60_000;
    try {
      for (const name of readdirSync(dir)) {
        if (!name.startsWith(prefix)) continue;
        const full = join(dir, name);
        try {
          if (statSync(full).mtimeMs < cutoff) rmSync(full, { force: true });
        } catch {}
      }
    } catch {}
  }

  hasValidDb(): boolean {
    if (!existsSync(this.dbPath)) return false;
    try {
      const db = this.openExisting();
      const schema = (db.query("SELECT value FROM meta_kv WHERE key = 'schema_version'").get() as { value: string } | null)?.value;
      const code = (db.query("SELECT value FROM meta_kv WHERE key = 'code_version'").get() as { value: string } | null)?.value;
      if (schema === INDEX_SCHEMA_VERSION && code === this.codeVersion) return true;
      this.close();
      return false;
    } catch {
      this.close();
      return false;
    }
  }

  private openExisting(): Database {
    if (this.db) return this.db;
    const db = new Database(this.dbPath);
    configurePragmas(db);
    db.exec(`
      CREATE TABLE IF NOT EXISTS file_events_cache (
        file_id    INTEGER PRIMARY KEY,
        signature  TEXT NOT NULL,
        events_zst BLOB NOT NULL
      );
    `);
    this.db = db;
    return db;
  }

  private ensureDb(): Database {
    if (this.db) return this.db;
    if (this.hasValidDb()) return this.openExisting();
    mkdirSync(dirname(this.dbPath), { recursive: true });
    this.cleanupStaleTempFiles();
    const tmp = `${this.dbPath}.tmp.${process.pid}.${crypto.randomUUID()}`;
    const db = new Database(tmp, { create: true });
    try {
      db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA page_size = 4096;");
      db.exec(SCHEMA_SQL);
      db.query("INSERT INTO meta_kv(key, value) VALUES ('schema_version', ?), ('code_version', ?)").run(INDEX_SCHEMA_VERSION, this.codeVersion);
      db.exec("PRAGMA journal_mode = WAL;");
      db.close();
      for (const suffix of ["-wal", "-shm"]) try { rmSync(`${this.dbPath}${suffix}`, { force: true }); } catch {}
      renameSync(tmp, this.dbPath);
    } catch (error) {
      try { db.close(); } catch {}
      try { rmSync(tmp, { force: true }); } catch {}
      throw error;
    }
    return this.openExisting();
  }

  /** Atomically builds a fresh DB into a temp file and swaps it into place (crash-safe & idempotent). */
  coldBuild(payloads: ScopeSyncPayload[], globalKv: Record<string, string>): void {
    this.close();
    mkdirSync(dirname(this.dbPath), { recursive: true });
    this.cleanupStaleTempFiles();
    const tmp = `${this.dbPath}.tmp.${process.pid}.${crypto.randomUUID()}`;
    const db = new Database(tmp, { create: true });
    try {
      db.exec("PRAGMA journal_mode = OFF; PRAGMA synchronous = OFF; PRAGMA page_size = 4096; PRAGMA cache_size = -64000; PRAGMA temp_store = MEMORY;");
      db.exec(SCHEMA_SQL);
      const insertKv = db.prepare("INSERT OR REPLACE INTO meta_kv(key, value) VALUES (?, ?)");
      const insertSession = db.prepare(`
        INSERT OR REPLACE INTO sessions(
          id, tool, client, source_kind, source_id, source_label, source_scope,
          root_id, session_id, source_path, original_id, cwd, name, first_msg,
          birth, mtime, size_kb, model, thinking_level, history_base, primary_action_json
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      const insertHistory = db.prepare("INSERT OR IGNORE INTO session_history(owner_id, segment_path) VALUES (?, ?)");
      const insertFile = db.prepare(`
        INSERT INTO files(path, owner_id, role, thread, label, tool, scope, root_id, signature, mtime, cwd, unreadable, tool_out_evicted)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
      `);
      const insertMetaFts = db.prepare("INSERT INTO fts_meta(rowid, meta_tier1, meta_other) VALUES (?, ?, ?)");
      const insertDialogFts = db.prepare("INSERT INTO fts_dialog(rowid, user_t, asst_t, think_t, call_t) VALUES (?, ?, ?, ?, ?)");
      const insertToolOutFts = db.prepare("INSERT INTO fts_tool_out(rowid, out_t) VALUES (?, ?)");
      const insertUnreadableDir = db.prepare("INSERT OR REPLACE INTO unreadable_dirs(path, tool, scope, source_id, root_id, reason) VALUES (?, ?, ?, ?, ?, ?)");

      db.transaction(() => {
        insertKv.run("schema_version", INDEX_SCHEMA_VERSION);
        insertKv.run("code_version", this.codeVersion);
        for (const [k, v] of Object.entries(globalKv)) insertKv.run(k, v);

        const sessionRowIds = new Map<string, number>();
        for (const payload of payloads) {
          for (const [k, v] of Object.entries(payload.kvUpdates)) insertKv.run(k, v);
          for (const s of payload.sessions) {
            const info = insertSession.run(s.id, ...storedSessionValues(s));
            sessionRowIds.set(s.id, Number(info.lastInsertRowid));
          }
          for (const edge of payload.historyEdges) insertHistory.run(edge.owner_id, edge.segment_path);
          for (const meta of payload.metaFtsUpdates) {
            const rowid = sessionRowIds.get(meta.sessionId);
            if (rowid !== undefined && (meta.tier1 || meta.other)) {
              insertMetaFts.run(rowid, meta.tier1, meta.other);
            }
          }
          for (const f of payload.upsertFiles) {
            const info = insertFile.run(
              f.path, f.owner_id, f.role, f.thread, f.label, f.tool, f.scope, f.root_id,
              f.signature, f.mtime, f.cwd, f.unreadable ? 1 : 0,
            );
            const fileId = Number(info.lastInsertRowid);
            if (!f.unreadable && f.tokens) {
              if (f.tokens.user || f.tokens.assistant || f.tokens.thinking || f.tokens.toolCall) {
                insertDialogFts.run(fileId, f.tokens.user, f.tokens.assistant, f.tokens.thinking, f.tokens.toolCall);
              }
              if (f.tokens.toolOut) {
                insertToolOutFts.run(fileId, f.tokens.toolOut);
              }
            }
          }
          for (const dir of payload.unreadableDirs) {
            insertUnreadableDir.run(dir.path, dir.tool, dir.scope, dir.source_id, dir.root_id, dir.reason);
          }
        }
      })();

      db.exec(`INSERT INTO fts_meta(fts_meta) VALUES('optimize');`);
      db.exec(`INSERT INTO fts_dialog(fts_dialog) VALUES('optimize');`);
      db.exec(`INSERT INTO fts_tool_out(fts_tool_out) VALUES('optimize');`);
      db.exec("PRAGMA journal_mode = WAL;");
      db.close();
      for (const suffix of ["-wal", "-shm"]) try { rmSync(`${this.dbPath}${suffix}`, { force: true }); } catch {}
      renameSync(tmp, this.dbPath);
    } catch (error) {
      try { db.close(); } catch {}
      try { rmSync(tmp, { force: true }); } catch {}
      throw error;
    }
    this.openExisting();
    this.enforceBudget();
  }

  getKv(key: string): string | undefined {
    const db = this.ensureDb();
    const row = db.query("SELECT value FROM meta_kv WHERE key = ?").get(key) as { value: string } | null;
    return row?.value;
  }

  setKv(entries: Record<string, string>): void {
    const db = this.ensureDb();
    const stmt = db.prepare("INSERT OR REPLACE INTO meta_kv(key, value) VALUES (?, ?)");
    db.transaction(() => {
      for (const [k, v] of Object.entries(entries)) stmt.run(k, v);
    })();
  }

  getToolOutTokenCap(): number {
    const raw = this.getKv("tool_out_token_cap");
    const parsed = raw ? Number(raw) : 0;
    return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
  }

  getFilesByScope(scope: "live" | "archive"): Map<string, StoredFileRow> {
    const db = this.ensureDb();
    const rows = db.query("SELECT * FROM files WHERE scope = ?").all(scope) as StoredFileRow[];
    return new Map(rows.map((row) => [row.path, row]));
  }

  getSessionsByScope(scope: "live" | "archive"): Map<string, StoredSession> {
    const db = this.ensureDb();
    const rows = db.query("SELECT * FROM sessions WHERE source_kind = ?").all(scope) as Record<string, unknown>[];
    return new Map(rows.map((row) => {
      const session = rowToStoredSession(row);
      return [session.id, session];
    }));
  }

  getUnreadableDirs(scope?: "live" | "archive"): UnreadableDirRow[] {
    const db = this.ensureDb();
    return (scope
      ? db.query("SELECT * FROM unreadable_dirs WHERE scope = ?").all(scope)
      : db.query("SELECT * FROM unreadable_dirs").all()) as UnreadableDirRow[];
  }

  listSessions(options: { scope?: "live" | "archive"; tool?: Tool } = {}): StoredSession[] {
    const db = this.ensureDb();
    const clauses: string[] = [];
    const params: string[] = [];
    if (options.scope) { clauses.push("source_kind = ?"); params.push(options.scope); }
    if (options.tool) { clauses.push("tool = ?"); params.push(options.tool); }
    const where = clauses.length ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = db.query(`SELECT * FROM sessions ${where} ORDER BY mtime DESC`).all(...params) as Record<string, unknown>[];
    return rows.map(rowToStoredSession);
  }

  resolveByPrefix(prefix: string): StoredSession[] {
    const db = this.ensureDb();
    const escaped = prefix.replace(/[\\%_]/g, "\\$&");
    const rows = db.query("SELECT * FROM sessions WHERE id LIKE ? ESCAPE '\\'").all(`${escaped}%`) as Record<string, unknown>[];
    return rows.map(rowToStoredSession);
  }

  getSessionById(id: string): StoredSession | undefined {
    const db = this.ensureDb();
    const row = db.query("SELECT * FROM sessions WHERE id = ?").get(id) as Record<string, unknown> | null;
    return row ? rowToStoredSession(row) : undefined;
  }

  getChildFiles(ownerId: string): StoredFileRow[] {
    const db = this.ensureDb();
    return db.query("SELECT * FROM files WHERE owner_id = ? AND role = 'child' ORDER BY path ASC").all(ownerId) as StoredFileRow[];
  }

  getHistoryByScope(scope: "live" | "archive"): Map<string, string[]> {
    const db = this.ensureDb();
    const rows = db.query(`
      SELECT h.owner_id, h.segment_path
      FROM session_history h
      JOIN sessions s ON s.id = h.owner_id
      WHERE s.source_kind = ?
    `).all(scope) as { owner_id: string; segment_path: string }[];
    const map = new Map<string, string[]>();
    for (const row of rows) {
      let list = map.get(row.owner_id);
      if (!list) map.set(row.owner_id, list = []);
      list.push(row.segment_path);
    }
    return map;
  }

  /** Applies an incremental diff for one scope inside a single short transaction, skipping no-op writes. */
  applyScopeSync(payload: ScopeSyncPayload): void {
    const db = this.ensureDb();
    const existingRows = db.query("SELECT session_rowid, * FROM sessions WHERE source_kind = ?").all(payload.scope) as Record<string, unknown>[];
    const existingRowIds = new Map<string, number>();
    const existingById = new Map<string, StoredSession>();
    for (const row of existingRows) {
      const s = rowToStoredSession(row);
      existingRowIds.set(s.id, Number(row.session_rowid));
      existingById.set(s.id, s);
    }
    const nextIds = new Set(payload.sessions.map((s) => s.id));
    const vanishedIds = [...existingRowIds.keys()].filter((id) => !nextIds.has(id));
    const changedSessions = payload.sessions.filter((s) => {
      const prev = existingById.get(s.id);
      return !prev || !storedSessionEqual(prev, s);
    });

    const existingDirs = this.getUnreadableDirs(payload.scope);
    const dirsChanged = existingDirs.length !== payload.unreadableDirs.length
      || payload.unreadableDirs.some((d, i) => existingDirs[i]?.path !== d.path || existingDirs[i]?.reason !== d.reason);

    // Fast no-op exit: zero SQLite write transaction when nothing changed!
    if (
      !vanishedIds.length &&
      !changedSessions.length &&
      !payload.historyChanged &&
      !payload.upsertFiles.length &&
      !payload.relocateFiles.length &&
      !payload.deleteFileIds.length &&
      !payload.metaFtsUpdates.length &&
      !Object.keys(payload.kvUpdates).length &&
      !dirsChanged
    ) {
      return;
    }

    const insertKv = db.prepare("INSERT OR REPLACE INTO meta_kv(key, value) VALUES (?, ?)");
    const deleteSessionById = db.prepare("DELETE FROM sessions WHERE id = ?");
    const deleteMetaFts = db.prepare("DELETE FROM fts_meta WHERE rowid = ?");
    const insertMetaFts = db.prepare("INSERT INTO fts_meta(rowid, meta_tier1, meta_other) VALUES (?, ?, ?)");
    const updateSession = db.prepare(`
      UPDATE sessions SET
        tool=?, client=?, source_kind=?, source_id=?, source_label=?, source_scope=?,
        root_id=?, session_id=?, source_path=?, original_id=?, cwd=?, name=?, first_msg=?,
        birth=?, mtime=?, size_kb=?, model=?, thinking_level=?, history_base=?, primary_action_json=?
      WHERE id=?
    `);
    const insertSession = db.prepare(`
      INSERT INTO sessions(
        id, tool, client, source_kind, source_id, source_label, source_scope,
        root_id, session_id, source_path, original_id, cwd, name, first_msg,
        birth, mtime, size_kb, model, thinking_level, history_base, primary_action_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const deleteHistoryForScope = db.prepare("DELETE FROM session_history WHERE owner_id IN (SELECT id FROM sessions WHERE source_kind = ?)");
    const insertHistory = db.prepare("INSERT OR IGNORE INTO session_history(owner_id, segment_path) VALUES (?, ?)");

    const deleteFile = db.prepare("DELETE FROM files WHERE file_id = ?");
    const deleteEventsCache = db.prepare("DELETE FROM file_events_cache WHERE file_id = ?");
    const deleteDialogFts = db.prepare("DELETE FROM fts_dialog WHERE rowid = ?");
    const deleteToolOutFts = db.prepare("DELETE FROM fts_tool_out WHERE rowid = ?");
    const findFileId = db.prepare("SELECT file_id FROM files WHERE path = ?");
    const updateFile = db.prepare(`
      UPDATE files SET owner_id=?, role=?, thread=?, label=?, tool=?, scope=?, root_id=?, signature=?, mtime=?, cwd=?, unreadable=?, tool_out_evicted=0
      WHERE file_id=?
    `);
    const insertFile = db.prepare(`
      INSERT INTO files(path, owner_id, role, thread, label, tool, scope, root_id, signature, mtime, cwd, unreadable, tool_out_evicted)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
    `);
    const relocateFile = db.prepare("UPDATE files SET owner_id=?, role=?, thread=?, label=?, cwd=? WHERE file_id=?");
    const insertDialogFts = db.prepare("INSERT INTO fts_dialog(rowid, user_t, asst_t, think_t, call_t) VALUES (?, ?, ?, ?, ?)");
    const insertToolOutFts = db.prepare("INSERT INTO fts_tool_out(rowid, out_t) VALUES (?, ?)");
    const clearUnreadableDirs = db.prepare("DELETE FROM unreadable_dirs WHERE scope = ?");
    const insertUnreadableDir = db.prepare("INSERT OR REPLACE INTO unreadable_dirs(path, tool, scope, source_id, root_id, reason) VALUES (?, ?, ?, ?, ?, ?)");

    const metaMap = new Map(payload.metaFtsUpdates.map((m) => [m.sessionId, m]));

    db.transaction(() => {
      // 1. Delete vanished sessions & their fts_meta
      for (const [id, rowid] of existingRowIds) {
        if (!nextIds.has(id)) {
          deleteMetaFts.run(rowid);
          deleteSessionById.run(id);
        }
      }
      // 2. Upsert only new/changed sessions preserving session_rowid
      const sessionRowIds = new Map<string, number>(existingRowIds);
      for (const s of changedSessions) {
        const existingRowId = existingRowIds.get(s.id);
        const values = storedSessionValues(s);
        if (existingRowId !== undefined) {
          updateSession.run(...values, s.id);
          sessionRowIds.set(s.id, existingRowId);
        } else {
          const info = insertSession.run(s.id, ...values);
          sessionRowIds.set(s.id, Number(info.lastInsertRowid));
        }
      }
      // 3. Update fts_meta for changed/new sessions
      for (const [id, meta] of metaMap) {
        const rowid = sessionRowIds.get(id);
        if (rowid === undefined) continue;
        deleteMetaFts.run(rowid);
        if (meta.tier1 || meta.other) insertMetaFts.run(rowid, meta.tier1, meta.other);
      }
      // 4. A segment can move without changing its continuation.
      if (vanishedIds.length || changedSessions.length || payload.historyChanged) {
        deleteHistoryForScope.run(payload.scope);
        for (const edge of payload.historyEdges) insertHistory.run(edge.owner_id, edge.segment_path);
      }

      // 5. Delete vanished files and their FTS rows
      for (const fileId of payload.deleteFileIds) {
        deleteDialogFts.run(fileId);
        deleteToolOutFts.run(fileId);
        deleteEventsCache.run(fileId);
        deleteFile.run(fileId);
      }
      // 6. Relocate unchanged files whose owner/role/label/cwd changed
      for (const rel of payload.relocateFiles) {
        relocateFile.run(rel.owner_id, rel.role, rel.thread, rel.label, rel.cwd, rel.file_id);
      }
      // 7. Upsert changed/new files and their FTS rows
      for (const f of payload.upsertFiles) {
        const existing = findFileId.get(f.path) as { file_id: number } | null;
        let fileId: number;
        if (existing) {
          fileId = existing.file_id;
          deleteDialogFts.run(fileId);
          deleteToolOutFts.run(fileId);
          deleteEventsCache.run(fileId);
          updateFile.run(
            f.owner_id, f.role, f.thread, f.label, f.tool, f.scope, f.root_id,
            f.signature, f.mtime, f.cwd, f.unreadable ? 1 : 0, fileId,
          );
        } else {
          const info = insertFile.run(
            f.path, f.owner_id, f.role, f.thread, f.label, f.tool, f.scope, f.root_id,
            f.signature, f.mtime, f.cwd, f.unreadable ? 1 : 0,
          );
          fileId = Number(info.lastInsertRowid);
        }
        if (!f.unreadable && f.tokens) {
          if (f.tokens.user || f.tokens.assistant || f.tokens.thinking || f.tokens.toolCall) {
            insertDialogFts.run(fileId, f.tokens.user, f.tokens.assistant, f.tokens.thinking, f.tokens.toolCall);
          }
          if (f.tokens.toolOut) {
            insertToolOutFts.run(fileId, f.tokens.toolOut);
          }
        }
      }
      // 8. Refresh unreadable directories for this scope
      clearUnreadableDirs.run(payload.scope);
      for (const dir of payload.unreadableDirs) {
        insertUnreadableDir.run(dir.path, dir.tool, dir.scope, dir.source_id, dir.root_id, dir.reason);
      }
      // 9. Update kv metadata
      for (const [k, v] of Object.entries(payload.kvUpdates)) insertKv.run(k, v);
    })();

    this.invalidateSnapshot();
    if (payload.upsertFiles.length > 0 || payload.deleteFileIds.length > 0) {
      this.enforceBudget();
    }
  }

  /** Updates only fts_meta rows (e.g. when stars.json or rename changes without JSONL edits). */
  updateMetaFts(updates: MetaFtsInput[], kvUpdates?: Record<string, string>): void {
    if (!updates.length && !kvUpdates) return;
    const db = this.ensureDb();
    const findRowId = db.prepare("SELECT session_rowid FROM sessions WHERE id = ?");
    const deleteMeta = db.prepare("DELETE FROM fts_meta WHERE rowid = ?");
    const insertMeta = db.prepare("INSERT INTO fts_meta(rowid, meta_tier1, meta_other) VALUES (?, ?, ?)");
    const insertKv = db.prepare("INSERT OR REPLACE INTO meta_kv(key, value) VALUES (?, ?)");
    db.transaction(() => {
      for (const item of updates) {
        const row = findRowId.get(item.sessionId) as { session_rowid: number } | null;
        if (!row) continue;
        deleteMeta.run(row.session_rowid);
        if (item.tier1 || item.other) insertMeta.run(row.session_rowid, item.tier1, item.other);
      }
      if (kvUpdates) {
        for (const [k, v] of Object.entries(kvUpdates)) insertKv.run(k, v);
      }
    })();
  }

  /** Updates a single session's name + fts_meta immediately after rename(). */
  updateSessionName(id: string, name: string, metaFts: MetaFtsInput): void {
    const db = this.ensureDb();
    const row = db.query("SELECT session_rowid FROM sessions WHERE id = ?").get(id) as { session_rowid: number } | null;
    if (!row) return;
    db.transaction(() => {
      db.query("UPDATE sessions SET name = ? WHERE id = ?").run(name, id);
      db.query("DELETE FROM fts_meta WHERE rowid = ?").run(row.session_rowid);
      if (metaFts.tier1 || metaFts.other) {
        db.query("INSERT INTO fts_meta(rowid, meta_tier1, meta_other) VALUES (?, ?, ?)").run(row.session_rowid, metaFts.tier1, metaFts.other);
      }
    })();
    this.invalidateSnapshot();
  }

  getCachedFileEvents(path: string, signature: string): Uint8Array | null {
    const db = this.ensureDb();
    const row = db.query(`
      SELECT c.events_zst
      FROM file_events_cache c
      JOIN files f ON f.file_id = c.file_id
      WHERE f.path = ? AND c.signature = ?
    `).get(path, signature) as { events_zst: Uint8Array } | null;
    return row ? row.events_zst : null;
  }

  putCachedFileEvents(path: string, signature: string, eventsZst: Uint8Array): void {
    const db = this.ensureDb();
    const row = db.query("SELECT file_id FROM files WHERE path = ?").get(path) as { file_id: number } | null;
    if (!row) return;
    db.query("INSERT OR REPLACE INTO file_events_cache(file_id, signature, events_zst) VALUES (?, ?, ?)").run(row.file_id, signature, eventsZst);
  }

  private totalDiskBytes(): { dbBytes: number; walBytes: number } {
    let dbBytes = 0, walBytes = 0;
    try { dbBytes = statSync(this.dbPath).size; } catch {}
    try { walBytes = statSync(`${this.dbPath}-wal`).size; } catch {}
    return { dbBytes, walBytes };
  }

  optimize(): { beforeBytes: number; afterBytes: number } {
    const db = this.ensureDb();
    const before = this.totalDiskBytes();
    db.exec(`INSERT INTO fts_meta(fts_meta) VALUES('optimize');`);
    db.exec(`INSERT INTO fts_dialog(fts_dialog) VALUES('optimize');`);
    db.exec(`INSERT INTO fts_tool_out(fts_tool_out) VALUES('optimize');`);
    db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
    const after = this.totalDiskBytes();
    return { beforeBytes: before.dbBytes + before.walBytes, afterBytes: after.dbBytes + after.walBytes };
  }

  /** Enforces the 1 GB storage guardrail: optimize past soft limit, evict oldest archive tool_out past hard limit. */
  enforceBudget(): void {
    const db = this.ensureDb();
    let { dbBytes, walBytes } = this.totalDiskBytes();
    if (dbBytes + walBytes <= this.softLimitBytes) return;

    db.exec("DELETE FROM file_events_cache;");
    this.optimize();
    ({ dbBytes, walBytes } = this.totalDiskBytes());
    if (dbBytes + walBytes <= this.hardLimitBytes) return;

    // Persist stricter cap for future tool_output indexing
    db.query("INSERT OR REPLACE INTO meta_kv(key, value) VALUES ('tool_out_token_cap', ?)").run(String(GUARDRAIL_TOOL_OUT_CAP));

    const selectBatch = db.prepare(`
      SELECT file_id FROM files
      WHERE scope = 'archive' AND tool_out_evicted = 0
      ORDER BY mtime ASC
      LIMIT 500
    `);
    const deleteToolOut = db.prepare("DELETE FROM fts_tool_out WHERE rowid = ?");
    const markEvicted = db.prepare("UPDATE files SET tool_out_evicted = 1 WHERE file_id = ?");

    while (dbBytes + walBytes > this.targetAfterEvictBytes) {
      const batch = selectBatch.all() as { file_id: number }[];
      if (!batch.length) break;
      db.transaction(() => {
        for (const { file_id } of batch) {
          deleteToolOut.run(file_id);
          markEvicted.run(file_id);
        }
      })();
      db.exec(`INSERT INTO fts_tool_out(fts_tool_out) VALUES('optimize');`);
      db.exec("PRAGMA wal_checkpoint(TRUNCATE);");
      db.exec("VACUUM;");
      ({ dbBytes, walBytes } = this.totalDiskBytes());
    }
  }

  status(): IndexStatus {
    const db = this.ensureDb();
    const { dbBytes, walBytes } = this.totalDiskBytes();
    const sessionCounts = db.query("SELECT source_kind, COUNT(*) AS c FROM sessions GROUP BY source_kind").all() as { source_kind: string; c: number }[];
    const fileStats = db.query(`
      SELECT
        SUM(CASE WHEN role != 'skip' THEN 1 ELSE 0 END) AS total,
        SUM(CASE WHEN unreadable = 1 THEN 1 ELSE 0 END) AS unreadable,
        SUM(CASE WHEN tool_out_evicted = 1 THEN 1 ELSE 0 END) AS evicted
      FROM files
    `).get() as { total: number | null; unreadable: number | null; evicted: number | null };
    const dirUnreadable = (db.query("SELECT COUNT(*) AS c FROM unreadable_dirs").get() as { c: number }).c;
    return {
      db_path: this.dbPath,
      size_bytes: dbBytes,
      wal_bytes: walBytes,
      budget_bytes: BUDGET_BYTES,
      live_sessions: sessionCounts.find((r) => r.source_kind === "live")?.c ?? 0,
      archive_sessions: sessionCounts.find((r) => r.source_kind === "archive")?.c ?? 0,
      indexed_files: fileStats.total ?? 0,
      unreadable_files: (fileStats.unreadable ?? 0) + dirUnreadable,
      evicted_tool_out_files: fileStats.evicted ?? 0,
      tool_out_token_cap: this.getToolOutTokenCap(),
    };
  }

  /**
   * Executes BM25F + Tier + Recency search over SQLite FTS5 tables.
   * Returns ranked candidate owners + matched file rows for Top-K literal verification.
   */
  searchCandidates(rawTerms: string[], filters: IndexQueryFilters): IndexSearchCandidates {
    const db = this.ensureDb();
    const compiled = rawTerms.map(compileTerm).filter((t) => t.raw.length > 0);
    const empty: IndexSearchCandidates = {
      needsLiteralScan: false,
      compiled,
      owners: [],
      orphans: [],
      indexedFilesCount: 0,
      matchedFilesCount: 0,
      evictedToolOutCount: 0,
      unreadablePaths: [],
    };
    if (!compiled.length) return empty;

    // 1. Filter eligible sessions from cached metadata snapshot (guarded by PRAGMA data_version)
    const snap = this.loadSnapshot(db);
    const excludeSet = filters.exclude?.length ? new Set(filters.exclude) : null;
    const toolAllowed = (tool: Tool) => !filters.tools?.length || filters.tools.includes(tool);
    const cwdPrefix = filters.cwd ? (filters.cwd.endsWith(sep) ? filters.cwd : filters.cwd + sep) : "";
    const underCwd = (cwd: string) => !filters.cwd || cwd === filters.cwd || cwd.startsWith(cwdPrefix);

    const sessionsById = new Map<string, StoredSession>();
    const sessionIdByRowId = new Map<number, string>();
    for (const { rowid, session: s } of snap.sessions) {
      if (filters.since !== undefined && s.mtime < filters.since) continue;
      if (filters.until !== undefined && s.birth > filters.until) continue;
      if (!toolAllowed(s.tool)) continue;
      if (!underCwd(s.cwd)) continue;
      if (excludeSet?.has(s.id)) continue;
      sessionsById.set(s.id, s);
      sessionIdByRowId.set(rowid, s.id);
    }

    // 2. Scope files (owned by eligible sessions + eligible orphans + tool-scoped unreadable files)
    const inOrphanRange = (mtime: number) =>
      (filters.since === undefined || mtime >= filters.since) && (filters.until === undefined || mtime <= filters.until);

    const historyOwnersByPath = new Map<string, string[]>();
    const historyPathsByOwner = new Map<string, string[]>();
    for (const edge of snap.historyEdges) {
      if (!sessionsById.has(edge.owner_id)) continue;
      let owners = historyOwnersByPath.get(edge.segment_path);
      if (!owners) historyOwnersByPath.set(edge.segment_path, owners = []);
      owners.push(edge.owner_id);
      let segs = historyPathsByOwner.get(edge.owner_id);
      if (!segs) historyPathsByOwner.set(edge.owner_id, segs = []);
      segs.push(edge.segment_path);
    }

    const scopedFiles = new Map<number, StoredFileRow>();
    const filesByPath = new Map<string, StoredFileRow>();
    const orphanFileIds = new Set<number>();
    const unreadableSet = new Set<string>();
    let evictedToolOutCount = 0;

    for (const f of snap.files) {
      if (f.role === "skip") continue;
      if (!toolAllowed(f.tool)) continue;
      filesByPath.set(f.path, f);
      const owned = f.owner_id !== null && sessionsById.has(f.owner_id);
      const historyOwned = historyOwnersByPath.has(f.path);
      const eligibleOrphan = f.owner_id === null && inOrphanRange(f.mtime) && underCwd(f.cwd);
      if (f.unreadable) {
        if (owned || historyOwned || (f.owner_id === null && toolAllowed(f.tool))) {
          unreadableSet.add(f.path);
        }
        continue;
      }
      if (!owned && !historyOwned && !eligibleOrphan) continue;
      scopedFiles.set(f.file_id, f);
      if (eligibleOrphan) orphanFileIds.add(f.file_id);
      if (f.tool_out_evicted) evictedToolOutCount++;
    }

    // Add unreadable directories matching tool filter
    const unreadableDirs = this.getUnreadableDirs();
    for (const dir of unreadableDirs) {
      if (toolAllowed(dir.tool)) unreadableSet.add(dir.path);
    }
    const unreadablePaths = [...unreadableSet];
    const indexedFilesCount = scopedFiles.size + unreadablePaths.length;

    // 3. Literal-scan fallback (single CJK char, pure punctuation, or >64 char token)
    if (compiled.some((t) => t.needsLiteralScan)) {
      const filesByOwner = new Map<string, StoredFileRow[]>();
      const historyByOwner = new Map<string, StoredFileRow[]>();
      const orphanFiles: StoredFileRow[] = [];
      for (const f of scopedFiles.values()) {
        if (f.owner_id && sessionsById.has(f.owner_id)) {
          let list = filesByOwner.get(f.owner_id);
          if (!list) filesByOwner.set(f.owner_id, list = []);
          list.push(f);
        }
        if (orphanFileIds.has(f.file_id)) orphanFiles.push(f);
      }
      for (const [ownerId, segPaths] of historyPathsByOwner) {
        const segFiles = segPaths.map((p) => filesByPath.get(p)).filter((f): f is StoredFileRow => Boolean(f && !f.unreadable));
        if (segFiles.length) historyByOwner.set(ownerId, segFiles);
      }
      return {
        needsLiteralScan: true,
        compiled,
        owners: [],
        orphans: [],
        indexedFilesCount,
        matchedFilesCount: 0,
        evictedToolOutCount,
        unreadablePaths,
        literalScope: {
          sessions: [...sessionsById.values()],
          filesByOwner,
          historyByOwner,
          orphanFiles,
        },
      };
    }

    // 4. Per-term FTS5 search across fts_meta, fts_dialog (BM25F + column tier), and fts_tool_out
    const metaQuery = db.prepare("SELECT rowid, -bm25(fts_meta, 12.0, 2.0) AS score FROM fts_meta WHERE fts_meta MATCH ?");
    const metaTier1Query = db.prepare("SELECT rowid FROM fts_meta WHERE fts_meta MATCH ?");
    const dialogQuery = db.prepare("SELECT rowid, -bm25(fts_dialog, 6.0, 2.5, 1.0, 0.8) AS score FROM fts_dialog WHERE fts_dialog MATCH ?");
    const dialogTier1Query = db.prepare("SELECT rowid FROM fts_dialog WHERE fts_dialog MATCH ?");
    const dialogTier2Query = db.prepare("SELECT rowid FROM fts_dialog WHERE fts_dialog MATCH ?");
    const toolOutQuery = db.prepare("SELECT rowid FROM fts_tool_out WHERE fts_tool_out MATCH ?");

    type OwnerAccum = {
      termsSeen: number;
      metaScore: number;
      mainScore: number;
      childScores: number[];
      bestTier: 1 | 2 | 3;
      matchedFileIds: Set<number>;
    };
    type OrphanAccum = {
      termsSeen: number;
      score: number;
    };

    const ownerAccums = new Map<string, OwnerAccum>();
    const orphanAccums = new Map<number, OrphanAccum>();
    const allMatchedFileIds = new Set<number>();

    const getOwnerAccum = (ownerId: string): OwnerAccum => {
      let acc = ownerAccums.get(ownerId);
      if (!acc) {
        acc = { termsSeen: 0, metaScore: 0, mainScore: 0, childScores: [], bestTier: 3, matchedFileIds: new Set() };
        ownerAccums.set(ownerId, acc);
      }
      return acc;
    };

    for (let termIndex = 0; termIndex < compiled.length; termIndex++) {
      const ftsQ = compiled[termIndex]!.ftsQuery!;
      const termOwnersSeen = new Set<string>();
      const termOrphansSeen = new Set<number>();

      // 4a. fts_meta hits (session-level)
      const metaTier1Set = new Set<number>();
      for (const row of metaTier1Query.all(`meta_tier1 : (${ftsQ})`) as { rowid: number }[]) {
        if (sessionIdByRowId.has(row.rowid)) metaTier1Set.add(row.rowid);
      }
      for (const row of metaQuery.all(ftsQ) as { rowid: number; score: number }[]) {
        const ownerId = sessionIdByRowId.get(row.rowid);
        if (!ownerId) continue;
        const acc = getOwnerAccum(ownerId);
        acc.metaScore += Math.max(0, row.score);
        if (metaTier1Set.has(row.rowid)) acc.bestTier = 1;
        termOwnersSeen.add(ownerId);
      }

      // 4b. fts_dialog hits (file-level, with BM25F + column tier for df > N/2 safety)
      const dialogTier1Set = new Set<number>();
      for (const row of dialogTier1Query.all(`user_t : (${ftsQ})`) as { rowid: number }[]) {
        if (scopedFiles.has(row.rowid)) dialogTier1Set.add(row.rowid);
      }
      const dialogTier2Set = new Set<number>();
      for (const row of dialogTier2Query.all(`asst_t : (${ftsQ})`) as { rowid: number }[]) {
        if (scopedFiles.has(row.rowid)) dialogTier2Set.add(row.rowid);
      }

      const creditFile = (fileId: number, score: number, tier: 1 | 2 | 3) => {
        const f = scopedFiles.get(fileId);
        if (!f) return;
        allMatchedFileIds.add(fileId);

        if (orphanFileIds.has(fileId)) {
          let oacc = orphanAccums.get(fileId);
          if (!oacc) orphanAccums.set(fileId, oacc = { termsSeen: 0, score: 0 });
          oacc.score += score;
          termOrphansSeen.add(fileId);
        }

        const targetOwners: { ownerId: string; isChild: boolean }[] = [];
        if (f.owner_id && sessionsById.has(f.owner_id)) {
          targetOwners.push({ ownerId: f.owner_id, isChild: f.role === "child" });
        }
        const historyOwners = historyOwnersByPath.get(f.path);
        if (historyOwners) {
          for (const ho of historyOwners) {
            if (ho !== f.owner_id) targetOwners.push({ ownerId: ho, isChild: false });
          }
        }

        for (const { ownerId, isChild } of targetOwners) {
          const acc = getOwnerAccum(ownerId);
          acc.matchedFileIds.add(fileId);
          if (isChild) {
            acc.childScores.push(score);
          } else {
            acc.mainScore += score;
            if (tier < acc.bestTier) acc.bestTier = tier;
          }
          termOwnersSeen.add(ownerId);
        }
      };

      for (const row of dialogQuery.all(ftsQ) as { rowid: number; score: number }[]) {
        if (!scopedFiles.has(row.rowid)) continue;
        const tier: 1 | 2 | 3 = dialogTier1Set.has(row.rowid) ? 1 : dialogTier2Set.has(row.rowid) ? 2 : 3;
        creditFile(row.rowid, Math.max(0, row.score), tier);
      }

      // 4c. fts_tool_out hits (presence-only, fixed low bonus +0.3, tier 3)
      for (const row of toolOutQuery.all(ftsQ) as { rowid: number }[]) {
        if (!scopedFiles.has(row.rowid)) continue;
        creditFile(row.rowid, 0.3, 3);
      }

      for (const ownerId of termOwnersSeen) ownerAccums.get(ownerId)!.termsSeen++;
      for (const fileId of termOrphansSeen) orphanAccums.get(fileId)!.termsSeen++;
    }

    // 5. Filter to owners/orphans matching ALL terms and compute final score
    const termCount = compiled.length;
    const owners: CandidateOwner[] = [];
    for (const [ownerId, acc] of ownerAccums) {
      if (acc.termsSeen < termCount) continue;
      const session = sessionsById.get(ownerId)!;
      const maxChild = acc.childScores.length ? Math.max(...acc.childScores) : 0;
      const childBoost = acc.childScores.length ? 0.6 * maxChild + 0.1 * Math.log2(1 + acc.childScores.length) : 0;
      const tierBonus = acc.bestTier === 1 ? 3.0 : acc.bestTier === 2 ? 1.5 : 0.5;
      const ageDays = Math.max(0, (filters.nowSec - session.mtime) / 86_400);
      const recency = 1 / (1 + ageDays / 30);
      const score = (acc.metaScore + acc.mainScore + childBoost + tierBonus) * (1 + 0.35 * recency);
      const matchedFiles: StoredFileRow[] = [];
      for (const fid of acc.matchedFileIds) {
        const f = scopedFiles.get(fid);
        if (f) matchedFiles.push(f);
      }
      owners.push({ session, score, tier: acc.bestTier, matchedFiles });
    }

    const orphans: CandidateOrphan[] = [];
    for (const [fileId, acc] of orphanAccums) {
      if (acc.termsSeen < termCount) continue;
      const file = scopedFiles.get(fileId)!;
      orphans.push({ file, score: acc.score });
    }

    const sortMode = filters.sort ?? "relevance";
    if (sortMode === "time") {
      owners.sort((a, b) => a.tier - b.tier || b.session.mtime - a.session.mtime || a.session.id.localeCompare(b.session.id));
    } else {
      owners.sort((a, b) => b.score - a.score || b.session.mtime - a.session.mtime || a.session.id.localeCompare(b.session.id));
    }
    orphans.sort((a, b) => b.score - a.score || b.file.mtime - a.file.mtime);

    return {
      needsLiteralScan: false,
      compiled,
      owners,
      orphans,
      indexedFilesCount,
      matchedFilesCount: allMatchedFileIds.size,
      evictedToolOutCount,
      unreadablePaths,
    };
  }
}
