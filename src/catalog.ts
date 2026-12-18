import { Database } from "bun:sqlite";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import packageJson from "../package.json" with { type: "json" };
import { chatgptMirrorDirectory } from "./chatgptSync.ts";
import { parseDashboardSettings, type DashboardSettings, isStatus, type EventKind, type SearchCoverage, type SearchResult, type SessionClient, type SessionEvent, type MarkPatch, type Session, type SessionStatus, type SourceDiagnostic, type Tool, type Transcript, type TranscriptMessage } from "./contracts.ts";
import { homeDirectory, readText, userDataDirectory } from "./paths.ts";
import { archiveAction } from "./resume.ts";
import { readSources, realContained, realPath, withRealpathMemo, type ArchiveSource } from "./sources.ts";
import { sourceCopy } from "./sourceCopy.ts";
import { clip, createTally, feedTally, matchedTerms, mergeWindows, metaHits, parseTerms, summarize, type Tally, type Term } from "./search.ts";
import {
  buildMetaFtsInput,
  SearchIndex,
  type FileTokenPayload,
  type IndexedFileInput,
  type IndexStatus,
  type MetaFtsInput,
  type ScopeSyncPayload,
  type StoredFileRow,
  type StoredSession,
  type UnreadableDirRow,
} from "./searchIndex.ts";
import { createTokenizer, tokenizeText } from "./tokenizer.ts";

const LIVE_ROOTS_VERSION = "v3-chatgpt-work-2";
const MIN_SIZE = 2048;
const MAX_HEAD_LINES = 400;
const TAIL_CHUNK = 65_536;
const TAIL_LIMIT = 4_194_304;
const INDEX_TTL_MS = 30_000;
const HEAD_PREFETCH = 32_768;
const PREFETCH_CONCURRENCY = 32;
const WORKER_THRESHOLD = 64;
const WORKER_JOB_SIZE = 32;

const TAIL_NEEDLES: Record<Tool, Buffer[]> = {
  claude: [Buffer.from('"model":"'), Buffer.from('"effort"')],
  codex: [Buffer.from('"model":"'), Buffer.from('"turn_context"')],
  pi: [Buffer.from('"modelId"'), Buffer.from('"model"')],
  agy: [Buffer.from('"model":"')],
  chatgpt: [Buffer.from('"model":"')],
};

const INDEX_CODE_VERSION = "v2-fts5-dual";
function indexCodeVersion(): string {
  return INDEX_CODE_VERSION;
}

type Prefetched = { head: Buffer; tail: Buffer; size: number };
let prefetched: Map<string, Prefetched> | undefined;

/** Reads each file's head and tail concurrently, since per-file open latency dominates a cold scan. */
async function prefetch(paths: string[]): Promise<Map<string, Prefetched>> {
  const result = new Map<string, Prefetched>();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PREFETCH_CONCURRENCY, paths.length) }, async () => {
    while (next < paths.length) {
      const path = paths[next++]!;
      try {
        const handle = await open(path, "r");
        try {
          const { size } = await handle.stat();
          const head = Buffer.allocUnsafe(Math.min(size, HEAD_PREFETCH));
          await handle.read(head, 0, head.length, 0);
          let tail = head;
          if (size > head.length) {
            tail = Buffer.allocUnsafe(Math.min(size, TAIL_CHUNK));
            await handle.read(tail, 0, tail.length, size - tail.length);
          }
          result.set(path, { head, tail, size });
        } finally { await handle.close(); }
      } catch {}
    }
  }));
  return result;
}

type Json = Record<string, unknown>;
type Metadata = {
  id: string;
  cwd: string;
  first_msg: string;
  birth: number | undefined;
  upstream_name: string;
  model: string;
  thinking_level: string;
  /** Codex: the thread this rollout continues (`history_base`), so search also scans the older segments. */
  history_base?: string;
};
type ParsedMetadata = Omit<Metadata, "model" | "thinking_level"> & { model?: string; thinking_level?: string };
type Binding = { adapter: Adapter; source?: ArchiveSource; rootId: string };
type DiscoveredFile = Binding & { path: string; stat: Stats };
type Located = { adapter: Adapter; source?: ArchiveSource; rootId: string; path: string; originalId: string; history?: true };
type Mark = {
  starred?: boolean;
  note?: string;
  name?: string;
  archived?: boolean;
  pinned?: boolean;
  status?: SessionStatus;
  added?: string;
};
type Marks = Record<string, Mark>;
/** A `tool_result_file` is plain text whose event ordinals are line indexes. */
type ChildFile =
  | { kind: "agent"; path: string; thread: string; parentOriginalId?: string }
  | { kind: "tool_result_file"; path: string; thread: string; parentOriginalId: string };
type ChildEntry = ChildFile & { adapter: Adapter; mtime: number };
type Unreadable = { path: string; reason: string };
type Children = { files: ChildFile[]; unreadable: Unreadable[] };

export interface CatalogOptions {
  home?: string;
  dataDirectory?: string;
  environment?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  codexPath?: string | null;
  agyLsAddress?: string | null;
  agyCsrfToken?: string | null;
  now?: () => Date;
  sourcesFile?: string;
  /** Optional storage guardrail overrides (primarily for testing). */
  softLimitBytes?: number;
  hardLimitBytes?: number;
  /** Skip redundant disk scans when a sync completed within this many ms (used by resident CLI daemon). */
  syncCooldownMs?: number;
}

export interface SessionQuery {
  /** AND; each term is a case-insensitive literal substring. */
  terms: string[];
  /** Epoch seconds; a Session passes when [birth, mtime] overlaps [since, until]. */
  since?: number;
  until?: number;
  tools?: Tool[];
  /** Absolute path; a Session passes when its cwd is this path or below it. */
  cwd?: string;
  exclude?: string[];
  /** Default "relevance" (BM25F + tier + recency); "time" ranks by (tier, mtime DESC). */
  sort?: "relevance" | "time";
  /** Number of top ranked candidates to skip (for incremental pagination). */
  offset?: number;
}

export type ExcerptSpec =
  | { around: string[]; context?: number; chars?: number; windows?: number }
  | { at: { thread?: string; from: number; to: number }; context?: number; chars?: number };
export type ExcerptWindow = { thread: string; label: string; from: number; to: number; hits: number[]; events: SessionEvent[] };
export type Excerpt = Session & { threads: { thread: string; label: string; events: number; hits: number[] }[]; windows: ExcerptWindow[]; omitted_windows: number };

/** Context events around a hit are clipped harder than the hit itself; they only orient the reader. */
const CONTEXT_CHARS = 120;

/** Reads a Session file; an I/O failure becomes CatalogError("unreadable") so search can count the file instead of failing. */
function readSession(path: string): Buffer {
  try {
    const data = readFileSync(path);
    if (!path.endsWith(".zst")) return data;
    const raw = Bun.zstdDecompressSync(data);
    return Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength);
  } catch (error) {
    throw new CatalogError("unreadable", `${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
}

const STREAM_CHUNK = 65_536;
const GC_BYTE_INTERVAL = 4 * 1024 * 1024;
let streamedBytesSinceGc = 0;

function accountStreamedBytes(bytes: number): void {
  streamedBytesSinceGc += bytes;
  if (streamedBytesSinceGc >= GC_BYTE_INTERVAL) {
    streamedBytesSinceGc = 0;
    Bun.gc(true);
  }
}

/** Streams lines of a plain or .zst session file in fixed 64 KB chunks without materializing the full text or line array. Return false from onLine to stop early. */
function forEachLine(path: string, onLine: (line: string) => boolean | void, endByteOffset?: number): void {
  if (path.endsWith(".zst")) {
    const data = readSession(path);
    if (endByteOffset !== undefined && (endByteOffset > data.length || (endByteOffset > 0 && data[endByteOffset - 1] !== 10))) {
      throw new CatalogError("invalid", `Codex 会话历史边界超出文件或不完整: ${path}`);
    }
    const limit = endByteOffset ?? data.length;
    let start = 0;
    while (start < limit) {
      const nl = data.indexOf(10, start);
      const end = nl < 0 || nl >= limit ? limit : nl;
      const lineEnd = end > start && data[end - 1] === 13 ? end - 1 : end;
      if (onLine(data.subarray(start, lineEnd).toString("utf8")) === false) return;
      const consumed = (nl < 0 || nl >= limit ? limit : nl + 1) - start;
      accountStreamedBytes(consumed);
      if (nl < 0 || nl >= limit) break;
      start = nl + 1;
    }
    return;
  }

  let fd: number;
  try {
    fd = openSync(path, "r");
  } catch (error) {
    throw new CatalogError("unreadable", `${path}: ${error instanceof Error ? error.message : String(error)}`);
  }
  try {
    if (endByteOffset !== undefined) {
      const size = fstatSync(fd).size;
      if (endByteOffset > size) throw new CatalogError("invalid", `Codex 会话历史边界超出文件或不完整: ${path}`);
      if (endByteOffset > 0) {
        const probe = Buffer.allocUnsafe(1);
        if (readSync(fd, probe, 0, 1, endByteOffset - 1) !== 1 || probe[0] !== 10) {
          throw new CatalogError("invalid", `Codex 会话历史边界超出文件或不完整: ${path}`);
        }
      }
    }
    const chunk = Buffer.allocUnsafe(STREAM_CHUNK);
    const maxBytes = endByteOffset ?? Number.MAX_SAFE_INTEGER;
    let position = 0;
    let pendingChunks: Buffer[] = [];
    while (position < maxBytes) {
      const toRead = Math.min(STREAM_CHUNK, maxBytes - position);
      let bytesRead: number;
      try {
        bytesRead = readSync(fd, chunk, 0, toRead, position);
      } catch (error) {
        throw new CatalogError("unreadable", `${path}: ${error instanceof Error ? error.message : String(error)}`);
      }
      if (bytesRead <= 0) break;
      position += bytesRead;
      const slice = chunk.subarray(0, bytesRead);
      let lineStart = 0;
      let nl = slice.indexOf(10, lineStart);
      while (nl >= 0) {
        let line: string;
        if (pendingChunks.length > 0) {
          pendingChunks.push(slice.subarray(0, nl));
          const full = Buffer.concat(pendingChunks);
          pendingChunks = [];
          const lineEnd = full.length > 0 && full[full.length - 1] === 13 ? full.length - 1 : full.length;
          line = full.subarray(0, lineEnd).toString("utf8");
        } else {
          const lineEnd = nl > lineStart && slice[nl - 1] === 13 ? nl - 1 : nl;
          line = slice.subarray(lineStart, lineEnd).toString("utf8");
        }
        if (onLine(line) === false) return;
        lineStart = nl + 1;
        nl = slice.indexOf(10, lineStart);
      }
      if (lineStart < bytesRead) {
        pendingChunks.push(Buffer.from(slice.subarray(lineStart, bytesRead)));
      }
      accountStreamedBytes(bytesRead);
    }
    if (pendingChunks.length > 0) {
      const full = pendingChunks.length === 1 ? pendingChunks[0]! : Buffer.concat(pendingChunks);
      const lineEnd = full.length > 0 && full[full.length - 1] === 13 ? full.length - 1 : full.length;
      onLine(full.subarray(0, lineEnd).toString("utf8"));
    }
  } finally {
    closeSync(fd);
  }
}

/** Files under `root` whose relative path parts pass `keep`; an unreadable directory is skipped and reported in `unreadable`. */
function walk(root: string, keep: (parts: string[]) => boolean, unreadable: Unreadable[]): string[] {
  const output: string[] = [];
  const visit = (directory: string, parts: string[]) => {
    let entries: Dirent[];
    try { entries = readdirSync(directory, { withFileTypes: true }); }
    catch (error) { unreadable.push({ path: directory, reason: error instanceof Error ? error.message : String(error) }); return; }
    for (const entry of entries) {
      const path = join(directory, entry.name), next = [...parts, entry.name];
      if (entry.isDirectory()) visit(path, next);
      else if (entry.isFile() && keep(next)) output.push(path);
    }
  };
  if (existsSync(root)) visit(root, []);
  return output;
}

/** The first `length` bytes of each file, read concurrently; a failed read lands in `unreadable`. */
async function heads(paths: string[], length: number, unreadable: Unreadable[]): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  let next = 0;
  await Promise.all(Array.from({ length: Math.min(PREFETCH_CONCURRENCY, paths.length) }, async () => {
    while (next < paths.length) {
      const path = paths[next++]!;
      try {
        const text = path.endsWith(".zst")
          ? readSession(path).subarray(0, length).toString("utf8")
          : await Bun.file(path).slice(0, length).text();
        result.set(path, text);
      }
      catch (error) { unreadable.push({ path, reason: error instanceof Error ? error.message : String(error) }); }
    }
  }));
  return result;
}

type StreamThread = {
  thread: string;
  label: string;
  eventCount: number;
  hits: number[];
  hitTerms: Map<number, number[]>;
  stream: (onEvent: (event: RawEvent) => boolean | void) => void;
};
type Range = { thread: number; from: number; to: number; hits: number[] };

function aroundRanges(threads: StreamThread[], context: number): Range[] {
  return threads.flatMap(({ hits, eventCount }, thread) => mergeWindows(hits, context, eventCount - 1).map((range) => ({ thread, ...range })));
}

/** Up to `limit` ranges in their original order, reserving the first range of each term so no term drops out. */
function pickRanges(ranges: Range[], threads: StreamThread[], termCount: number, limit: number): Range[] {
  const termsOf = ranges.map(({ thread, hits }) => new Set(hits.flatMap((ordinal) => threads[thread]!.hitTerms.get(ordinal) ?? [])));
  const picked = new Set<number>();
  for (let term = 0; term < termCount && picked.size < limit; term++) {
    const first = termsOf.findIndex((found) => found.has(term));
    if (first >= 0) picked.add(first);
  }
  for (let position = 0; position < ranges.length && picked.size < limit; position++) picked.add(position);
  return ranges.filter((_, position) => picked.has(position));
}

/** `at.thread` names a child thread by id or unique id prefix; omitted means main. */
function atRange(threads: StreamThread[], at: { thread?: string; from: number; to: number }, context: number): Range {
  const name = at.thread ?? "main";
  const exact = threads.flatMap((item, position) => item.thread === name ? [position] : []);
  const matches = exact.length ? exact : threads.flatMap((item, position) => item.thread.startsWith(name) ? [position] : []);
  if (matches.length !== 1) throw new CatalogError("invalid", `找不到唯一的子线程: ${name}`);
  const thread = matches[0]!, last = threads[thread]!.eventCount - 1;
  if (!Number.isSafeInteger(at.from) || !Number.isSafeInteger(at.to) || at.from < 0 || at.to < at.from || at.from > last)
    throw new CatalogError("invalid", `序号超出范围 0-${last}: ${at.from}-${at.to}`);
  return { thread, from: Math.max(0, at.from - context), to: Math.min(last, at.to + context), hits: [] };
}

function renderStreamWindows(thread: StreamThread, ranges: Range[], terms: Term[], chars: number): Map<Range, ExcerptWindow> {
  const buckets = new Map<Range, SessionEvent[]>();
  for (const range of ranges) buckets.set(range, []);
  const maxTo = ranges.reduce((max, r) => Math.max(max, r.to), -1);
  let ordinal = 0;
  thread.stream((event) => {
    const current = ordinal++;
    if (current > maxTo) return false;
    for (const range of ranges) {
      if (current < range.from || current > range.to) continue;
      const limit = terms.length && !range.hits.includes(current) ? Math.min(chars, CONTEXT_CHARS) : chars;
      buckets.get(range)!.push({ ordinal: current, kind: event.kind, ...clip(event.text, terms, limit, event.kind), ...(event.tool ? { tool: event.tool } : {}), timestamp: event.timestamp });
    }
  });
  const output = new Map<Range, ExcerptWindow>();
  for (const range of ranges) {
    output.set(range, { thread: thread.thread, label: thread.label, from: range.from, to: range.to, hits: range.hits, events: buckets.get(range)! });
  }
  return output;
}

function historyBase(payload: Json | undefined): { history_base?: string } {
  const base = payload?.history_base;
  return isRecord(base) && typeof base.thread_id === "string" && base.thread_id ? { history_base: base.thread_id } : {};
}

function headLine(path: string): string {
  return withHeadLines(path, 1, (lines) => lines.next() ?? "");
}

function headCwd(path: string): string {
  return withHeadLines(path, 20, (lines) => {
    for (const line of lines) {
      const record = parseRecord(line), cwd = stringValue(record?.cwd) || (isRecord(record?.payload) ? stringValue(record.payload.cwd) : "");
      if (cwd) return cwd;
    }
    return "";
  });
}

export class CatalogError extends Error {
  constructor(public code: "not_found" | "ambiguous" | "invalid" | "unreadable", message: string) {
    super(message);
    this.name = "CatalogError";
  }
}

interface Adapter {
  readonly tool: Tool;
  readonly root: string;
  readonly minSize?: number;
  readonly discoveredCount: number;
  discover(): string[];
  parse(path: string): ParsedMetadata | null;
  indexJob(items: IndexFileItem[], toolOutTokenCap: number): IndexBatchJob;
  metadataSignature(path: string): string;
  upstreamSignature(): string;
  /** Lightweight in-memory metadata refresh when only upstream DB/annotations changed (zero JSONL I/O). Return null if reclassified as subagent. */
  upstreamUpdate?(path: string, prev: StoredSession): Partial<Metadata> | null;
  loadNames(paths: string[]): Map<string, string>;
  /** One JSONL record to 0..n events. Pure; the only place that knows each tool's wire format. */
  project(record: Json): Projected[];
  /** A main thread file's ordered events; Codex joins history_base segments oldest first. */
  events(id: string, path?: string): RawEvent[];
  /** Streams a main thread's ordered events without buffering the full file or RawEvent[]. */
  streamEvents(id: string, path: string | undefined, onEvent: (event: RawEvent) => boolean | void): void;
  /** Events from a single main file without splicing Codex history_base segments (used for per-file FTS indexing). */
  singleFileEvents(path: string): RawEvent[];
  /** Older files a main thread file continues from (Codex history_base), newest first. */
  history(path: string): string[];
  /** A child thread file's ordered events, without main-file filters. */
  childEvents(file: ChildFile): RawEvent[];
  /** Streams a child thread file's ordered events without buffering the full file or RawEvent[]. */
  streamChildEvents(file: ChildFile, onEvent: (event: RawEvent) => boolean | void): void;
  /** Child thread files under this root with their direct parent's original id; not subject to MIN_SIZE. */
  children(knownFiles?: Map<string, StoredFileRow>): Promise<Children>;
  /** Display label of a child; may read a sidecar file, so callers ask only for children they show. */
  label(file: ChildFile): string;
  rename(id: string, name: string, path?: string): Promise<void>;
  findFile(id: string): string | undefined;
  allowed(path: string): boolean;
}

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function parseRecord(line: string): Json | undefined {
  try {
    const value: unknown = JSON.parse(line);
    return isRecord(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

const stringValue = (value: unknown): string => typeof value === "string" ? value : "";
const numberValue = (value: unknown): number | undefined =>
  typeof value === "number" && Number.isFinite(value) ? value : undefined;

function isoToEpoch(value: unknown): number | undefined {
  if (typeof value !== "string") return;
  const epoch = Date.parse(value);
  return Number.isNaN(epoch) ? undefined : epoch / 1000;
}

function oneLine(value: string, limit: number): string {
  const text = value.replace(/\s+/g, " ");
  return text.length > limit ? text.slice(0, limit) + "…" : text;
}

function compareSessions(left: Session, right: Session): number {
  return right.mtime - left.mtime || (left.source_kind === "archive"
    ? right.source_kind === "archive" ? left.id.localeCompare(right.id) : 1
    : right.source_kind === "archive" ? -1 : 0);
}

function contentText(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  return content.flatMap((part) => {
    if (!isRecord(part) || !["text", "input_text", "output_text"].includes(stringValue(part.type))) return [];
    const text = stringValue(part.text).trim();
    return text ? [text] : [];
  }).join("\n").trim();
}

export type RawEvent = { kind: EventKind; text: string; tool?: string; timestamp: string; injected?: true };
type Projected = Omit<RawEvent, "timestamp">;

/** Readable user and assistant text, injected context left out. */
function transcriptOf(events: RawEvent[]): TranscriptMessage[] {
  return events.flatMap(({ kind, text, timestamp, injected }) =>
    (kind === "user" || kind === "assistant") && !injected ? [{ role: kind, text, timestamp }] : []);
}

/** Scalar leaves as `key: value` lines, so a term matches decoded tool input rather than its JSON spelling. */
function leaves(value: unknown, key = ""): string[] {
  if (typeof value === "string") return value ? [key ? `${key}: ${value}` : value] : [];
  if (typeof value === "number" || typeof value === "boolean") return [key ? `${key}: ${value}` : String(value)];
  if (Array.isArray(value)) return value.flatMap((item) => leaves(item, key));
  return isRecord(value) ? Object.entries(value).flatMap(([name, item]) => leaves(item, name)) : [];
}

const flatten = (value: unknown): string => leaves(value).join("\n");

function textEvent(role: string, content: unknown): Projected[] {
  if (role !== "user" && role !== "assistant") return [];
  const text = contentText(content);
  return text ? [{ kind: role, text, ...(isInjected(role, text) ? { injected: true as const } : {}) }] : [];
}

function partEvents(content: unknown, kind: "thinking" | "tool_call", type: string, text: (part: Json) => string, tool?: (part: Json) => string): Projected[] {
  return (Array.isArray(content) ? content : []).flatMap((part): Projected[] => {
    if (!isRecord(part) || part.type !== type) return [];
    const value = text(part).trim(), name = tool?.(part);
    return value ? [{ kind, text: value, ...(name ? { tool: name } : {}) }] : [];
  });
}

const toolEvent = (kind: "tool_call" | "tool_output", tool: string, text: string): Projected[] =>
  text.trim() ? [{ kind, text: text.trim(), ...(tool ? { tool } : {}) }] : [];

function outputText(output: unknown): string {
  return typeof output === "string" ? output : Array.isArray(output) ? contentText(output) : flatten(output);
}

function isInjected(role: string, text: string): boolean {
  return role === "user" && [
    "# AGENTS.md instructions",
    "<environment_context",
    "<skill>",
    "Base directory for this skill:",
    "⚠",
  ].some((prefix) => text.startsWith(prefix));
}

function readLines(path: string, strict = false): string[] {
  if (strict) return readText(path).split(/\r?\n/);
  try {
    return readText(path).split(/\r?\n/);
  } catch {
    return [];
  }
}

type HeadLines = Iterable<string> & { next(): string | undefined };

function withHeadLines<T>(path: string, limit: number, fn: (lines: HeadLines) => T): T {
  const gen = (function* (): Generator<string> {
    if (path.endsWith(".zst")) {
      const data = readSession(path);
      let start = 0, emitted = 0;
      while (emitted < limit && start < data.length) {
        const nl = data.indexOf(10, start);
        const end = nl < 0 ? data.length : nl;
        const lineEnd = end > start && data[end - 1] === 13 ? end - 1 : end;
        yield data.subarray(start, lineEnd).toString("utf8");
        emitted++;
        if (nl < 0) break;
        start = nl + 1;
      }
      return;
    }
    let fd: number | undefined;
    const ahead = prefetched?.get(path);
    try {
      let pending = Buffer.alloc(0), lines = 0, capacity = 8192, position = 0;
      while (lines < limit) {
        let chunk = ahead?.head ?? Buffer.alloc(0), length = 0;
        if (ahead && position === 0) length = chunk.length;
        else if (!ahead || position < ahead.size) {
          fd ??= openSync(path, "r");
          chunk = Buffer.allocUnsafe(capacity);
          length = readSync(fd, chunk, 0, capacity, position);
        }
        position += length;
        if (!length) {
          if (pending.length) yield pending.toString("utf8").replace(/\r$/, "");
          break;
        }
        const data = pending.length ? Buffer.concat([pending, chunk.subarray(0, length)]) : chunk.subarray(0, length);
        capacity = Math.min(capacity * 2, 262_144);
        // 整块解码到最后一个换行；块尾那半行留成 Buffer 等下一轮补齐，避免在 UTF-8 字符中间截断。
        const split = data.lastIndexOf(10);
        if (split < 0) {
          pending = Buffer.from(data);
          continue;
        }
        const text = data.toString("utf8", 0, split);
        pending = Buffer.from(data.subarray(split + 1));
        for (let start = 0; lines < limit;) {
          const newline = text.indexOf("\n", start);
          const end = newline < 0 ? text.length : newline;
          yield text.slice(start, end > start && text.charCodeAt(end - 1) === 13 ? end - 1 : end);
          lines++;
          if (newline < 0) break;
          start = newline + 1;
        }
      }
    } catch {
      return;
    } finally {
      if (fd !== undefined) closeSync(fd);
    }
  })();
  const view: HeadLines = {
    next: () => {
      const step = gen.next();
      return step.done ? undefined : step.value;
    },
    [Symbol.iterator]: () => gen,
  };
  try {
    return fn(view);
  } finally {
    gen.return(undefined);
  }
}

function openTempWalSnapshot(copyPath: string, baseDir: string): Database {
  const resolvedCopy = resolve(copyPath);
  const resolvedBase = resolve(baseDir);
  if (!resolvedCopy.startsWith(`${resolvedBase}${sep}`) || !basename(dirname(resolvedCopy)).startsWith(".agy-metadata-")) {
    throw new Error(`refusing to open non-snapshot DB read-write: ${copyPath}`);
  }
  return new Database(resolvedCopy);
}

function openAgyRenameDb(dbFile: string, isArchive: boolean): Database {
  if (isArchive) throw new CatalogError("invalid", "归档会话不支持重命名");
  return new Database(dbFile);
}

function latest(paths: string[]): string | undefined {
  return paths.sort((left, right) => statSync(right).mtimeMs - statSync(left).mtimeMs)[0];
}

async function setCodexSessionName(executable: string | null, codexHome: string, id: string, name: string): Promise<void> {
  if (!executable) throw new CatalogError("invalid", "找不到 Codex CLI，无法更新 Session 名称");
  const child = Bun.spawn([executable, "app-server", "--stdio"], {
    env: { ...process.env, CODEX_HOME: codexHome },
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
  });
  let timeout: ReturnType<typeof setTimeout> | undefined;
  try {
    const exchange = async () => {
      const decoder = new TextDecoder();
      const reader = child.stdout.getReader();
      let buffer = "";
      const send = (value: Json) => {
        child.stdin.write(JSON.stringify(value) + "\n");
        child.stdin.flush();
      };
      const response = async (requestId: number): Promise<void> => {
        while (true) {
          while (!buffer.includes("\n")) {
            const { value, done } = await reader.read();
            if (done) throw new Error("Codex app-server 提前退出");
            buffer += decoder.decode(value, { stream: true });
          }
          const newline = buffer.indexOf("\n");
          const message = parseRecord(buffer.slice(0, newline));
          buffer = buffer.slice(newline + 1);
          if (!message || message.id !== requestId) continue;
          const error = isRecord(message.error) ? message.error : undefined;
          if (error) throw new Error(stringValue(error.message) || "Codex app-server 请求失败");
          return;
        }
      };
      send({ id: 1, method: "initialize", params: { clientInfo: { name: "agent-sessions", version: packageJson.version }, capabilities: {} } });
      await response(1);
      send({ method: "initialized" });
      send({ id: 2, method: "thread/name/set", params: { threadId: id, name } });
      await response(2);
      child.stdin.end();
      if (await child.exited !== 0) throw new Error("Codex app-server 退出异常");
    };
    await Promise.race([
      exchange(),
      new Promise<never>((_, reject) => {
        timeout = setTimeout(() => { child.kill(); reject(new Error("Codex app-server 超时")); }, 5_000);
      }),
    ]);
  } catch (cause) {
    throw new CatalogError("invalid", `Codex Session 名称更新失败: ${cause instanceof Error ? cause.message : String(cause)}`);
  } finally {
    clearTimeout(timeout);
    try { child.stdin.end(); } catch {}
    if (child.exitCode === null) child.kill();
  }
}

// 从文件尾往前按 64KB 推进，块与块之间 yield 一次 undefined 让调用方判定够不够；
// 找到就停，不必像按窗口重读那样为了多看 1MB 把前 64KB 再读一遍。
// 不含任何 needle 的块里没有调用方关心的行，跳过解码直接往前翻。
function* tailLines(read: (chunk: Buffer, length: number, offset: number) => void, size: number, needles: Buffer[]): Generator<string | undefined> {
  let offset = size, carry = Buffer.alloc(0);
  while (offset > 0 && size - offset < TAIL_LIMIT) {
    const length = Math.min(TAIL_CHUNK, offset);
    offset -= length;
    const chunk = Buffer.allocUnsafe(length);
    read(chunk, length, offset);
    const block = carry.length ? Buffer.concat([chunk, carry]) : chunk;
    // 块首那半行要等下一块补齐，留成 Buffer 以免在 UTF-8 字符中间截断。
    const split = offset === 0 ? -1 : block.indexOf(10);
    if (split < 0 && offset > 0) {
      carry = block;
      yield undefined;
      continue;
    }
    carry = split < 0 ? Buffer.alloc(0) : block.subarray(0, split);
    if (!needles.some((needle) => block.indexOf(needle, split + 1) >= 0)) {
      yield undefined;
      continue;
    }
    const text = block.toString("utf8", split + 1);
    for (let end = text.length; end > 0;) {
      const newline = text.lastIndexOf("\n", end - 1);
      if (newline + 1 < end) yield text.slice(newline + 1, end);
      end = newline;
    }
    yield undefined;
  }
}

function tailMetadata(path: string, tool: Tool): Pick<Metadata, "model" | "thinking_level"> {
  if (path.endsWith(".zst")) return { model: "", thinking_level: "" };
  let size: number;
  try {
    size = statSync(path).size;
  } catch {
    return { model: "", thinking_level: "" };
  }
  let model = "", record: Json | undefined, fd: number | undefined;
  const ahead = prefetched?.get(path)?.size === size ? prefetched.get(path) : undefined;
  const read = (chunk: Buffer, length: number, offset: number) => {
    const start = ahead ? offset - (size - ahead.tail.length) : -1;
    if (ahead && start >= 0) ahead.tail.copy(chunk, 0, start, start + length);
    else readSync(fd ??= openSync(path, "r"), chunk, 0, length, offset);
  };
  try {
    for (const line of tailLines(read, size, TAIL_NEEDLES[tool])) {
      if (line === undefined) {
        if (tool === "pi") continue;
        const thinking_level = tool === "codex" && isRecord(record?.payload)
          ? stringValue(record.payload.effort) : stringValue(record?.effort);
        if ((model || thinking_level) && (tool !== "codex" || record)) return { model, thinking_level };
        continue;
      }
      if (tool === "pi") {
        if (!/"(?:model|modelId)"\s*:/.test(line)) continue;
        const entry = parseRecord(line);
        const message = entry?.type === "message" && isRecord(entry.message) && entry.message.role === "assistant" ? entry.message : undefined;
        const source = entry?.type === "model_change" ? entry : message;
        const id = stringValue(source?.modelId) || stringValue(source?.model) || (message ? stringValue(entry?.modelId) : "");
        const provider = stringValue(source?.provider) || (message ? stringValue(entry?.provider) : "");
        if (id) return { model: provider ? `${provider}/${id}` : id, thinking_level: "" };
        continue;
      }
      model ||= [...line.matchAll(/"model":"([^"]+)"/g)]
        .map((match) => match[1]!)
        .filter((value) => !value.startsWith("<"))
        .at(-1) ?? "";
      if (!record && line.includes(tool === "codex" ? '"turn_context"' : '"effort"')) {
        const parsed = parseRecord(line);
        if (parsed && (tool === "codex" ? parsed.type === "turn_context" : typeof parsed.effort === "string")) record = parsed;
      }
    }
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
  return { model, thinking_level: "" };
}

function parseMetadata(adapter: Adapter, path: string): Metadata | null {
  const parsed = adapter.parse(path);
  if (!parsed) return null;
  const tail = tailMetadata(path, adapter.tool);
  return { ...parsed, first_msg: oneLine(parsed.first_msg, 240), model: parsed.model || tail.model, thinking_level: parsed.thinking_level || tail.thinking_level };
}

export type AgySummaryMeta = { cwd: string; title: string; parentId: string; agentName: string };
export type IndexFileItem = {
  path: string;
  role: "main" | "child" | "orphan";
  kind?: "agent" | "tool_result_file";
  parseMetadata: boolean;
};
export type IndexBatchJob = {
  tool: Tool;
  root: string;
  archive: boolean;
  items: IndexFileItem[];
  toolOutTokenCap: number;
  archivedRoot?: string;
  indexed?: [string, ParsedMetadata | null][];
  subagents?: [string, string][];
  agyMeta?: [string, AgySummaryMeta][];
};
export type IndexBatchResult = {
  metadata?: Metadata | null | undefined;
  tokens?: FileTokenPayload | undefined;
  claudeTitle?: { id: string; title: string } | undefined;
  unreadable?: boolean | undefined;
};

function streamTally(stream: (onEvent: (event: RawEvent) => void) => void, terms: Term[], thread: string): Tally {
  const result = createTally();
  let ordinal = 0;
  stream((event) => feedTally(result, event, ordinal++, terms, thread));
  return result;
}

export function runIndexBatch(job: IndexBatchJob): IndexBatchResult[] {
  const adapter: JsonlAdapter = job.tool === "claude" ? new ClaudeAdapter(job.root, job.archive)
    : job.tool === "pi" ? new PiAdapter(job.root, job.archive)
      : job.tool === "agy" ? AgyAdapter.workerParser(job.root, job.archive, job.agyMeta ?? [])
        : job.tool === "chatgpt" ? new ChatGptAdapter(job.root, job.archive)
          : CodexAdapter.workerParser(job.root, job.archive, job.indexed ?? [], job.subagents ?? [], job.archivedRoot ?? "");

  return job.items.map((item): IndexBatchResult => {
    let metadata: Metadata | null | undefined;
    if (item.parseMetadata) {
      try { metadata = parseMetadata(adapter, item.path); }
      catch (error) {
        if (error instanceof CatalogError && error.code === "unreadable") return { unreadable: true };
        return { metadata: null };
      }
      if (metadata === null) return { metadata: null };
    }

    const userTok = createTokenizer();
    const asstTok = createTokenizer();
    const thinkTok = createTokenizer();
    const callTok = createTokenizer({ maxFreq: 5 });
    const outTok = createTokenizer({ maxFreq: 1, maxUnique: job.toolOutTokenCap });
    const feedEvent = (event: RawEvent) => {
      if (event.injected) return;
      if (event.kind === "user") userTok.feed(event.text);
      else if (event.kind === "assistant") asstTok.feed(event.text);
      else if (event.kind === "thinking") thinkTok.feed(event.text);
      else if (event.kind === "tool_call") callTok.feed(event.text);
      else outTok.feed(event.text);
    };

    const collectClaudeTitle = job.tool === "claude" && item.role === "main";
    let titleId = "", customTitle = "", aiTitle = "";
    const keepMainClaude = item.role === "main" && job.tool === "claude";

    try {
      if (item.role !== "main" && item.kind === "tool_result_file") {
        forEachLine(item.path, (line) => outTok.feed(line));
      } else {
        forEachLine(item.path, (line) => {
          if (collectClaudeTitle && line.includes("-title")) {
            const rec = parseRecord(line);
            const sid = rec ? stringValue(rec.sessionId) : "";
            if (rec && sid) {
              if (rec.type === "custom-title" && rec.customTitle) { titleId = sid; customTitle = stringValue(rec.customTitle); }
              else if (rec.type === "ai-title" && rec.aiTitle) { titleId ||= sid; aiTitle = stringValue(rec.aiTitle); }
            }
          }
          adapter.projectLine(line, feedEvent, keepMainClaude ? (record) => !record.isSidechain : undefined);
        });
      }
    } catch {
      return { metadata, unreadable: true };
    }

    const resolvedTitle = customTitle || aiTitle;
    const claudeTitle = titleId && resolvedTitle ? { id: titleId, title: resolvedTitle } : undefined;
    if (claudeTitle && metadata && !metadata.upstream_name) {
      metadata.upstream_name = claudeTitle.title;
    }
    return {
      metadata,
      tokens: {
        user: userTok.finish(),
        assistant: asstTok.finish(),
        thinking: thinkTok.finish(),
        toolCall: callTok.finish(),
        toolOut: outTok.finish(),
      },
      claudeTitle,
    };
  });
}

async function runIndexWorkers(jobs: IndexBatchJob[]): Promise<IndexBatchResult[][]> {
  const results: IndexBatchResult[][] = [];
  const maxWorkers = Math.min(2, Math.max(1, navigator.hardwareConcurrency - 1));
  const workers = Array.from({ length: Math.min(jobs.length, maxWorkers) },
    // A compiled binary embeds the worker under its source path, which import.meta.url does not resolve to.
    () => (import.meta.url.includes("/$bunfs/")
      ? new Worker("./src/indexWorker.ts")
      : new Worker(new URL("./indexWorker.ts", import.meta.url))));
  let next = 0;
  try {
    await Promise.all(workers.map((worker) => new Promise<void>((resolve, reject) => {
      const send = () => {
        if (next >= jobs.length) return resolve();
        const index = next++;
        worker.onmessage = (event: MessageEvent<IndexBatchResult[]>) => { results[index] = event.data; send(); };
        worker.postMessage(jobs[index]);
      };
      worker.onerror = (event) => reject(event.error ?? new Error(event.message));
      send();
    })));
  } finally {
    for (const worker of workers) worker.terminate();
  }
  return results;
}

abstract class JsonlAdapter implements Adapter {
  abstract readonly tool: Tool;
  discoveredCount = 0;
  constructor(readonly root: string, protected realPaths = false) {}
  abstract discover(): string[];
  abstract parse(path: string): ParsedMetadata | null;
  abstract loadNames(paths: string[]): Map<string, string>;
  abstract rename(id: string, name: string): Promise<void>;

  metadataSignature(_path: string): string { return ""; }

  upstreamSignature(): string { return ""; }

  indexJob(items: IndexFileItem[], toolOutTokenCap: number): IndexBatchJob {
    return { tool: this.tool, root: this.root, archive: this.realPaths, items, toolOutTokenCap };
  }

  async children(_knownFiles?: Map<string, StoredFileRow>): Promise<Children> { return { files: [], unreadable: [] }; }

  label(file: ChildFile): string { return file.thread; }

  history(_path: string): string[] { return []; }

  protected files(pattern: string): string[] {
    const files = existsSync(this.root) ? [...new Bun.Glob(pattern).scanSync({ cwd: this.root, absolute: true, dot: true })] : [];
    this.discoveredCount = files.length;
    return this.realPaths ? files.filter((path) => this.allowed(path)) : files;
  }

  allowed(path: string): boolean {
    if (this.realPaths) return realContained(this.root, path);
    const child = relative(resolve(this.root), resolve(path));
    return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
  }

  findFile(id: string): string | undefined {
    return latest(this.discover().filter((path) => this.parse(path)?.id === id));
  }

  abstract project(record: Json): Projected[];

  /** Lines that cannot project to an event are skipped before JSON.parse. */
  protected projectable(_line: string): boolean { return true; }

  projectLine(line: string, onEvent: (event: RawEvent) => boolean | void, keep?: (record: Json) => boolean): boolean {
    if (!this.projectable(line)) return true;
    const record = parseRecord(line);
    if (!record || (keep && !keep(record))) return true;
    const timestamp = stringValue(record.timestamp) || stringValue(record.created_at);
    for (const event of this.project(record)) {
      if (onEvent({ ...event, timestamp }) === false) return false;
    }
    return true;
  }

  protected streamEventsFromFile(path: string, onEvent: (event: RawEvent) => boolean | void, keep?: (record: Json) => boolean, endByteOffset?: number): void {
    forEachLine(path, (line) => this.projectLine(line, onEvent, keep), endByteOffset);
  }

  eventsFromText(text: string, keep: (record: Json) => boolean = () => true): RawEvent[] {
    const output: RawEvent[] = [];
    for (const line of text.split(/\r?\n/)) {
      this.projectLine(line, (event) => { output.push(event); }, keep);
    }
    return output;
  }

  protected eventsOf(text: string, keep: (record: Json) => boolean = () => true): RawEvent[] {
    return this.eventsFromText(text, keep);
  }

  protected mainFile(id: string, path?: string): string {
    const file = path ?? this.findFile(id);
    if (!file) throw new CatalogError("not_found", `找不到 ${this.tool} session 文件: ${id}`);
    return file;
  }

  events(id: string, path?: string): RawEvent[] {
    const output: RawEvent[] = [];
    this.streamEvents(id, path, (event) => { output.push(event); });
    return output;
  }

  streamEvents(id: string, path: string | undefined, onEvent: (event: RawEvent) => boolean | void): void {
    this.streamEventsFromFile(this.mainFile(id, path), onEvent);
  }

  singleFileEvents(path: string): RawEvent[] {
    const output: RawEvent[] = [];
    this.streamEventsFromFile(path, (event) => { output.push(event); });
    return output;
  }

  childEvents(file: ChildFile): RawEvent[] {
    const output: RawEvent[] = [];
    this.streamChildEvents(file, (event) => { output.push(event); });
    return output;
  }

  streamChildEvents(file: ChildFile, onEvent: (event: RawEvent) => boolean | void): void {
    this.streamEventsFromFile(file.path, onEvent);
  }
}

class ClaudeAdapter extends JsonlAdapter {
  readonly tool = "claude" as const;

  constructor(root: string, private archive = false) { super(root, archive); }

  discover(): string[] {
    if (this.archive) {
      return this.files("**/*.jsonl")
        .filter((path) => !basename(path).startsWith("agent-") && !relative(this.root, path).split(sep).includes("subagents"));
    }
    const output: string[] = [];
    if (!existsSync(this.root)) { this.discoveredCount = 0; return output; }
    let discovered = 0;
    try {
      for (const project of readdirSync(this.root, { withFileTypes: true })) {
        if (!project.isDirectory()) continue;
        const projectDir = join(this.root, project.name);
        let entries: Dirent[];
        try { entries = readdirSync(projectDir, { withFileTypes: true }); } catch { continue; }
        for (const entry of entries) {
          if (!entry.isFile() || !entry.name.endsWith(".jsonl")) continue;
          discovered++;
          if (!entry.name.startsWith("agent-")) output.push(join(projectDir, entry.name));
        }
      }
    } catch {}
    this.discoveredCount = discovered;
    return output;
  }

  parse(path: string): ParsedMetadata | null {
    return withHeadLines(path, MAX_HEAD_LINES, (lines) => {
      let cwd = "", first = "", originalId = "", recognized = false, birth: number | undefined;
      for (const line of lines) {
        if (cwd && birth !== undefined && !line.includes('"user"')) continue;
        const record = parseRecord(line);
        if (!record) continue;
        if (this.archive && record.isSidechain === true) return null;
        originalId ||= stringValue(record.sessionId);
        recognized ||= ["user", "assistant", "system"].includes(stringValue(record.type));
        cwd ||= stringValue(record.cwd);
        birth ??= isoToEpoch(record.timestamp);
        if (!first && record.type === "user" && !record.isSidechain) {
          const message = isRecord(record.message) ? record.message : this.archive ? record : {};
          const text = contentText(message.content);
          if (text && !text.startsWith("<") && !text.startsWith("Caveat:")) first = text;
        }
        if (cwd && first) break;
      }
      if (this.archive ? !recognized : !cwd) return null;
      const id = this.archive && originalId ? originalId : basename(path, ".jsonl");
      return { id, cwd: cwd || "?", first_msg: first, birth, upstream_name: "" };
    });
  }

  loadNames(paths: string[]): Map<string, string> {
    const custom = new Map<string, string>();
    // Claude writes sessions-index.json beside its project's session files.
    // Inline custom-title / ai-title records inside .jsonl files are extracted in-pass during indexing.
    for (const path of new Set(paths.map((path) => join(dirname(path), "sessions-index.json")))) {
      if (!this.allowed(path)) continue;
      try {
        const data: unknown = JSON.parse(readFileSync(path, "utf8"));
        const entries = isRecord(data) && Array.isArray(data.entries) ? data.entries : [];
        for (const entry of entries) if (isRecord(entry) && entry.customTitle)
          if (!custom.has(stringValue(entry.sessionId))) custom.set(stringValue(entry.sessionId), stringValue(entry.customTitle));
      } catch {}
    }
    return custom;
  }

  protected override projectable(line: string): boolean { return line.includes(this.archive ? '"content"' : '"message"'); }

  project(record: Json): Projected[] {
    const type = stringValue(record.type);
    if (type !== "user" && type !== "assistant") return [];
    const message = isRecord(record.message) ? record.message : this.archive ? { ...record, role: type } : undefined;
    if (!message) return [];
    const content = message.content;
    return [
      ...partEvents(content, "thinking", "thinking", (part) => stringValue(part.thinking)),
      // Tool-result records carry the output twice; the content block is the copy that stays readable.
      ...record.toolUseResult ? toolEvent("tool_output", "", contentText(content)) : textEvent(stringValue(message.role), content),
      ...(Array.isArray(content) ? content : []).flatMap((part): Projected[] => {
        if (!isRecord(part)) return [];
        if (part.type === "tool_use") return toolEvent("tool_call", stringValue(part.name), `${stringValue(part.name)}: ${flatten(part.input)}`);
        return part.type === "tool_result" ? toolEvent("tool_output", "", contentText(part.content)) : [];
      }),
    ];
  }

  // Subagent files are sidechain throughout; only a main file drops sidechain records.
  override streamEvents(id: string, path: string | undefined, onEvent: (event: RawEvent) => boolean | void): void {
    this.streamEventsFromFile(this.mainFile(id, path), onEvent, (record) => !record.isSidechain);
  }

  override singleFileEvents(path: string): RawEvent[] {
    const output: RawEvent[] = [];
    this.streamEventsFromFile(path, (event) => { output.push(event); }, (record) => !record.isSidechain);
    return output;
  }

  override streamChildEvents(file: ChildFile, onEvent: (event: RawEvent) => boolean | void): void {
    if (file.kind === "agent") { super.streamChildEvents(file, onEvent); return; }
    forEachLine(file.path, (text) => onEvent({ kind: "tool_output", text, timestamp: "" }));
  }

  override async children(): Promise<Children> {
    const unreadable: Unreadable[] = [];
    // Live layout: <project>/agent-*.jsonl (legacy), <project>/<session>/subagents/**/agent-*.jsonl, <project>/<session>/tool-results/*.txt.
    const agent = (parts: string[]) => parts.at(-1)!.startsWith("agent-") && parts.at(-1)!.endsWith(".jsonl")
      && (this.archive || parts.length === 2 || parts[2] === "subagents");
    const result = (parts: string[]) => parts.at(-1)!.endsWith(".txt") && parts.at(-2) === "tool-results" && (this.archive || parts.length === 4);
    const paths = walk(this.root, (parts) => agent(parts) || result(parts), unreadable).filter((path) => this.allowed(path));
    const parentDirectory = (parts: string[], marker: string) => parts[parts.lastIndexOf(marker) - 1] ?? "";
    const files = paths.map((path): ChildFile => {
      const parts = relative(this.root, path).split(sep);
      if (path.endsWith(".txt")) return { kind: "tool_result_file", path, thread: basename(path), parentOriginalId: parentDirectory(parts, "tool-results") };
      const thread = basename(path, ".jsonl").slice("agent-".length);
      if (parts.includes("subagents")) return { kind: "agent", path, thread, parentOriginalId: parentDirectory(parts, "subagents") };
      const parent = stringValue(parseRecord(headLine(path))?.sessionId);
      return { kind: "agent", path, thread, ...(parent ? { parentOriginalId: parent } : {}) };
    });
    return { files, unreadable };
  }

  override label(file: ChildFile): string {
    const sidecar = file.path.replace(/\.jsonl$/, ".meta.json");
    if (file.kind !== "agent" || !existsSync(sidecar)) return file.thread;
    try {
      const meta: unknown = JSON.parse(readSession(sidecar).toString("utf8"));
      return isRecord(meta) && (stringValue(meta.description) || stringValue(meta.agentType)) || file.thread;
    } catch (error) {
      if (error instanceof CatalogError || error instanceof SyntaxError) return file.thread;
      throw error;
    }
  }

  async rename(id: string, name: string, locatedPath?: string): Promise<void> {
    const path = locatedPath ?? this.findFile(id);
    if (!path) throw new CatalogError("not_found", `找不到 claude session 文件: ${id}`);
    appendFileSync(path, JSON.stringify({ type: "custom-title", customTitle: name, sessionId: id }) + "\n");
  }
}

class CodexAdapter extends JsonlAdapter {
  readonly tool = "codex" as const;

  static workerParser(root: string, archive: boolean, indexed: [string, ParsedMetadata | null][], subagents: [string, string][], archivedRoot = ""): CodexAdapter {
    const adapter = new CodexAdapter(root, "", "", null, archive, "", archivedRoot);
    adapter.indexedMetadata = new Map(indexed);
    adapter.archiveSubagents = new Map(subagents);
    return adapter;
  }

  override indexJob(items: IndexFileItem[], toolOutTokenCap: number): IndexBatchJob {
    return {
      ...super.indexJob(items, toolOutTokenCap),
      ...(this.archivedRoot ? { archivedRoot: this.archivedRoot } : {}),
      indexed: [...this.indexedMetadata], subagents: [...this.archiveSubagents],
    };
  }

  override upstreamSignature(): string {
    return [this.indexFile, this.stateFile, `${this.stateFile}-wal`].map((path) => {
      try { const stat = statSync(path); return `${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}`; } catch { return ""; }
    }).join("|");
  }

  upstreamUpdate(path: string, prev: StoredSession): Partial<Metadata> | null {
    const indexedPath = this.archive ? realPath(path) : resolve(path).replace(/\.zst$/, "");
    if (this.archive && this.archiveSubagents.get(indexedPath) === prev.original_id) return null;
    const indexed = this.indexedMetadata.get(indexedPath);
    if (indexed === null) return null;
    const model = (this.archive ? indexed?.model : this.models.get(prev.original_id)) || indexed?.model || prev.model;
    const upstreamName = this.names.get(prev.original_id) || indexed?.upstream_name || prev.name;
    return {
      cwd: indexed?.cwd || prev.cwd,
      first_msg: indexed?.first_msg || prev.first_msg,
      birth: indexed?.birth ?? prev.birth,
      model,
      thinking_level: indexed?.thinking_level || prev.thinking_level || "",
      upstream_name: upstreamName,
    };
  }

  private firstMessages = new Map<string, string>();
  private models = new Map<string, string>();
  private indexedMetadata = new Map<string, ParsedMetadata | null>();
  private archiveSubagents = new Map<string, string>();
  private historyFiles: string[] | undefined;
  private names = new Map<string, string>();
  private namesSignature = "";
  private namesLoaded = false;
  private metadataRevision = "";
  constructor(root: string, private indexFile: string, private stateFile: string, private codexPath: string | null, private archive = false, private snapshotDirectory = "", private archivedRoot = "") { super(root, archive); }

  override allowed(path: string): boolean {
    if (super.allowed(path)) return true;
    if (this.archive || !this.archivedRoot) return false;
    const child = relative(resolve(this.archivedRoot), resolve(path));
    return child !== "" && child !== ".." && !child.startsWith(`..${sep}`) && !isAbsolute(child);
  }

  discover(): string[] {
    if (this.archive) {
      this.historyFiles = this.files("**/*.jsonl");
      return this.historyFiles;
    }
    const active = this.files("*/*/*/rollout-*.{jsonl,jsonl.zst}");
    const archived = this.archivedRoot && existsSync(this.archivedRoot)
      ? [...new Bun.Glob("**/rollout-*.{jsonl,jsonl.zst}").scanSync({ cwd: this.archivedRoot, absolute: true, dot: true })]
      : [];
    this.discoveredCount = active.length + archived.length;
    this.historyFiles = [...active, ...archived];
    return this.historyFiles;
  }

  parse(path: string): ParsedMetadata | null {
    const indexedPath = this.archive ? realPath(path) : resolve(path).replace(/\.zst$/, "");
    if (!this.archive && this.indexedMetadata.has(indexedPath)) {
      const indexed = this.indexedMetadata.get(indexedPath);
      if (!indexed) return null;
      const meta = parseRecord(headLine(path));
      const payload = meta && isRecord(meta.payload) ? meta.payload : undefined;
      const birth = isoToEpoch(payload?.timestamp) ?? isoToEpoch(meta?.timestamp);
      const cwd = stringValue(payload?.cwd);
      return { ...indexed, ...(cwd ? { cwd } : {}), ...(birth === undefined ? {} : { birth }), ...historyBase(payload) };
    }
    return withHeadLines(path, MAX_HEAD_LINES + 1, (lines) => {
      const meta = parseRecord(lines.next() ?? "");
      const legacy = this.archive && meta?.type === undefined && typeof meta?.id === "string"
        && (typeof meta.instructions === "string" || meta.instructions === null) && isoToEpoch(meta.timestamp) !== undefined;
      const payload = meta && isRecord(meta.payload) ? meta.payload : legacy ? meta : undefined;
      const id = payload && stringValue(payload.id);
      if (!meta || !payload || !id || payload.thread_source === "subagent"
        || this.archive && (payload.source === "subagent" || isRecord(payload.source) && "subagent" in payload.source)) {
        return null;
      }
      const owned = this.archive ? this.indexedMetadata.get(indexedPath) : undefined;
      if (owned === null || this.archive && this.archiveSubagents.get(indexedPath) === id) return null;
      const indexed = owned?.id === id ? owned : undefined;
      let first = (this.archive ? indexed?.first_msg : this.firstMessages.get(id))?.trim() ?? "";
      if (!first || ["<", "#", "⚠"].some((prefix) => first.startsWith(prefix))) {
        first = "";
        for (const line of lines) {
          if (!line.includes("user")) continue;
          const record = parseRecord(line);
          const value = legacy && record?.type === "message" ? record : record?.payload;
          if (!isRecord(value)) continue;
          if (value.type === "user_message") first = stringValue(value.message).trim();
          else {
            const item = isRecord(value.item) ? value.item : value;
            if (item.role === "user") first = contentText(item.content);
          }
          if (first && !["<", "#", "⚠"].some((prefix) => first.startsWith(prefix))) break;
          first = "";
        }
      }
      const model = this.archive ? indexed?.model : this.models.get(id);
      return {
        id,
        cwd: stringValue(payload.cwd) || "?",
        first_msg: first,
        birth: isoToEpoch(payload.timestamp) ?? isoToEpoch(meta.timestamp),
        upstream_name: this.archive ? indexed?.upstream_name ?? "" : "",
        ...(model ? { model } : {}),
        ...historyBase(payload),
      };
    });
  }

  metadataSignature(path: string): string {
    const indexedPath = this.archive ? realPath(path) : resolve(path).replace(/\.zst$/, "");
    if (this.archiveSubagents.has(indexedPath)) return JSON.stringify(["subagent", this.archiveSubagents.get(indexedPath)]);
    return this.indexedMetadata.has(indexedPath)
      ? JSON.stringify(this.indexedMetadata.get(indexedPath))
      : this.metadataRevision;
  }

  loadNames(): Map<string, string> {
    if (this.archive && [this.indexFile, this.stateFile, `${this.stateFile}-wal`, `${this.stateFile}-shm`]
      .some((path) => existsSync(path) && !this.allowed(path))) {
      this.indexedMetadata.clear();
      this.archiveSubagents.clear();
      this.metadataRevision = "unavailable";
      return new Map();
    }
    const signature = [this.indexFile, this.stateFile, `${this.stateFile}-wal`].map((path) => {
      try { const stat = statSync(path); return `${stat.ctimeMs}:${stat.size}`; } catch { return ""; }
    }).join("|");
    if (this.namesLoaded && signature === this.namesSignature) return this.names;
    const names = new Map<string, string>();
    const firstMessages = new Map<string, string>();
    const models = new Map<string, string>();
    const indexedMetadata = new Map<string, ParsedMetadata | null>();
    const archiveSubagents = new Map<string, string>();
    let indexLines: string[];
    try { indexLines = readLines(this.indexFile, existsSync(this.indexFile)); }
    catch { return this.namesLoaded ? this.names : names; }
    for (const line of indexLines) {
      const record = parseRecord(line), id = record && stringValue(record.id);
      if (!record || !id) continue;
      const name = stringValue(record.thread_name);
      if (name) names.set(id, name); else names.delete(id);
    }
    if (!existsSync(this.stateFile)) {
      this.firstMessages = firstMessages;
      this.models = models;
      this.indexedMetadata = indexedMetadata;
      this.archiveSubagents = archiveSubagents;
      this.names = names;
      this.namesSignature = signature;
      this.namesLoaded = true;
      this.metadataRevision = signature;
      return this.names;
    }
    let database: Database | undefined;
    let snapshot: string | undefined;
    try {
      let stateFile = this.stateFile;
      if (this.archive) {
        mkdirSync(this.snapshotDirectory, { recursive: true });
        snapshot = mkdtempSync(join(this.snapshotDirectory, ".codex-metadata-"));
        stateFile = join(snapshot, "state.sqlite");
        copyFileSync(this.stateFile, stateFile);
        if (existsSync(`${this.stateFile}-wal`)) copyFileSync(`${this.stateFile}-wal`, `${stateFile}-wal`);
      }
      database = new Database(stateFile, { readonly: true });
      const columns = new Set((database.query("SELECT name FROM pragma_table_info('threads')").all() as Json[]).map((row) => stringValue(row.name)));
      const optional = (name: string) => columns.has(name) ? name : `NULL AS ${name}`;
      const rows = database.query(`SELECT id, title, first_user_message, ${optional("model")}, ${optional("rollout_path")}, ${optional("cwd")}, ${optional("created_at")}, ${optional("created_at_ms")}, ${optional("thread_source")}, ${optional("reasoning_effort")} FROM threads`).all() as Json[];
      for (const row of rows) {
        const id = stringValue(row.id), title = stringValue(row.title), first = stringValue(row.first_user_message);
        if (!this.archive) {
          if (id && first) firstMessages.set(id, first);
          if (id && stringValue(row.model)) models.set(id, stringValue(row.model));
          if (!names.has(id) && title && title !== stringValue(row.first_user_message)) names.set(id, title);
        }
        const path = stringValue(row.rollout_path);
        if (!id || !path || this.archive && !this.allowed(path)) continue;
        const indexedPath = this.archive ? realPath(path) : resolve(path).replace(/\.zst$/, "");
        const validFirst = first && !["<", "#", "⚠"].some((prefix) => first.startsWith(prefix));
        if (row.thread_source === "subagent") {
          if (this.archive) archiveSubagents.set(indexedPath, id);
          else indexedMetadata.set(indexedPath, null);
        }
        else if (this.archive || validFirst) indexedMetadata.set(indexedPath, {
          id, cwd: stringValue(row.cwd) || "?", first_msg: validFirst ? first : "",
          birth: numberValue(row.created_at_ms) === undefined ? numberValue(row.created_at) : numberValue(row.created_at_ms)! / 1000,
          upstream_name: this.archive && title !== first ? title : "",
          ...(stringValue(row.model) ? { model: stringValue(row.model) } : {}),
          ...(stringValue(row.reasoning_effort) ? { thinking_level: stringValue(row.reasoning_effort) } : {}),
        });
      }
    } catch {
      if (this.archive) {
        this.indexedMetadata.clear();
        this.archiveSubagents.clear();
        this.metadataRevision = signature;
        return names;
      }
      return this.namesLoaded ? this.names : names;
    }
    finally {
      try { database?.close(); } finally { if (snapshot) rmSync(snapshot, { recursive: true, force: true }); }
    }
    this.firstMessages = firstMessages;
    this.models = models;
    this.indexedMetadata = indexedMetadata;
    this.archiveSubagents = archiveSubagents;
    this.names = names;
    this.namesSignature = signature;
    this.namesLoaded = true;
    this.metadataRevision = signature;
    return this.names;
  }

  protected override projectable(line: string): boolean {
    return this.archive || line.includes('"response_item"') || line.includes('"item_completed"');
  }

  project(record: Json): Projected[] {
    const payload = isRecord(record.payload) ? record.payload : undefined;
    const item = this.archive && record.type === "message" ? record
      : record.type === "response_item" ? payload : this.archive && !payload ? record : undefined;
    if (item) switch (item.type) {
      case "message": return textEvent(stringValue(item.role), item.content);
      case "function_call": return toolEvent("tool_call", stringValue(item.name), `${stringValue(item.name)}: ${stringValue(item.arguments)}`);
      case "custom_tool_call": return toolEvent("tool_call", stringValue(item.name), `${stringValue(item.name)}: ${stringValue(item.input)}`);
      case "local_shell_call": return toolEvent("tool_call", "local_shell", `local_shell: ${flatten(item.action)}`);
      case "function_call_output": case "custom_tool_call_output": case "local_shell_call_output":
        return toolEvent("tool_output", "", outputText(item.output));
      default: return [];
    }
    const done = record.type === "event_msg" && payload?.type === "item_completed" && isRecord(payload.item) ? payload.item : undefined;
    if (!done) return [];
    if (done.type === "CommandExecution") {
      const command = Array.isArray(done.command) ? done.command.map(stringValue).join(" ") : stringValue(done.command);
      return toolEvent("tool_output", "command", `${command}\n${stringValue(done.aggregated_output)}`);
    }
    if (done.type === "McpToolCall") {
      const tool = `${stringValue(done.server)}.${stringValue(done.tool)}`, result = isRecord(done.result) ? done.result : undefined;
      return toolEvent("tool_output", tool, [`${tool}: ${flatten(done.arguments)}`, contentText(result?.content) || flatten(result), flatten(done.error)].filter(Boolean).join("\n"));
    }
    if (done.type === "FileChange" && isRecord(done.changes))
      return toolEvent("tool_output", "file_change", Object.entries(done.changes).map(([path, change]) => `${path}\n${flatten(change)}`).join("\n"));
    return [];
  }

  override async children(knownFiles?: Map<string, StoredFileRow>): Promise<Children> {
    const unreadable: Unreadable[] = [];
    const rollout = (name: string) => name.startsWith("rollout-") && /\.jsonl(?:\.zst)?$/.test(name);
    const paths = walk(this.root, (parts) => this.archive
      ? /\.jsonl(?:\.zst)?$/.test(parts.at(-1)!)
      : parts.length === 4 && rollout(parts[3]!), unreadable).filter((path) => this.allowed(path));
    if (!this.archive && this.archivedRoot && existsSync(this.archivedRoot)) {
      paths.push(...walk(this.archivedRoot, (parts) => rollout(parts.at(-1)!), unreadable).filter((path) => this.allowed(path)));
    }
    // Skip reading 4KB heads for files already known to be main or skip with unchanged stat.
    const toProbe = knownFiles ? paths.filter((path) => {
      const existing = knownFiles.get(resolve(path));
      if (!existing || (existing.role !== "main" && existing.role !== "skip") || existing.unreadable) return true;
      try {
        const st = statSync(path);
        return existing.signature !== `${st.ctimeMs}:${st.mtimeMs}:${st.size}`;
      } catch { return true; }
    }) : paths;
    // A child's session_meta names itself and its parent in the first few hundred bytes, before base_instructions.
    const head = await heads(toProbe, 4096, unreadable);
    const files = toProbe.flatMap((path): ChildFile[] => {
      const text = head.get(path) ?? "", indexed = this.archiveSubagents.get(realPath(path));
      if (!indexed && !/"thread_source":"subagent"|"parent_thread_id"|"subagent":\{/.test(text)) return [];
      const field = (name: string) => text.match(new RegExp(`"${name}":"([^"]*)"`))?.[1] ?? "";
      const parent = field("parent_thread_id");
      return [{ kind: "agent", path, thread: field("id") || indexed || basename(path).replace(/\.jsonl(?:\.zst)?$/, ""), ...(parent ? { parentOriginalId: parent } : {}) }];
    });
    return { files, unreadable };
  }

  override label(file: ChildFile): string {
    const text = readSession(file.path).subarray(0, 4096).toString("utf8");
    const field = (name: string) => text.match(new RegExp(`"${name}":"([^"]*)"`))?.[1] ?? "";
    return field("agent_nickname") || field("agent_path") || file.thread;
  }

  /** The history_base chain of a rollout, newest first, each with the byte length it contributes. */
  private segments(path: string): { path: string; end?: number }[] {
    const segments: { path: string; end?: number }[] = [];
    const seen = new Set<string>();
    let segment: { path: string; end?: number } = { path };
    let candidates: string[] | undefined;
    while (true) {
      if (!this.allowed(segment.path) || seen.has(segment.path))
        throw new CatalogError("invalid", `Codex 会话历史链无效: ${segment.path}`);
      seen.add(segment.path);
      segments.push(segment);
      const meta = parseRecord(headLine(segment.path));
      const payload = meta && isRecord(meta.payload) ? meta.payload : undefined;
      const base = payload?.history_base;
      if (base === undefined || base === null) return segments;
      if (!isRecord(base) || typeof base.thread_id !== "string" || !base.thread_id
        || typeof base.end_byte_offset !== "number" || !Number.isSafeInteger(base.end_byte_offset) || base.end_byte_offset < 0)
        throw new CatalogError("invalid", `Codex 会话历史边界无效: ${segment.path}`);
      const named = (files: string[]) => files.filter((candidate) => {
        const name = basename(candidate).replace(/\.zst$/, "");
        return name.endsWith(`-${base.thread_id}.jsonl`) || name.endsWith(`_${base.thread_id}.jsonl`);
      });
      // Search resolves every continued row's chain; one walk serves them all unless a segment is newer than it.
      let matches = named(candidates ??= this.historyFiles ?? this.discover());
      if (!matches.length) matches = named(candidates = this.discover());
      if (matches.length !== 1)
        throw new CatalogError("not_found", `Codex 会话历史文件缺失或不唯一: ${base.thread_id}`);
      segment = { path: matches[0]!, end: base.end_byte_offset };
    }
  }

  override history(path: string): string[] {
    return this.segments(path).slice(1).map((segment) => segment.path);
  }

  override streamEvents(id: string, path: string | undefined, onEvent: (event: RawEvent) => boolean | void): void {
    let stopped = false;
    for (const part of this.segments(this.mainFile(id, path)).reverse()) {
      if (stopped) break;
      this.streamEventsFromFile(part.path, (event) => {
        if (onEvent(event) === false) { stopped = true; return false; }
      }, undefined, part.end);
    }
  }

  async rename(id: string, name: string): Promise<void> {
    await setCodexSessionName(this.codexPath, dirname(this.root), id, name);
  }
}

class PiAdapter extends JsonlAdapter {
  readonly tool = "pi" as const;
  constructor(root: string, private archive = false) { super(root, archive); }

  discover(): string[] {
    return this.files(this.archive ? "**/*.jsonl" : "*/*.jsonl");
  }

  parse(path: string): ParsedMetadata | null {
    const [header, ...lines] = readLines(path), meta = parseRecord(header ?? ""), id = meta && stringValue(meta.id);
    if (!meta || meta.type !== "session" || !id) return null;
    let first = "", name = stringValue(meta.name), lineNumber = 0;
    for (const line of lines) {
      lineNumber++;
      const readFirst = !first && lineNumber <= MAX_HEAD_LINES && line.includes('"message"');
      if (!readFirst && !/"type"\s*:\s*"session_info"/.test(line)) continue;
      const record = parseRecord(line);
      if (record?.type === "session_info") name = stringValue(record.name).trim();
      const message = readFirst && record?.type === "message" && isRecord(record.message) ? record.message : undefined;
      if (message?.role === "user") {
        const text = contentText(message.content);
        if (text && !text.startsWith("<")) first = text;
      }
    }
    return {
      id,
      cwd: stringValue(meta.cwd) || "?",
      first_msg: first,
      birth: isoToEpoch(meta.timestamp),
      upstream_name: name,
    };
  }

  loadNames(): Map<string, string> { return new Map(); }

  protected override projectable(line: string): boolean { return line.includes('"message"'); }

  project(record: Json): Projected[] {
    const message = record.type === "message" && isRecord(record.message) ? record.message : undefined;
    if (!message) return [];
    const role = stringValue(message.role), content = message.content;
    if (role === "toolResult") return toolEvent("tool_output", stringValue(message.toolName), contentText(content));
    return [
      ...partEvents(content, "thinking", "thinking", (part) => stringValue(part.thinking)),
      ...textEvent(role, content),
      ...partEvents(content, "tool_call", "toolCall", (part) => `${stringValue(part.name)}: ${flatten(part.arguments)}`, (part) => stringValue(part.name)),
    ];
  }

  async rename(id: string, name: string, locatedPath?: string): Promise<void> {
    const path = locatedPath ?? this.findFile(id);
    if (!path) throw new CatalogError("not_found", `找不到 pi session 文件: ${id}`);
    const text = readFileSync(path, "utf8"), lines = text.split(/\r?\n/);
    const meta = parseRecord(lines[0] ?? "");
    if (meta?.type !== "session" || meta.id !== id) throw new CatalogError("invalid", `pi session metadata 无效: ${id}`);
    let parentId: string | null = null;
    for (const line of lines.slice(1)) {
      const record = parseRecord(line);
      if (record && typeof record.id === "string") parentId = record.id;
    }
    const entry = { type: "session_info", id: crypto.randomUUID(), parentId, timestamp: new Date().toISOString(), name: name.replace(/[\r\n]+/g, " ").trim() };
    appendFileSync(path, (text.endsWith("\n") ? "" : "\n") + JSON.stringify(entry) + "\n");
  }
}

class ChatGptAdapter extends JsonlAdapter {
  readonly tool = "chatgpt" as const;
  readonly client = "work" as const;
  readonly minSize = 1;
  constructor(root: string, archive = false) { super(root, archive); }

  discover(): string[] {
    return this.files("*.jsonl.zst");
  }

  parse(path: string): ParsedMetadata | null {
    return withHeadLines(path, 32, (lines) => {
      const meta = parseRecord(lines.next() ?? "");
      const id = meta && stringValue(meta.id);
      if (!meta || meta.type !== "meta" || meta.origin !== "tpp" || !id) return null;
      let first = "";
      for (const line of lines) {
        if (!line.includes('"user"')) continue;
        const record = parseRecord(line);
        if (record?.type === "user") {
          const text = stringValue(record.text).trim();
          if (text) { first = text; break; }
        }
      }
      const createdAt = typeof meta.created_at === "number" && Number.isFinite(meta.created_at) ? meta.created_at : undefined;
      const model = stringValue(meta.model);
      return {
        id,
        cwd: stringValue(meta.cwd) || "?",
        first_msg: first || stringValue(meta.title).trim(),
        birth: createdAt,
        upstream_name: stringValue(meta.title).trim(),
        ...(model ? { model } : {}),
      };
    });
  }

  loadNames(): Map<string, string> { return new Map(); }

  protected override projectable(line: string): boolean {
    return !line.includes('"type":"meta"');
  }

  project(record: Json): Projected[] {
    const kind = stringValue(record.type);
    const text = stringValue(record.text).trim();
    if (!text) return [];
    if (kind === "user" || kind === "assistant" || kind === "thinking") {
      return [{ kind, text }];
    }
    if (kind === "tool_call" || kind === "tool_output") {
      const tool = stringValue(record.tool);
      return [{ kind, text, ...(tool ? { tool } : {}) }];
    }
    return [];
  }

  async rename(): Promise<void> {
    throw new CatalogError("invalid", "ChatGPT Work 会话暂不支持本地重命名");
  }
}

function unescapePbtxtString(raw: string): string {
  const bytes: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    if (ch !== "\\") {
      const cp = raw.codePointAt(i)!;
      for (const byte of Buffer.from(String.fromCodePoint(cp), "utf8")) bytes.push(byte);
      if (cp > 0xffff) i++;
      continue;
    }
    const next = raw[++i];
    if (next === undefined) break;
    if (next === "n") bytes.push(10);
    else if (next === "r") bytes.push(13);
    else if (next === "t") bytes.push(9);
    else if (next === "a") bytes.push(7);
    else if (next === "b") bytes.push(8);
    else if (next === "f") bytes.push(12);
    else if (next === "v") bytes.push(11);
    else if (next === "\\" || next === '"' || next === "'") bytes.push(next.charCodeAt(0));
    else if (/[0-7]/.test(next)) {
      const match = /^[0-7]{1,3}/.exec(raw.slice(i))!;
      bytes.push(parseInt(match[0], 8) & 0xff);
      i += match[0].length - 1;
    } else if (next === "x") {
      const match = /^[0-9a-fA-F]{1,2}/.exec(raw.slice(i + 1));
      if (match) { bytes.push(parseInt(match[0], 16) & 0xff); i += match[0].length; }
    } else if (next === "u" || next === "U") {
      const len = next === "u" ? 4 : 8;
      const hex = raw.slice(i + 1, i + 1 + len);
      if (hex.length === len && /^[0-9a-fA-F]+$/.test(hex)) {
        for (const byte of Buffer.from(String.fromCodePoint(parseInt(hex, 16)), "utf8")) bytes.push(byte);
        i += len;
      }
    } else {
      for (const byte of Buffer.from(next, "utf8")) bytes.push(byte);
    }
  }
  return Buffer.from(bytes).toString("utf8");
}

function escapePbtxtString(value: string): string {
  return value.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\n/g, "\\n").replace(/\r/g, "\\r").replace(/\t/g, "\\t");
}

function agyConversationId(path: string): string {
  const logs = dirname(path), sys = dirname(logs), parent = dirname(sys);
  if (basename(logs) === "logs" && basename(sys) === ".system_generated" && basename(parent) && parent !== sys) return basename(parent);
  return basename(dirname(path));
}

function agyWorkspaceCwd(rawUris: unknown): string {
  let uris: unknown = rawUris;
  if (typeof rawUris === "string") {
    try { uris = JSON.parse(rawUris); } catch { return ""; }
  }
  if (!Array.isArray(uris)) return "";
  for (const item of uris) {
    if (typeof item !== "string" || !item) continue;
    if (item.startsWith("file://")) {
      try { return fileURLToPath(item); } catch { continue; }
    }
    if (isAbsolute(item)) return item;
  }
  return "";
}

function unwrapAgyUserInput(raw: string): string {
  const match = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/.exec(raw);
  if (match) return match[1]!.trim();
  if (raw.startsWith("<USER_REQUEST>")) return raw.slice("<USER_REQUEST>".length).replace(/<\/USER_REQUEST>[\s\S]*$/, "").trim();
  return raw.trim();
}

function preferFullAgyLogs(paths: string[]): string[] {
  const fullDirs = new Set(paths.filter((path) => basename(path) === "transcript_full.jsonl").map((path) => dirname(path)));
  return paths.filter((path) => {
    const name = basename(path);
    return name === "transcript_full.jsonl" || name === "transcript.jsonl" && !fullDirs.has(dirname(path));
  });
}

class AgyAdapter extends JsonlAdapter {
  readonly tool = "agy" as const;
  readonly minSize = 1;

  static workerParser(root: string, archive: boolean, meta: [string, AgySummaryMeta][]): AgyAdapter {
    const adapter = new AgyAdapter(root, null, null, archive);
    adapter.meta = new Map(meta);
    return adapter;
  }

  private dbFile: string;
  private annotationsDir: string;
  private historyFile: string;
  private meta = new Map<string, AgySummaryMeta>();
  private names = new Map<string, string>();
  private namesSignature = "";
  private namesLoaded = false;

  constructor(
    root: string,
    private lsAddress: string | null = null,
    private csrfToken: string | null = null,
    private archive = false,
    private snapshotDirectory = "",
    readonly client?: SessionClient,
  ) {
    super(root, archive);
    this.dbFile = join(root, "conversation_summaries.db");
    this.annotationsDir = join(root, "annotations");
    this.historyFile = join(root, "history.jsonl");
  }

  override indexJob(items: IndexFileItem[], toolOutTokenCap: number): IndexBatchJob {
    return { ...super.indexJob(items, toolOutTokenCap), agyMeta: [...this.meta] };
  }

  override upstreamSignature(): string {
    return this.metadataState().signature;
  }

  private metadataState() {
    const dbSig = [this.dbFile, `${this.dbFile}-wal`, this.historyFile].map(statSignature);
    let annFiles: string[] = [];
    if (!this.archive || this.allowed(this.annotationsDir)) {
      try {
        annFiles = readdirSync(this.annotationsDir).filter((name) => name.endsWith(".pbtxt")).sort();
      } catch {}
    }
    const annSig = annFiles.map((name) => {
      const path = join(this.annotationsDir, name);
      return this.archive && !this.allowed(path) ? "" : `${name}:${statSignature(path)}`;
    });
    return { annFiles, signature: [...dbSig, ...annSig].join("|") };
  }

  upstreamUpdate(path: string, prev: StoredSession): Partial<Metadata> | null {
    const entry = this.meta.get(agyConversationId(path));
    if (entry?.parentId) return null;
    return {
      cwd: entry?.cwd || prev.cwd,
      upstream_name: entry?.title || prev.name,
    };
  }

  private liveBrainLogs(unreadable?: Unreadable[]): string[] {
    const brain = join(this.root, "brain");
    if (!existsSync(brain)) return [];
    let entries: Dirent[];
    try { entries = readdirSync(brain, { withFileTypes: true }); }
    catch (error) {
      unreadable?.push({ path: brain, reason: error instanceof Error ? error.message : String(error) });
      return [];
    }
    const output: string[] = [];
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const logs = join(brain, entry.name, ".system_generated", "logs");
      const full = join(logs, "transcript_full.jsonl");
      if (existsSync(full)) { output.push(full); continue; }
      const compact = join(logs, "transcript.jsonl");
      if (existsSync(compact)) output.push(compact);
    }
    return output;
  }

  discover(): string[] {
    if (!this.archive) {
      const found = this.liveBrainLogs();
      this.discoveredCount = found.length;
      return found;
    }
    const candidates = this.files("**/transcript*.jsonl");
    return preferFullAgyLogs(candidates);
  }

  parse(path: string): ParsedMetadata | null {
    const id = agyConversationId(path);
    const entry = this.meta.get(id);
    if (entry?.parentId) return null;
    return withHeadLines(path, MAX_HEAD_LINES, (lines) => {
      let first = "", recognized = false, birth: number | undefined;
      for (const line of lines) {
        const record = parseRecord(line);
        if (!record) continue;
        if (typeof record.type === "string" && (typeof record.step_index === "number" || typeof record.source === "string")) recognized = true;
        birth ??= isoToEpoch(record.created_at);
        if (!first && record.type === "USER_INPUT" && record.source !== "SYSTEM" && record.source !== "SYSTEM_SDK") {
          const text = unwrapAgyUserInput(stringValue(record.content));
          if (text && !isInjected("user", text)) first = text;
        }
        if (recognized && birth !== undefined && first) break;
      }
      if (!recognized) return null;
      return {
        id,
        cwd: entry?.cwd || "?",
        first_msg: first,
        birth,
        upstream_name: this.archive ? entry?.title ?? "" : "",
      };
    });
  }

  override metadataSignature(path: string): string {
    const entry = this.meta.get(agyConversationId(path));
    return entry ? JSON.stringify(entry) : "";
  }

  loadNames(): Map<string, string> {
    if (this.archive && [this.dbFile, `${this.dbFile}-wal`, `${this.dbFile}-shm`, this.annotationsDir, this.historyFile]
      .some((path) => existsSync(path) && !this.allowed(path))) {
      this.meta.clear();
      this.names.clear();
      this.namesSignature = "unavailable";
      return new Map();
    }
    const { annFiles, signature } = this.metadataState();
    if (this.namesLoaded && signature === this.namesSignature) return this.names;

    const meta = new Map<string, AgySummaryMeta>();
    const ensure = (id: string): AgySummaryMeta => {
      let existing = meta.get(id);
      if (!existing) meta.set(id, existing = { cwd: "", title: "", parentId: "", agentName: "" });
      return existing;
    };

    if (existsSync(this.dbFile)) {
      let database: Database | undefined;
      let snapshot: string | undefined;
      try {
        const baseDir = this.snapshotDirectory || tmpdir();
        mkdirSync(baseDir, { recursive: true });
        snapshot = mkdtempSync(join(baseDir, ".agy-metadata-"));
        const dbCopy = join(snapshot, "summaries.db");
        copyFileSync(this.dbFile, dbCopy);
        if (existsSync(`${this.dbFile}-wal`)) copyFileSync(`${this.dbFile}-wal`, `${dbCopy}-wal`);
        database = openTempWalSnapshot(dbCopy, baseDir);
        const tables = new Set((database.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Json[]).map((row) => stringValue(row.name)));
        if (tables.has("conversation_summaries")) {
          const columns = new Set((database.query("SELECT name FROM pragma_table_info('conversation_summaries')").all() as Json[]).map((row) => stringValue(row.name)));
          const optional = (name: string) => columns.has(name) ? name : `NULL AS ${name}`;
          const rows = database.query(`SELECT conversation_id, ${optional("title")}, ${optional("workspace_uris")}, ${optional("parent_conversation_id")}, ${optional("agent_name")} FROM conversation_summaries`).all() as Json[];
          for (const row of rows) {
            const id = stringValue(row.conversation_id);
            if (!id) continue;
            const entry = ensure(id);
            const title = stringValue(row.title);
            const cwd = agyWorkspaceCwd(row.workspace_uris);
            const parentId = stringValue(row.parent_conversation_id);
            const agentName = stringValue(row.agent_name);
            if (title) entry.title = title;
            if (cwd) entry.cwd = cwd;
            if (parentId && parentId !== id) entry.parentId = parentId;
            if (agentName) entry.agentName = agentName;
          }
        }
        if (tables.has("conversation_parents")) {
          const rows = database.query("SELECT conversation_id, parent_id FROM conversation_parents").all() as Json[];
          for (const row of rows) {
            const id = stringValue(row.conversation_id), parentId = stringValue(row.parent_id);
            if (id && parentId && parentId !== id) ensure(id).parentId ||= parentId;
          }
        }
      } catch {
        if (this.archive) {
          this.meta.clear();
          this.names.clear();
          this.namesSignature = signature;
          return this.names;
        }
        if (this.namesLoaded) return this.names;
      } finally {
        try { database?.close(); } finally { if (snapshot) rmSync(snapshot, { recursive: true, force: true }); }
      }
    }

    for (const file of annFiles) {
      const path = join(this.annotationsDir, file);
      if (this.archive && !this.allowed(path)) continue;
      try {
        const text = readFileSync(path, "utf8");
        const match = /\btitle\s*:\s*"((?:[^"\\]|\\.)*)"/.exec(text);
        if (!match) continue;
        const id = basename(file, ".pbtxt"), title = unescapePbtxtString(match[1]!);
        if (title) ensure(id).title = title;
      } catch {}
    }

    // CLI 会话的 workspace_uris 可能为空，history.jsonl 每条输入都记了 workspace
    if (existsSync(this.historyFile)) {
      try {
        for (const line of readFileSync(this.historyFile, "utf8").split("\n")) {
          const record = parseRecord(line);
          const id = stringValue(record?.conversationId), cwd = stringValue(record?.workspace);
          if (id && cwd && isAbsolute(cwd) && !meta.get(id)?.cwd) ensure(id).cwd = cwd;
        }
      } catch {}
    }

    const names = new Map<string, string>();
    for (const [id, entry] of meta) if (entry.title) names.set(id, entry.title);
    this.meta = meta;
    this.names = names;
    this.namesSignature = signature;
    this.namesLoaded = true;
    return this.names;
  }

  protected override projectable(line: string): boolean {
    return line.includes('"type":');
  }

  project(record: Json): Projected[] {
    const type = stringValue(record.type);
    if (type === "USER_INPUT") {
      const raw = stringValue(record.content);
      if (record.source === "SYSTEM" || record.source === "SYSTEM_SDK") {
        const trimmed = raw.trim();
        return trimmed ? [{ kind: "user", text: trimmed, injected: true }] : [];
      }
      const text = unwrapAgyUserInput(raw);
      return text ? [{ kind: "user", text, ...(isInjected("user", text) ? { injected: true as const } : {}) }] : [];
    }
    if (type === "SYSTEM_MESSAGE" || type === "CHECKPOINT") {
      const text = stringValue(record.content).trim();
      return text ? [{ kind: "user", text, injected: true }] : [];
    }
    if (type === "PLANNER_RESPONSE") {
      const events: Projected[] = [];
      const thinking = stringValue(record.thinking).trim();
      if (thinking) events.push({ kind: "thinking", text: thinking });
      const content = stringValue(record.content).trim();
      if (content) events.push({ kind: "assistant", text: content });
      if (Array.isArray(record.tool_calls)) {
        for (const call of record.tool_calls) {
          if (!isRecord(call)) continue;
          const name = stringValue(call.name);
          const args = typeof call.args === "string" ? call.args : flatten(call.args);
          const text = name && args ? `${name}: ${args}` : name || args;
          if (text.trim()) events.push(...toolEvent("tool_call", name, text));
        }
      }
      return events;
    }
    if (type === "GENERIC" || type === "ERROR_MESSAGE") {
      const content = stringValue(record.content).trim(), err = stringValue(record.error).trim();
      const text = content && err && !content.includes(err) ? `${content}\n${err}` : content || err;
      return toolEvent("tool_output", type === "ERROR_MESSAGE" ? "error" : "", text);
    }
    return [];
  }

  override async children(knownFiles?: Map<string, StoredFileRow>): Promise<Children> {
    const unreadable: Unreadable[] = [];
    const paths = this.archive
      ? preferFullAgyLogs(walk(this.root, (parts) => parts.at(-1) === "transcript_full.jsonl" || parts.at(-1) === "transcript.jsonl", unreadable)).filter((path) => this.allowed(path))
      : this.liveBrainLogs(unreadable).filter((path) => this.allowed(path));
    const files: ChildFile[] = [];
    for (const path of paths) {
      const thread = agyConversationId(path);
      if (this.namesLoaded) {
        const parentOriginalId = this.meta.get(thread)?.parentId;
        if (parentOriginalId) files.push({ kind: "agent", path, thread, parentOriginalId });
      } else if (knownFiles) {
        const known = knownFiles.get(resolve(path));
        if (known && (known.role === "child" || known.role === "orphan")) {
          files.push({
            kind: "agent",
            path,
            thread: known.thread,
            ...(known.owner_id ? { parentOriginalId: known.owner_id } : {}),
          });
        }
      }
    }
    return { files, unreadable };
  }

  override label(file: ChildFile): string {
    const entry = this.meta.get(file.thread);
    return entry?.agentName || entry?.title || file.thread;
  }

  async rename(id: string, name: string, locatedPath?: string): Promise<void> {
    const path = locatedPath ?? this.findFile(id);
    if (!path) throw new CatalogError("not_found", `找不到 agy session 文件: ${id}`);
    if (this.lsAddress && this.csrfToken) {
      try {
        const response = await fetch(`http://${this.lsAddress}/product.v1.ConversationService/UpdateConversation`, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Connect-Protocol-Version": "1",
            "x-antigravity-csrf-token": this.csrfToken,
          },
          body: JSON.stringify({ conversationId: id, annotations: { title: name } }),
          signal: AbortSignal.timeout(3000),
        });
        if (response.ok) {
          this.namesLoaded = false;
          this.namesSignature = "";
          return;
        }
      } catch {}
    }
    const pbtxtPath = join(this.annotationsDir, `${id}.pbtxt`);
    const field = `title:"${escapePbtxtString(name)}"`;
    const existing = existsSync(pbtxtPath) ? readFileSync(pbtxtPath, "utf8") : "";
    const updated = /\btitle\s*:\s*"(?:[^"\\]|\\.)*"/.test(existing)
      ? existing.replace(/\btitle\s*:\s*"(?:[^"\\]|\\.)*"/, field)
      : existing.trim() ? `${field}  ${existing.trimStart()}` : `${field}\n`;
    atomicWrite(pbtxtPath, updated);
    if (existsSync(this.dbFile)) {
      let database: Database | undefined;
      try {
        database = openAgyRenameDb(this.dbFile, this.archive);
        database.run("PRAGMA busy_timeout = 3000");
        const exists = database.query("SELECT 1 FROM sqlite_master WHERE type='table' AND name='conversation_summaries'").get();
        if (exists) database.query("UPDATE conversation_summaries SET title = ? WHERE conversation_id = ?").run(name, id);
      } catch (cause) {
        throw new CatalogError("invalid", `agy Session 名称更新失败: ${cause instanceof Error ? cause.message : String(cause)}`);
      } finally {
        database?.close();
      }
    }
    this.namesLoaded = false;
    this.namesSignature = "";
  }
}

function atomicWrite(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${crypto.randomUUID()}.tmp`;
  writeFileSync(temporary, text);
  if (existsSync(path)) chmodSync(temporary, statSync(path).mode & 0o7777);
  renameSync(temporary, path);
}

function isStarred(mark: Mark | undefined): boolean {
  return Boolean(mark && (mark.starred ?? true));
}

function meaningful(mark: Mark): boolean {
  return Boolean(mark.starred || mark.note || mark.name || mark.archived || mark.pinned || mark.status);
}

function added(now: Date): string {
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())} ${pad(now.getHours())}:${pad(now.getMinutes())}`;
}

function statSignature(path: string): string {
  try {
    const st = statSync(path);
    return `${st.ctimeMs}:${st.mtimeMs}:${st.size}`;
  } catch {
    return "";
  }
}

export class SessionCatalog {
  private bindings: Binding[];
  private liveBindings: Binding[];
  private archiveBindings = new Map<string, Binding>();
  private sourcesFile: string;
  private explicitSourcesFile: boolean;
  private home: string;
  private platform: NodeJS.Platform;
  private codexPath: string | null;
  private diagnostics: SourceDiagnostic[] = [];
  private childDiagnostics: SourceDiagnostic[] = [];
  private marksFile: string;
  private settingsFile: string;
  private dataDirectory: string;
  private searchIndex: SearchIndex;
  private index: { expires: number; rows: Session[] } | undefined;
  private archiveRows: Session[] | undefined;
  /** Serializes syncs so concurrent requests share one SQLite write pass. */
  private scan: Promise<unknown> = Promise.resolve();
  private syncCooldownMs: number;
  private lastSyncAt = 0;
  private lastSyncScope: "live" | "all" | "" = "";
  private inFlightSync: { scope: "live" | "all"; forceArchive: boolean; promise: Promise<void> } | null = null;
  private eventLru = new Map<string, { bytes: number; events: RawEvent[] }>();
  private eventLruBytes = 0;
  private locations = new Map<string, Located>();
  private now: () => Date;

  constructor(options: CatalogOptions = {}) {
    const home = options.home ?? homeDirectory();
    const environment = options.environment ?? process.env;
    this.syncCooldownMs = Math.max(0, options.syncCooldownMs ?? 0);
    const claude = join(home, ".claude", "projects");
    const codex = join(home, ".codex");
    const pi = join(home, ".pi", "agent", "sessions");
    const agyCli = join(home, ".gemini", "antigravity-cli");
    const agyApp = join(home, ".gemini", "antigravity");
    const dataDirectory = options.dataDirectory ?? userDataDirectory(home, options.environment, options.platform);
    const useHostEnv = options.home === undefined || options.environment !== undefined;
    const agyLsAddress = options.agyLsAddress !== undefined ? options.agyLsAddress : (useHostEnv ? environment.ANTIGRAVITY_LS_ADDRESS ?? null : null);
    const agyCsrfToken = options.agyCsrfToken !== undefined ? options.agyCsrfToken : (useHostEnv ? environment.ANTIGRAVITY_CSRF_TOKEN ?? null : null);
    this.home = home;
    this.platform = options.platform ?? process.platform;
    this.codexPath = options.codexPath === undefined ? Bun.which("codex") : options.codexPath;
    this.dataDirectory = dataDirectory;
    this.liveBindings = [
      { adapter: new ClaudeAdapter(claude), rootId: "claude" },
      { adapter: new CodexAdapter(join(codex, "sessions"), join(codex, "session_index.jsonl"), join(codex, "state_5.sqlite"),
        this.codexPath, false, dataDirectory, join(codex, "archived_sessions")), rootId: "codex" },
      { adapter: new PiAdapter(pi), rootId: "pi" },
      { adapter: new AgyAdapter(agyCli, agyLsAddress, agyCsrfToken, false, dataDirectory, "cli"), rootId: "agy-cli" },
      { adapter: new AgyAdapter(agyApp, agyLsAddress, agyCsrfToken, false, dataDirectory, "app"), rootId: "agy-app" },
      { adapter: new ChatGptAdapter(chatgptMirrorDirectory(dataDirectory)), rootId: "chatgpt" },
    ];
    this.bindings = this.liveBindings;
    this.sourcesFile = options.sourcesFile ?? environment.AGENT_SESSIONS_SOURCES_FILE ?? join(userDataDirectory(home, options.environment, options.platform), "sources.json");
    this.explicitSourcesFile = options.sourcesFile !== undefined || environment.AGENT_SESSIONS_SOURCES_FILE !== undefined;
    this.marksFile = join(dataDirectory, "stars.json");
    this.settingsFile = join(dataDirectory, "settings.json");
    this.now = options.now ?? (() => new Date());
    this.searchIndex = new SearchIndex({
      dataDirectory,
      codeVersion: indexCodeVersion(),
      ...(options.softLimitBytes !== undefined ? { softLimitBytes: options.softLimitBytes } : {}),
      ...(options.hardLimitBytes !== undefined ? { hardLimitBytes: options.hardLimitBytes } : {}),
    });
  }

  close(): void {
    this.eventLru.clear();
    this.eventLruBytes = 0;
    this.index = undefined;
    this.archiveRows = undefined;
    this.locations.clear();
    this.searchIndex.close();
  }

  /** Drops transient caches between resident daemon RPCs to keep RSS minimal. */
  releaseMemory(): void {
    this.eventLru.clear();
    this.eventLruBytes = 0;
    this.index = undefined;
    this.archiveRows = undefined;
    this.locations.clear();
    this.searchIndex.releaseMemory();
  }

  private putEventLru(key: string, events: RawEvent[], bytes: number): void {
    if (this.syncCooldownMs <= 0) return;
    const MAX_ENTRY = 1 * 1024 * 1024;
    const MAX_TOTAL = 2 * 1024 * 1024;
    if (bytes > MAX_ENTRY) return;
    const prev = this.eventLru.get(key);
    if (prev) {
      this.eventLruBytes -= prev.bytes;
      this.eventLru.delete(key);
    }
    while (this.eventLruBytes + bytes > MAX_TOTAL && this.eventLru.size > 0) {
      const oldestKey = this.eventLru.keys().next().value!;
      const oldest = this.eventLru.get(oldestKey)!;
      this.eventLruBytes -= oldest.bytes;
      this.eventLru.delete(oldestKey);
    }
    this.eventLru.set(key, { bytes, events });
    this.eventLruBytes += bytes;
  }

  private getEventLru(key: string): RawEvent[] | undefined {
    const hit = this.eventLru.get(key);
    if (!hit) return undefined;
    this.eventLru.delete(key);
    this.eventLru.set(key, hit);
    return hit.events;
  }

  private streamCachedEvents(
    path: string,
    allowDiskCache: boolean,
    rawStream: (onEvent: (event: RawEvent) => boolean | void) => void,
    onEvent: (event: RawEvent) => boolean | void,
  ): void {
    const sig = statSignature(path);
    if (!sig) {
      rawStream(onEvent);
      return;
    }
    const key = `${path}|${sig}`;
    const memHit = this.getEventLru(key);
    if (memHit) {
      for (const ev of memHit) {
        if (onEvent(ev) === false) break;
      }
      return;
    }
    if (allowDiskCache) {
      const zst = this.searchIndex.getCachedFileEvents(path, sig);
      if (zst) {
        try {
          const raw = Bun.zstdDecompressSync(zst);
          const text = Buffer.from(raw.buffer, raw.byteOffset, raw.byteLength).toString("utf8");
          const tuples = JSON.parse(text) as [EventKind, 0 | 1, string, string, string][];
          const events: RawEvent[] = tuples.map(([kind, inj, tool, timestamp, body]) => ({
            kind,
            text: body,
            timestamp,
            ...(tool ? { tool } : {}),
            ...(inj ? { injected: true } : {}),
          }));
          this.putEventLru(key, events, text.length);
          for (const ev of events) {
            if (onEvent(ev) === false) break;
          }
          return;
        } catch {}
      }
    }

    const shouldCollect = allowDiskCache || this.syncCooldownMs > 0;
    if (!shouldCollect) {
      rawStream(onEvent);
      return;
    }

    const MAX_COLLECT_BYTES = 16 * 1024 * 1024;
    const collected: RawEvent[] = [];
    let collectedBytes = 0;
    let abortedCollect = false;
    let stoppedEarly = false;

    rawStream((ev) => {
      if (!abortedCollect) {
        collectedBytes += ev.text.length + 32;
        if (collectedBytes <= MAX_COLLECT_BYTES) collected.push(ev);
        else { abortedCollect = true; collected.length = 0; }
      }
      if (onEvent(ev) === false) {
        stoppedEarly = true;
        return false;
      }
    });

    if (!abortedCollect && !stoppedEarly) {
      this.putEventLru(key, collected, collectedBytes);
      if (allowDiskCache) {
        try {
          const tuples = collected.map((ev) => [ev.kind, ev.injected ? 1 : 0, ev.tool ?? "", ev.timestamp, ev.text]);
          const zst = Bun.zstdCompressSync(Buffer.from(JSON.stringify(tuples)));
          if (zst.length <= 2 * 1024 * 1024) {
            this.searchIndex.putCachedFileEvents(path, sig, zst);
          }
        } catch {}
      }
    }
  }

  getSettings(): DashboardSettings {
    let text: string;
    try { text = readFileSync(this.settingsFile, "utf8"); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { claudeResumeCutoff: "" };
      throw error;
    }
    return parseDashboardSettings(JSON.parse(text));
  }

  setSettings(settings: DashboardSettings): DashboardSettings {
    atomicWrite(this.settingsFile, JSON.stringify(settings));
    return settings;
  }

  async indexStatus(): Promise<IndexStatus> {
    await this.serializedSync("all", false);
    return this.searchIndex.status();
  }

  async rebuildIndex(): Promise<IndexStatus> {
    const task = this.scan.then(() => withRealpathMemo(() => this.coldRebuild()));
    this.scan = task.catch(() => {});
    await task;
    this.index = this.archiveRows = undefined;
    return this.searchIndex.status();
  }

  async optimizeIndex(): Promise<{ beforeBytes: number; afterBytes: number }> {
    await this.serializedSync("all", false);
    return this.searchIndex.optimize();
  }

  /** scope "live" rescans only live roots and reuses archive rows from SQLite; scope "archive" rescans archives when fresh. */
  async list(options: { fresh?: boolean; tool?: Tool; scope?: "live" | "archive" } = {}): Promise<Session[]> {
    const { fresh, tool, scope } = options;
    if (scope === "archive" && !fresh && this.archiveRows) return structuredClone(this.archiveRows);
    if (!fresh && !tool && !scope && this.index && this.index.expires > Date.now()) return structuredClone(this.index.rows);

    await this.serializedSync(scope === "live" ? "live" : "all", Boolean(fresh) && scope !== "live");
    const marks = this.loadMarks();
    const storedAll = this.searchIndex.listSessions();
    const rows = storedAll.map((s) => this.hydrateSession(s, marks)).sort(compareSessions);
    this.rebuildLocations(storedAll);
    this.archiveRows = rows.filter((row) => row.source_kind === "archive");
    this.index = { expires: Date.now() + INDEX_TTL_MS, rows };
    const scoped = scope ? rows.filter((row) => (row.source_kind === "archive") === (scope === "archive")) : rows;
    return structuredClone(tool ? scoped.filter((row) => row.tool === tool) : scoped);
  }

  sourceDiagnostics(): SourceDiagnostic[] {
    return [...this.diagnostics, ...this.childDiagnostics].map((item) => ({ ...item }));
  }

  async detail(id: string): Promise<Transcript> {
    const session = await this.exact(id);
    const location = this.location(id);
    return { ...session, messages: transcriptOf(location.adapter.events(location.originalId, location.path)) };
  }

  /**
   * Sessions whose meta fields, main thread and child threads together contain every term (case-insensitive literal).
   * Backed by SQLite FTS5 + BM25F + recency with Top-K literal verification for 100% precision.
   */
  async find(query: SessionQuery, limit = 20): Promise<{ total: number; results: SearchResult[]; coverage: SearchCoverage }> {
    const terms = parseTerms(query.terms);
    const emptyCoverage: SearchCoverage = {
      indexed_files: 0,
      matched_files: 0,
      unreadable_files: 0,
      orphan_files: 0,
      evicted_tool_out_files: 0,
      unreadable: [],
      orphans: [],
    };
    if (!terms.length) return { total: 0, results: [], coverage: emptyCoverage };

    await this.serializedSync("all", false);
    const marks = this.loadMarks();
    this.syncMarksToMetaFts(marks);

    const candidates = this.searchIndex.searchCandidates(terms.map((t) => t.text), {
      ...(query.since !== undefined ? { since: query.since } : {}),
      ...(query.until !== undefined ? { until: query.until } : {}),
      ...(query.tools !== undefined ? { tools: query.tools } : {}),
      ...(query.cwd !== undefined ? { cwd: query.cwd } : {}),
      ...(query.exclude !== undefined ? { exclude: query.exclude } : {}),
      ...(query.sort !== undefined ? { sort: query.sort } : {}),
      nowSec: this.now().getTime() / 1000,
    });

    const coverage: SearchCoverage = {
      indexed_files: candidates.indexedFilesCount,
      matched_files: candidates.matchedFilesCount,
      unreadable_files: candidates.unreadablePaths.length,
      orphan_files: 0,
      evicted_tool_out_files: candidates.evictedToolOutCount,
      unreadable: [...candidates.unreadablePaths],
      orphans: [],
    };

    if (candidates.needsLiteralScan && candidates.literalScope) {
      return this.literalFallbackSearch(terms, query, limit, marks, candidates.literalScope, coverage);
    }

    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    const slice = offset > 0 ? candidates.owners.slice(offset) : candidates.owners;
    const verified: SearchResult[] = [];
    const unreadableSet = new Set(coverage.unreadable);
    const highFreq = candidates.owners.length > limit;
    let checked = 0;

    for (const candidate of slice) {
      if (verified.length >= limit) break;
      checked++;
      const row = this.hydrateSession(candidate.session, marks);
      const location = this.ensureLocation(candidate.session);
      if (!location) continue;
      const meta = metaHits(row, terms);
      const mainMatched = candidate.matchedFiles.some((f) => f.role !== "child" || f.path === row.source_path);
      const childFiles = candidate.matchedFiles
        .filter((f) => f.role === "child" && f.owner_id === row.id)
        .sort((a, b) => b.mtime - a.mtime);

      const seen = new Set<number>(meta.seen);
      let mainTally: Tally | undefined;
      if (mainMatched) {
        try {
          mainTally = streamTally((onEvent) => {
            if (candidate.session.history_base) location.adapter.streamEvents(location.originalId, location.path, onEvent);
            else this.streamCachedEvents(location.path, true, (cb) => location.adapter.streamEvents(location.originalId, location.path, cb), onEvent);
          }, terms, "main");
          for (const idx of mainTally.seen) seen.add(idx);
        } catch (error) {
          if (error instanceof CatalogError) {
            if (!unreadableSet.has(row.source_path)) { unreadableSet.add(row.source_path); coverage.unreadable.push(row.source_path); }
          } else throw error;
        }
      }

      const childTallies: { thread: string; label: string; tally: Tally }[] = [];
      let childReads = 0;
      for (const cf of childFiles) {
        if (highFreq && seen.size === terms.length && childReads >= 3) break;
        const adapter = this.adapterForFile(cf);
        if (!adapter) continue;
        childReads++;
        const childSpec: ChildFile = cf.path.endsWith(".txt")
          ? { kind: "tool_result_file", path: cf.path, thread: cf.thread, parentOriginalId: "" }
          : { kind: "agent", path: cf.path, thread: cf.thread };
        try {
          const t = streamTally((onEvent) => this.streamCachedEvents(cf.path, true, (cb) => adapter.streamChildEvents(childSpec, cb), onEvent), terms, cf.thread);
          if (t.hits > 0 || t.seen.size > 0) {
            for (const idx of t.seen) seen.add(idx);
            childTallies.push({ thread: cf.thread, label: cf.label || adapter.label(childSpec), tally: t });
          }
        } catch (error) {
          if (error instanceof CatalogError) {
            if (!unreadableSet.has(cf.path)) { unreadableSet.add(cf.path); coverage.unreadable.push(cf.path); }
          } else throw error;
        }
      }

      if (seen.size < terms.length) continue;

      const match = summarize(meta, mainTally, childTallies);
      verified.push({ ...row, snippet: match.best[0]?.snippet ?? "", match });
    }

    // Verify matched orphan files (skip on paginated offset > 0; cap to 5 on high-frequency searches)
    const orphanLimit = offset > 0 ? 0 : Math.min(candidates.orphans.length, highFreq ? 5 : 20);
    for (let i = 0; i < orphanLimit; i++) {
      const of = candidates.orphans[i]!.file;
      const adapter = this.adapterForFile(of);
      if (!adapter) continue;
      const childSpec: ChildFile = of.path.endsWith(".txt")
        ? { kind: "tool_result_file", path: of.path, thread: of.thread, parentOriginalId: "" }
        : { kind: "agent", path: of.path, thread: of.thread };
      try {
        const t = streamTally((onEvent) => adapter.streamChildEvents(childSpec, onEvent), terms, of.thread);
        if (t.seen.size === terms.length) {
          coverage.orphan_files++;
          coverage.orphans.push({ path: of.path, label: of.label || adapter.label(childSpec), hits: t.hits });
        }
      } catch (error) {
        if (error instanceof CatalogError) {
          if (!unreadableSet.has(of.path)) { unreadableSet.add(of.path); coverage.unreadable.push(of.path); }
        } else throw error;
      }
    }
    coverage.unreadable_files = coverage.unreadable.length;
    coverage.orphans.sort((a, b) => b.hits - a.hits);

    const remainingUnchecked = slice.length - checked;
    const total = Math.min(offset, candidates.owners.length) + verified.length + remainingUnchecked;
    return { total, results: verified.slice(0, limit), coverage };
  }

  /** In-process literal scan over DB-filtered files (only for 1-char CJK, pure punctuation, or >64-char tokens). */
  private literalFallbackSearch(
    terms: Term[],
    query: SessionQuery,
    limit: number,
    marks: Marks,
    scope: NonNullable<ReturnType<SearchIndex["searchCandidates"]>["literalScope"]>,
    coverage: SearchCoverage,
  ): { total: number; results: SearchResult[]; coverage: SearchCoverage } {
    const results: SearchResult[] = [];
    const unreadableSet = new Set(coverage.unreadable);
    let matchedFiles = 0;

    for (const stored of scope.sessions) {
      const row = this.hydrateSession(stored, marks);
      const location = this.ensureLocation(stored);
      if (!location) continue;
      const meta = metaHits(row, terms);
      let mainTally: Tally | undefined;
      try {
        const t = streamTally((onEvent) => location.adapter.streamEvents(location.originalId, location.path, onEvent), terms, "main");
        if (t.hits > 0) { mainTally = t; matchedFiles++; }
      } catch (error) {
        if (error instanceof CatalogError) {
          if (!unreadableSet.has(row.source_path)) { unreadableSet.add(row.source_path); coverage.unreadable.push(row.source_path); }
        } else throw error;
      }
      const childTallies: { thread: string; label: string; tally: Tally }[] = [];
      for (const cf of scope.filesByOwner.get(stored.id) ?? []) {
        if (cf.role !== "child") continue;
        const adapter = this.adapterForFile(cf);
        if (!adapter) continue;
        const childSpec: ChildFile = cf.path.endsWith(".txt")
          ? { kind: "tool_result_file", path: cf.path, thread: cf.thread, parentOriginalId: "" }
          : { kind: "agent", path: cf.path, thread: cf.thread };
        try {
          const t = streamTally((onEvent) => adapter.streamChildEvents(childSpec, onEvent), terms, cf.thread);
          if (t.hits > 0) {
            matchedFiles++;
            childTallies.push({ thread: cf.thread, label: cf.label || adapter.label(childSpec), tally: t });
          }
        } catch (error) {
          if (error instanceof CatalogError) {
            if (!unreadableSet.has(cf.path)) { unreadableSet.add(cf.path); coverage.unreadable.push(cf.path); }
          } else throw error;
        }
      }
      const seen = new Set<number>(meta.seen);
      if (mainTally) for (const idx of mainTally.seen) seen.add(idx);
      for (const ct of childTallies) for (const idx of ct.tally.seen) seen.add(idx);
      if (seen.size < terms.length) continue;
      const match = summarize(meta, mainTally, childTallies);
      results.push({ ...row, snippet: match.best[0]?.snippet ?? "", match });
    }

    for (const of of scope.orphanFiles) {
      const adapter = this.adapterForFile(of);
      if (!adapter) continue;
      const childSpec: ChildFile = of.path.endsWith(".txt")
        ? { kind: "tool_result_file", path: of.path, thread: of.thread, parentOriginalId: "" }
        : { kind: "agent", path: of.path, thread: of.thread };
      try {
        const t = streamTally((onEvent) => adapter.streamChildEvents(childSpec, onEvent), terms, of.thread);
        if (t.seen.size === terms.length) {
          matchedFiles++;
          coverage.orphan_files++;
          coverage.orphans.push({ path: of.path, label: of.label || adapter.label(childSpec), hits: t.hits });
        }
      } catch (error) {
        if (error instanceof CatalogError) {
          if (!unreadableSet.has(of.path)) { unreadableSet.add(of.path); coverage.unreadable.push(of.path); }
        } else throw error;
      }
    }

    coverage.matched_files = matchedFiles;
    coverage.unreadable_files = coverage.unreadable.length;
    coverage.orphans.sort((a, b) => b.hits - a.hits);
    results.sort((left, right) => left.match.tier - right.match.tier || compareSessions(left, right));
    const offset = Math.max(0, Math.floor(query.offset ?? 0));
    return { total: results.length, results: results.slice(offset, offset + limit), coverage };
  }

  /** Windows of one Session's event streams (main thread, then child threads), so a reader never needs the whole Transcript. */
  async excerpt(id: string, spec: ExcerptSpec): Promise<Excerpt> {
    const session = await this.exact(id);
    const terms = "around" in spec ? parseTerms(spec.around) : [];
    if ("around" in spec && !terms.length) throw new CatalogError("invalid", "缺少要定位的词");

    const scanThread = (thread: string, label: string, stream: (onEvent: (event: RawEvent) => void) => void): StreamThread => {
      let eventCount = 0;
      const hits: number[] = [];
      const hitTerms = new Map<number, number[]>();
      stream((event) => {
        const ordinal = eventCount++;
        if (terms.length && !event.injected) {
          const matched = matchedTerms(event.text, terms);
          if (matched.length) {
            hits.push(ordinal);
            hitTerms.set(ordinal, matched);
          }
        }
      });
      return { thread, label, eventCount, hits, hitTerms, stream };
    };

    const mainLoc = this.location(session.id);
    const hasHistoryBase = Boolean(this.searchIndex.getSessionById(session.id)?.history_base);
    const threads: StreamThread[] = [
      scanThread("main", "main", (onEvent) => {
        if (hasHistoryBase) mainLoc.adapter.streamEvents(mainLoc.originalId, mainLoc.path, onEvent);
        else this.streamCachedEvents(mainLoc.path, session.size_kb >= 1024, (cb) => mainLoc.adapter.streamEvents(mainLoc.originalId, mainLoc.path, cb), onEvent);
      }),
    ];

    const childRows = this.searchIndex.getChildFiles(id).filter((cf) => !cf.unreadable);
    for (const cf of childRows) {
      const adapter = this.adapterForFile(cf);
      if (!adapter) continue;
      const childSpec: ChildFile = cf.path.endsWith(".txt")
        ? { kind: "tool_result_file", path: cf.path, thread: cf.thread, parentOriginalId: "" }
        : { kind: "agent", path: cf.path, thread: cf.thread };
      try {
        const label = cf.label || adapter.label(childSpec);
        threads.push(scanThread(cf.thread, label, (onEvent) => adapter.streamChildEvents(childSpec, onEvent)));
      } catch {}
    }

    const ranges = "around" in spec ? aroundRanges(threads, spec.context ?? 2) : [atRange(threads, spec.at, spec.context ?? 0)];
    const shown = "around" in spec ? pickRanges(ranges, threads, terms.length, spec.windows ?? 8) : ranges;

    const rangesByThread = new Map<number, Range[]>();
    for (const range of shown) {
      let list = rangesByThread.get(range.thread);
      if (!list) rangesByThread.set(range.thread, list = []);
      list.push(range);
    }
    const rendered = new Map<Range, ExcerptWindow>();
    for (const [threadIdx, threadRanges] of rangesByThread) {
      for (const [range, win] of renderStreamWindows(threads[threadIdx]!, threadRanges, terms, spec.chars ?? 300)) {
        rendered.set(range, win);
      }
    }

    return {
      ...session,
      threads: threads.map(({ thread, label, eventCount, hits }) => ({ thread, label, events: eventCount, hits })),
      windows: shown.map((range) => rendered.get(range)!),
      omitted_windows: ranges.length - shown.length,
    };
  }

  async resolve(prefix: string): Promise<Session> {
    await this.serializedSync("all", false);
    const marks = this.loadMarks();
    const matches = this.searchIndex.resolveByPrefix(prefix);
    if (!matches.length) throw new CatalogError("not_found", `没有 session 匹配 '${prefix}'`);
    if (matches.length > 1) throw new CatalogError("ambiguous", `id 前缀 '${prefix}' 匹配到 ${matches.length} 个 session，需要更长前缀`);
    const stored = matches[0]!;
    this.ensureLocation(stored);
    return this.hydrateSession(stored, marks);
  }

  async listStars(): Promise<{ id: string; added: string; note: string }[]> {
    return Object.entries(this.loadMarks())
      .filter(([, mark]) => isStarred(mark))
      .map(([id, mark]) => ({ id, added: mark.added ?? "", note: mark.note ?? "" }))
      .sort((left, right) => right.added.localeCompare(left.added));
  }

  async unstar(prefix: string): Promise<string> {
    const matches = (await this.listStars()).filter(({ id }) => id.startsWith(prefix));
    if (matches.length !== 1) throw new CatalogError(matches.length ? "ambiguous" : "not_found", `'${prefix}' 匹配到 ${matches.length} 个已标记 session`);
    const id = matches[0]!.id, marks = this.loadMarks(), mark = marks[id]!;
    mark.starred = false;
    if (meaningful(mark)) marks[id] = mark; else delete marks[id];
    this.saveMarks(marks); this.index = this.archiveRows = undefined;
    return id;
  }

  async updateMark(id: string, patch: MarkPatch): Promise<void> {
    await this.exact(id);
    const marks = this.loadMarks(), mark: Mark = marks[id] ?? { starred: false, note: "" };
    mark.starred ??= true;
    if (patch.star !== undefined) mark.starred = patch.star;
    if (patch.note !== undefined) mark.note = patch.note;
    if (patch.archive !== undefined) mark.archived = patch.archive;
    if (patch.pin !== undefined) mark.pinned = patch.pin;
    if (patch.status !== undefined) mark.status = patch.status;
    if (meaningful(mark)) {
      mark.added ??= added(this.now());
      marks[id] = mark;
    } else delete marks[id];
    this.saveMarks(marks);
    this.index = this.archiveRows = undefined;
  }

  async rename(id: string, name: string): Promise<void> {
    if (!name.trim()) throw new CatalogError("invalid", "名称不能为空");
    const session = await this.exact(id);
    const location = this.location(id);
    if (location.source) throw new CatalogError("invalid", sourceCopy.errors.readonly);
    const trimmed = name.trim();
    await location.adapter.rename(location.originalId, trimmed, location.path);
    const marks = this.loadMarks();
    if (session.tool === "codex" || session.tool === "agy") {
      const mark = marks[id];
      if (mark?.name) {
        delete mark.name;
        if (!meaningful(mark)) delete marks[id];
        this.saveMarks(marks);
      }
    }
    const stored = this.searchIndex.getSessionById(id);
    if (stored) {
      const updatedStored: StoredSession = { ...stored, name: oneLine(trimmed, 120) };
      const mark = marks[id];
      this.searchIndex.updateSessionName(id, updatedStored.name, buildMetaFtsInput(updatedStored, mark?.note ?? "", mark?.name ?? ""));
    }
    this.index = undefined;
  }

  private discoverSources(): string {
    const { sources, diagnostics } = readSources(this.sourcesFile, this.home);
    this.diagnostics = diagnostics;
    if (this.explicitSourcesFile && !existsSync(this.sourcesFile)) this.diagnostics.push({ source_id: "config", level: "error", message: sourceCopy.errors.missingConfig });
    const bindings: Binding[] = [...this.liveBindings];
    const retained = new Map<string, Binding>();
    const rootSigs: string[] = [statSignature(this.sourcesFile)];
    for (const source of sources) for (const root of source.roots) {
      const key = JSON.stringify([source.id, root.id, root.tool, root.path]);
      let binding = this.archiveBindings.get(key);
      if (!binding) {
        const adapter = root.tool === "claude" ? new ClaudeAdapter(root.path, true)
          : root.tool === "pi" ? new PiAdapter(root.path, true)
            : root.tool === "agy" ? new AgyAdapter(root.path, null, null, true, this.dataDirectory)
              : root.tool === "chatgpt" ? new ChatGptAdapter(root.path, true)
                : new CodexAdapter(root.path, join(root.path, "session_index.jsonl"), join(root.path, "state_5.sqlite"), null, true, this.dataDirectory);
        binding = { adapter, source, rootId: root.id };
      } else binding.source = source;
      retained.set(key, binding);
      bindings.push(binding);
      rootSigs.push(`${key}:${statSignature(root.path)}`);
    }
    this.archiveBindings = retained;
    this.bindings = bindings;
    return rootSigs.join("\n");
  }

  private hydrateSession(stored: StoredSession, marks: Marks): Session {
    const mark = marks[stored.id];
    const name = stored.tool === "codex" || stored.tool === "agy" || stored.tool === "chatgpt"
      ? stored.name || mark?.name || ""
      : mark?.name || stored.name;
    return {
      id: stored.id,
      ...(stored.source_kind === "archive" ? {
        ...(stored.session_id !== undefined ? { session_id: stored.session_id } : {}),
        ...(stored.source_id !== undefined ? { source_id: stored.source_id } : {}),
        ...(stored.source_label !== undefined ? { source_label: stored.source_label } : {}),
        ...(stored.source_scope !== undefined ? { source_scope: stored.source_scope } : {}),
        source_kind: "archive" as const,
        root_id: stored.root_id,
        ...(stored.primary_action ? { primary_action: stored.primary_action } : {}),
      } : stored.primary_action ? { primary_action: stored.primary_action } : {}),
      tool: stored.tool,
      ...(stored.client ? { client: stored.client } : {}),
      source_path: stored.source_path,
      cwd: stored.cwd,
      name: oneLine(name, 120),
      first_msg: stored.first_msg,
      mtime: stored.mtime,
      birth: stored.birth,
      size_kb: stored.size_kb,
      model: stored.model,
      ...(stored.thinking_level ? { thinking_level: stored.thinking_level } : {}),
      starred: isStarred(mark),
      star_note: mark?.note ?? "",
      archived: Boolean(mark?.archived),
      ...(mark?.pinned ? { pinned: true } : {}),
      status: mark?.status ?? "",
    };
  }

  private bindingForStored(stored: StoredSession): Binding | undefined {
    if (stored.source_kind === "live") {
      return this.liveBindings.find((b) => b.rootId === stored.root_id);
    }
    for (const b of this.archiveBindings.values()) {
      if (b.source?.id === stored.source_id && b.rootId === stored.root_id && b.adapter.tool === stored.tool) return b;
    }
    return undefined;
  }

  private adapterForFile(file: StoredFileRow): Adapter | undefined {
    if (file.scope === "live") {
      return this.liveBindings.find((b) => b.rootId === file.root_id)?.adapter;
    }
    for (const b of this.archiveBindings.values()) {
      if (b.rootId === file.root_id && b.adapter.tool === file.tool && b.adapter.allowed(file.path)) return b.adapter;
    }
    return undefined;
  }

  private ensureLocation(stored: StoredSession): Located | undefined {
    const existing = this.locations.get(stored.id);
    if (existing && existing.path === stored.source_path) return existing;
    const binding = this.bindingForStored(stored);
    if (!binding) return undefined;
    const loc: Located = {
      adapter: binding.adapter,
      ...(binding.source ? { source: binding.source } : {}),
      rootId: binding.rootId,
      path: stored.source_path,
      originalId: stored.original_id,
      ...(stored.history_base ? { history: true as const } : {}),
    };
    this.locations.set(stored.id, loc);
    return loc;
  }

  private rebuildLocations(storedAll: StoredSession[]): void {
    this.locations.clear();
    for (const s of storedAll) this.ensureLocation(s);
  }

  private location(id: string): Located {
    const location = this.locations.get(id);
    if (!location || !location.adapter.allowed(location.path)) throw new CatalogError("not_found", sourceCopy.errors.fileUnavailable(id));
    return location;
  }

  private recordKey(file: { source?: ArchiveSource; rootId: string; adapter: Adapter; path: string }, id: string): string {
    const identity = [file.source?.id ?? "live", file.rootId, file.adapter.tool, id, relative(file.adapter.root, file.path)];
    return `${file.source ? "archive" : "live"}:${new Bun.CryptoHasher("sha256").update(JSON.stringify(identity)).digest("hex")}`;
  }

  private async serializedSync(scope: "live" | "all", forceArchive: boolean): Promise<void> {
    if (
      !forceArchive &&
      this.syncCooldownMs > 0 &&
      this.lastSyncAt > 0 &&
      Date.now() - this.lastSyncAt < this.syncCooldownMs &&
      (this.lastSyncScope === "all" || scope === "live")
    ) {
      return;
    }
    if (
      this.inFlightSync &&
      (!forceArchive || this.inFlightSync.forceArchive) &&
      (this.inFlightSync.scope === "all" || scope === "live")
    ) {
      await this.inFlightSync.promise;
      return;
    }
    const task = this.scan.then(async () => {
      await withRealpathMemo(() => this.syncInternal(scope, forceArchive));
      this.lastSyncAt = Date.now();
      this.lastSyncScope = scope;
    });
    const entry = { scope, forceArchive, promise: task };
    this.inFlightSync = entry;
    this.scan = task.catch(() => {}).finally(() => {
      if (this.inFlightSync === entry) this.inFlightSync = null;
    });
    await task;
  }

  private async coldRebuild(): Promise<void> {
    const archiveSig = this.discoverSources();
    const marks = this.loadMarks();
    const marksSig = statSignature(this.marksFile);
    const liveRealPaths = new Set<string>();
    const livePayload = await this.prepareScopeSync("live", this.liveBindings, new Map(), new Map(), new Map(), marks, 0, true, undefined, liveRealPaths);
    const archiveBindings = [...this.archiveBindings.values()];
    const archivePayload = await this.prepareScopeSync("archive", archiveBindings, new Map(), new Map(), new Map(), marks, 0, true, liveRealPaths);
    this.searchIndex.coldBuild([livePayload, archivePayload], {
      archive_indexed: "1",
      archive_source_sig: archiveSig,
      marks_sig: marksSig,
    });
    this.refreshChildDiagnosticsFromDb();
    try { writeFileSync(join(this.dataDirectory, ".live-sync-ok"), ""); } catch {}
  }

  private async syncInternal(scope: "live" | "all", forceArchive: boolean): Promise<void> {
    const archiveSig = scope === "all" ? this.discoverSources() : "";
    if (!this.searchIndex.hasValidDb()) {
      await this.coldRebuild();
      return;
    }

    const marks = this.loadMarks();
    const toolOutCap = this.searchIndex.getToolOutTokenCap();

    // Always sync live roots (~24ms on warm runs)
    const liveFiles = this.searchIndex.getFilesByScope("live");
    const liveSessions = this.searchIndex.getSessionsByScope("live");
    const liveHistory = this.searchIndex.getHistoryByScope("live");
    const liveRealPaths = new Set<string>();
    const livePayload = await this.prepareScopeSync("live", this.liveBindings, liveFiles, liveSessions, liveHistory, marks, toolOutCap, false, undefined, liveRealPaths);
    this.searchIndex.applyScopeSync(livePayload);

    // Sync archive roots only when forced, unindexed, or sources.json / archive root dirs changed
    if (scope === "all") {
      const archiveIndexed = this.searchIndex.getKv("archive_indexed") === "1";
      const prevArchiveSig = this.searchIndex.getKv("archive_source_sig") ?? "";
      if (forceArchive || !archiveIndexed || archiveSig !== prevArchiveSig) {
        const archiveFiles = this.searchIndex.getFilesByScope("archive");
        const archiveSessions = this.searchIndex.getSessionsByScope("archive");
        const archiveHistory = this.searchIndex.getHistoryByScope("archive");
        const archiveBindings = [...this.archiveBindings.values()];
        const archivePayload = await this.prepareScopeSync("archive", archiveBindings, archiveFiles, archiveSessions, archiveHistory, marks, toolOutCap, false, liveRealPaths);
        archivePayload.kvUpdates.archive_indexed = "1";
        archivePayload.kvUpdates.archive_source_sig = archiveSig;
        this.searchIndex.applyScopeSync(archivePayload);
      } else {
        for (const { source, rootId } of this.archiveBindings.values()) {
          if (source) this.diagnostics.push({ source_id: source.id, root_id: rootId, level: "info", message: "cached" });
        }
      }
    }

    this.refreshChildDiagnosticsFromDb();
    try { writeFileSync(join(this.dataDirectory, ".live-sync-ok"), ""); } catch {}
  }

  private refreshChildDiagnosticsFromDb(): void {
    const dirs = this.searchIndex.getUnreadableDirs();
    this.childDiagnostics = dirs.map((dir) => ({
      source_id: dir.source_id,
      root_id: dir.root_id,
      level: "error" as const,
      message: sourceCopy.errors.childUnreadable(`${dir.path}: ${dir.reason}`),
    }));
  }

  private syncMarksToMetaFts(marks: Marks): void {
    const marksSig = statSignature(this.marksFile);
    if (marksSig === (this.searchIndex.getKv("marks_sig") ?? "")) return;
    // Refresh fts_meta for all sessions so star_note and local name changes are immediately searchable.
    const updates: MetaFtsInput[] = [];
    for (const stored of this.searchIndex.listSessions()) {
      const mark = marks[stored.id];
      updates.push(buildMetaFtsInput(stored, mark?.note ?? "", mark?.name ?? ""));
    }
    this.searchIndex.updateMetaFts(updates, { marks_sig: marksSig });
  }

  private async prepareScopeSync(
    scope: "live" | "archive",
    bindings: Binding[],
    existingFiles: Map<string, StoredFileRow>,
    existingSessions: Map<string, StoredSession>,
    existingHistory: Map<string, string[]>,
    marks: Marks,
    toolOutTokenCap: number,
    isCold: boolean,
    excludeRealPaths?: Set<string>,
    collectRealPaths?: Set<string>,
  ): Promise<ScopeSyncPayload> {
    const isArchive = scope === "archive";
    const names = new Map<Adapter, Map<string, string>>();
    const discovered: DiscoveredFile[] = [];
    const seenPaths = new Set<string>(excludeRealPaths ?? []);
    const reports = new Map<Adapter, SourceDiagnostic>();
    const kvUpdates: Record<string, string> = {};
    if (scope === "live" && (isCold || this.searchIndex.getKv("live_roots_version") !== LIVE_ROOTS_VERSION)) {
      kvUpdates["live_roots_version"] = LIVE_ROOTS_VERSION;
    }
    const upstreamChanged = new Map<Adapter, boolean>();

    const existingSessionsByPath = new Map<string, StoredSession>();
    for (const s of existingSessions.values()) existingSessionsByPath.set(s.source_path, s);

    for (const binding of bindings) {
      const { adapter, source, rootId } = binding;
      const report: SourceDiagnostic = { source_id: source?.id ?? "live", root_id: rootId, level: "info", message: "", discovered: 0, valid: 0, skipped: 0 };
      reports.set(adapter, report);
      try {
        if (source && !statSync(adapter.root).isDirectory()) throw new Error(sourceCopy.errors.notDirectory);
        const paths = adapter.discover();
        if (source) paths.sort();
        report.discovered = adapter.discoveredCount;
        report.skipped = adapter.discoveredCount - paths.length;

        const upKey = `upstream:${scope}:${source?.id ?? "live"}:${rootId}`;
        const upSig = adapter.upstreamSignature();
        const prevUpSig = isCold ? "" : (this.searchIndex.getKv(upKey) ?? "");
        const upDirty = isCold || (upSig !== "" && upSig !== prevUpSig);

        const bindingFiles: DiscoveredFile[] = [];
        let anyFileDirty = false;
        for (const path of paths) {
          if (!adapter.allowed(path)) { report.skipped!++; continue; }
          const real = realPath(path);
          if (excludeRealPaths?.has(real) || (source && seenPaths.has(real))) { report.skipped!++; continue; }
          let stat: Stats;
          try { stat = statSync(real); } catch { report.skipped!++; continue; }
          if (!stat.isFile() || (!source && stat.size < (adapter.minSize ?? MIN_SIZE) && !path.endsWith(".zst"))) { report.skipped!++; continue; }
          if (source) seenPaths.add(real);
          const resolved = resolve(path);
          bindingFiles.push({ ...binding, path: resolved, stat });
          const prev = existingFiles.get(resolved);
          const baseSig = `${stat.ctimeMs}:${stat.mtimeMs}:${stat.size}`;
          if (!prev || prev.unreadable || prev.signature !== baseSig) {
            anyFileDirty = true;
          }
        }

        // Only reload upstream SQLite / pbtxt / sessions-index when upstream changed or new/edited files exist.
        if (upDirty || anyFileDirty) {
          names.set(adapter, adapter.loadNames(bindingFiles.map((f) => f.path)));
          if (upSig) kvUpdates[upKey] = upSig;
        } else {
          names.set(adapter, new Map());
        }
        upstreamChanged.set(adapter, upDirty);
        discovered.push(...bindingFiles);
      } catch (error) {
        report.level = "error";
        report.message = sourceCopy.errors.inaccessible(error instanceof Error ? error.message : sourceCopy.errors.read);
      }
      if (source || report.message) this.diagnostics.push(report);
    }

    // Determine which main files need full parsing + FTS indexing vs reusing cached StoredSession
    // Upstream-only changes (state_5.sqlite / conversation_summaries.db WAL) update metadata in memory without re-tokenizing unchanged JSONL bodies.
    // Known unchanged child/orphan/skip files are skipped immediately without re-parsing.
    type MainTask = { file: DiscoveredFile; signature: string; prevFile?: StoredFileRow | undefined; prevSession?: StoredSession | undefined; knownNonMain?: boolean };
    const mainTasks: MainTask[] = [];
    const mainToIndex: MainTask[] = [];
    for (const file of discovered) {
      const signature = `${file.stat.ctimeMs}:${file.stat.mtimeMs}:${file.stat.size}`;
      const prevFile = existingFiles.get(file.path);
      const prevSession = existingSessionsByPath.get(file.path);
      const upDirty = upstreamChanged.get(file.adapter) ?? false;
      const unchangedNonMain = Boolean(prevFile && !prevFile.unreadable && prevFile.signature === signature && prevFile.role !== "main" && !upDirty);
      const task: MainTask = { file, signature, prevFile, prevSession, knownNonMain: unchangedNonMain };
      mainTasks.push(task);
      if (unchangedNonMain) continue;
      if (!prevFile || prevFile.signature !== signature || prevFile.unreadable || !prevSession) {
        mainToIndex.push(task);
      }
    }

    // Run indexing (metadata + event projection + tokenization) for changed main files
    const indexedMainResults = await this.executeIndexTasks(
      mainToIndex.map((t) => ({ adapter: t.file.adapter, item: { path: t.file.path, role: "main" as const, parseMetadata: true } })),
      toolOutTokenCap,
    );
    const mainResultByPath = new Map<string, IndexBatchResult>();
    mainToIndex.forEach((t, i) => mainResultByPath.set(t.file.path, indexedMainResults[i]!));

    // Assemble sessions & main files
    const liveWinners = new Map<string, { file: DiscoveredFile; meta: Metadata }>();
    const rootCounts = new Map<Adapter, Map<string, number>>();
    const validMains: { task: MainTask; meta: Metadata; result?: IndexBatchResult | undefined }[] = [];
    const unreadableMainFiles: IndexedFileInput[] = [];

    const skippedMainTasks: MainTask[] = [];
    for (const task of mainTasks) {
      const { file } = task;
      const report = reports.get(file.adapter);
      if (task.knownNonMain) {
        if (report) report.skipped!++;
        skippedMainTasks.push(task);
        continue;
      }
      const res = mainResultByPath.get(file.path);
      let meta: Metadata | null = null;
      if (res) {
        if (res.unreadable) {
          if (report) report.skipped!++;
          unreadableMainFiles.push({
            path: file.path, owner_id: null, role: "main", thread: "main", label: "main",
            tool: file.adapter.tool, scope, root_id: file.rootId, signature: task.signature,
            mtime: file.stat.mtimeMs / 1000, cwd: "", unreadable: true,
          });
          continue;
        }
        meta = res.metadata ?? null;
      } else if (task.prevSession) {
        const s = task.prevSession;
        const upDirty = upstreamChanged.get(file.adapter) ?? false;
        const patch = upDirty && file.adapter.upstreamUpdate ? file.adapter.upstreamUpdate(file.path, s) : undefined;
        if (patch === null) {
          meta = null;
        } else {
          meta = {
            id: s.original_id,
            cwd: patch?.cwd ?? s.cwd,
            first_msg: patch?.first_msg ?? s.first_msg,
            birth: patch?.birth ?? s.birth,
            upstream_name: patch?.upstream_name ?? s.name,
            model: patch?.model ?? s.model,
            thinking_level: patch?.thinking_level ?? s.thinking_level ?? "",
            ...(s.history_base ? { history_base: s.history_base } : {}),
          };
        }
      }
      if (!meta) { if (report) report.skipped!++; skippedMainTasks.push(task); continue; }
      if (report) report.valid!++;
      validMains.push({ task, meta, result: res });
      const counts = rootCounts.get(file.adapter) ?? new Map<string, number>();
      counts.set(meta.id, (counts.get(meta.id) ?? 0) + 1);
      rootCounts.set(file.adapter, counts);
      if (!file.source) {
        const cur = liveWinners.get(meta.id);
        if (!cur || file.stat.mtimeMs > cur.file.stat.mtimeMs) liveWinners.set(meta.id, { file, meta });
      }
    }

    for (const report of reports.values()) {
      if (!report.message) report.message = sourceCopy.counts(report.discovered!, report.valid!, report.skipped!);
    }

    const archiveRoots = [...this.archiveBindings.values()].map((b) => b.adapter.root);
    const sessions: StoredSession[] = [];
    const historyEdges: ScopeSyncPayload["historyEdges"] = [];
    const currentPaths = existingHistory.size ? new Set(discovered.map((file) => file.path)) : undefined;
    let historyChanged = false;
    const metaFtsUpdates: MetaFtsInput[] = [];
    const upsertFiles: IndexedFileInput[] = [...unreadableMainFiles];
    const relocateFiles: ScopeSyncPayload["relocateFiles"] = [];
    const presentPaths = new Set<string>(unreadableMainFiles.map((f) => f.path));

    const rowIdsByAdapter = new Map<Adapter, Map<string, string>>();
    const rowPaths = new Set<string>();

    for (const { task, meta, result } of validMains) {
      const { file } = task;
      if (!file.source && liveWinners.get(meta.id)?.file !== file) {
        skippedMainTasks.push(task);
        continue;
      }
      const id = file.source ? this.recordKey(file, meta.id) : meta.id;
      const rootName = file.source && rootCounts.get(file.adapter)!.get(meta.id)! > 1 ? "" : names.get(file.adapter)?.get(meta.id);
      const upDirty = upstreamChanged.get(file.adapter) ?? false;
      const upstream = result
        ? (meta.upstream_name || rootName || "")
        : (upDirty && rootName ? rootName : (meta.upstream_name || rootName || ""));
      const adapterClient = !file.source && (file.adapter instanceof AgyAdapter || file.adapter instanceof ChatGptAdapter)
        ? file.adapter.client
        : undefined;
      const primaryAction = file.source
        ? archiveAction({ tool: file.adapter.tool, cwd: meta.cwd, path: file.path }, file.source, archiveRoots, join(this.home, ".pi", "agent", "sessions"), this.platform)
        : adapterClient === "app" ? { kind: "path" as const, value: file.path } : undefined;

      const stored: StoredSession = {
        id,
        tool: file.adapter.tool,
        ...(adapterClient ? { client: adapterClient } : {}),
        source_kind: isArchive ? "archive" : "live",
        ...(file.source ? {
          source_id: file.source.id,
          source_label: file.source.label,
          ...(file.source.scope ? { source_scope: file.source.scope } : {}),
          session_id: meta.id,
        } : {}),
        root_id: file.rootId,
        source_path: file.path,
        original_id: meta.id,
        cwd: meta.cwd,
        name: oneLine(upstream, 120),
        first_msg: oneLine(meta.first_msg, 240),
        birth: meta.birth ?? file.stat.mtimeMs / 1000,
        mtime: file.stat.mtimeMs / 1000,
        size_kb: Math.floor(file.stat.size / 1024),
        model: meta.model,
        ...(meta.thinking_level ? { thinking_level: meta.thinking_level } : {}),
        ...(meta.history_base ? { history_base: meta.history_base } : {}),
        ...(primaryAction ? { primary_action: primaryAction } : {}),
      };
      sessions.push(stored);
      presentPaths.add(file.path);
      rowPaths.add(file.path);
      collectRealPaths?.add(realPath(file.path));

      let idsMap = rowIdsByAdapter.get(file.adapter);
      if (!idsMap) rowIdsByAdapter.set(file.adapter, idsMap = new Map());
      idsMap.set(meta.id, id);

      if (meta.history_base) {
        const cached = existingHistory.get(id) ?? [];
        let segments = cached;
        if (result || !cached.length || cached.some((path) => !currentPaths?.has(path) || mainResultByPath.has(path))) {
          try { segments = file.adapter.history(file.path).map((path) => resolve(path)); }
          catch { segments = []; }
          if (segments.length !== cached.length || segments.some((path) => !cached.includes(path))) historyChanged = true;
        }
        for (const segment_path of segments) historyEdges.push({ owner_id: id, segment_path });
      }

      const prevSession = task.prevSession;
      if (isCold || !prevSession || result || prevSession.name !== stored.name || prevSession.cwd !== stored.cwd || prevSession.first_msg !== stored.first_msg) {
        const mark = marks[id];
        metaFtsUpdates.push(buildMetaFtsInput(stored, mark?.note ?? "", mark?.name ?? ""));
      }

      if (result) {
        upsertFiles.push({
          path: file.path, owner_id: id, role: "main", thread: "main", label: "main",
          tool: file.adapter.tool, scope, root_id: file.rootId, signature: task.signature,
          mtime: stored.mtime, cwd: stored.cwd, unreadable: false,
          ...(result.tokens ? { tokens: result.tokens } : {}),
        });
      } else if (task.prevFile && (task.prevFile.owner_id !== id || task.prevFile.role !== "main" || task.prevFile.cwd !== stored.cwd)) {
        relocateFiles.push({ file_id: task.prevFile.file_id, owner_id: id, role: "main", thread: "main", label: "main", cwd: stored.cwd });
      }
    }

    // Discover and incrementally index child + orphan files
    const unreadableDirs: UnreadableDirRow[] = [];
    type ChildTask = {
      adapter: Adapter;
      rootId: string;
      file: ChildFile;
      path: string;
      ownerId: string | null;
      role: "child" | "orphan";
      mtime: number;
      signature: string;
      prevFile?: StoredFileRow | undefined;
    };
    const childTasks: ChildTask[] = [];
    const childToIndex: ChildTask[] = [];
    const validOwnerIds = new Set(sessions.map((s) => s.id));

    for (const { adapter, source, rootId } of bindings) {
      const { files: cfiles, unreadable } = await adapter.children(isCold ? undefined : existingFiles);
      const parents = new Map(cfiles.flatMap((file) => file.kind === "agent" ? [[file.thread, file.parentOriginalId] as const] : []));
      const ids = rowIdsByAdapter.get(adapter);

      const seenChildReal = new Set<string>();
      for (const file of cfiles) {
        const resolved = resolve(file.path);
        const real = realPath(resolved);
        if (rowPaths.has(resolved) || excludeRealPaths?.has(real) || seenChildReal.has(real)) continue;
        seenChildReal.add(real);
        collectRealPaths?.add(real);
        let st: Stats;
        try { st = statSync(resolved); }
        catch (error) {
          unreadable.push({ path: resolved, reason: error instanceof Error ? error.message : String(error) });
          continue;
        }
        let parent = file.parentOriginalId, owner: string | undefined;
        for (const seen = new Set<string>(); parent && !seen.has(parent); parent = parents.get(parent)) {
          seen.add(parent);
          owner = ids?.get(parent) ?? (validOwnerIds.has(parent) ? parent : undefined);
          if (owner) break;
        }
        const ownerId = owner ?? null;
        const role: "child" | "orphan" = ownerId ? "child" : "orphan";
        const signature = `${st.ctimeMs}:${st.mtimeMs}:${st.size}`;
        const prevFile = existingFiles.get(resolved);
        const ct: ChildTask = {
          adapter, rootId, file: { ...file, path: resolved }, path: resolved,
          ownerId, role, mtime: st.mtimeMs / 1000, signature, prevFile,
        };
        childTasks.push(ct);
        presentPaths.add(resolved);
        if (!prevFile || prevFile.signature !== signature || prevFile.unreadable || prevFile.role === "skip") {
          childToIndex.push(ct);
        }
      }

      for (const { path, reason } of unreadable) {
        const resolved = resolve(path);
        let isDir = false;
        try { isDir = statSync(resolved).isDirectory(); } catch {}
        if (isDir) {
          unreadableDirs.push({ path: resolved, tool: adapter.tool, scope, source_id: source?.id ?? "live", root_id: rootId, reason });
        } else {
          // Unreadable child file (e.g., chmod 000 Codex child or tool-result file)
          presentPaths.add(resolved);
          upsertFiles.push({
            path: resolved, owner_id: null, role: "orphan", thread: basename(resolved), label: basename(resolved),
            tool: adapter.tool, scope, root_id: rootId, signature: `unreadable:${statSignature(resolved)}`,
            mtime: 0, cwd: "", unreadable: true,
          });
        }
      }
    }

    const indexedChildResults = await this.executeIndexTasks(
      childToIndex.map((ct) => ({
        adapter: ct.adapter,
        item: { path: ct.path, role: ct.role, kind: ct.file.kind, parseMetadata: false },
      })),
      toolOutTokenCap,
    );
    const childResultByPath = new Map<string, IndexBatchResult>();
    childToIndex.forEach((ct, i) => childResultByPath.set(ct.path, indexedChildResults[i]!));

    for (const ct of childTasks) {
      const res = childResultByPath.get(ct.path);
      if (res) {
        if (res.unreadable) {
          upsertFiles.push({
            path: ct.path, owner_id: ct.ownerId, role: ct.role, thread: ct.file.thread, label: ct.file.thread,
            tool: ct.adapter.tool, scope, root_id: ct.rootId, signature: ct.signature,
            mtime: ct.mtime, cwd: "", unreadable: true,
          });
          continue;
        }
        const label = ct.adapter.label(ct.file);
        const cwd = ct.role === "orphan" ? headCwd(ct.path) : "";
        upsertFiles.push({
          path: ct.path, owner_id: ct.ownerId, role: ct.role, thread: ct.file.thread, label,
          tool: ct.adapter.tool, scope, root_id: ct.rootId, signature: ct.signature,
          mtime: ct.mtime, cwd, unreadable: false,
          ...(res.tokens ? { tokens: res.tokens } : {}),
        });
      } else if (ct.prevFile) {
        const cwd = ct.role === "orphan" ? (ct.prevFile.cwd || headCwd(ct.path)) : "";
        if (ct.prevFile.owner_id !== ct.ownerId || ct.prevFile.role !== ct.role || ct.prevFile.thread !== ct.file.thread || ct.prevFile.cwd !== cwd) {
          relocateFiles.push({
            file_id: ct.prevFile.file_id, owner_id: ct.ownerId, role: ct.role,
            thread: ct.file.thread, label: ct.prevFile.label, cwd,
          });
        }
      }
    }

    // Record non-main, non-child skipped files (e.g. malformed/sidechain) so future runs skip them in 0ms.
    for (const task of skippedMainTasks) {
      if (presentPaths.has(task.file.path)) continue;
      presentPaths.add(task.file.path);
      collectRealPaths?.add(realPath(task.file.path));
      if (task.prevFile && task.prevFile.role === "skip" && task.prevFile.signature === task.signature && !task.prevFile.unreadable) {
        continue;
      }
      upsertFiles.push({
        path: task.file.path, owner_id: null, role: "skip", thread: "", label: "",
        tool: task.file.adapter.tool, scope, root_id: task.file.rootId, signature: task.signature,
        mtime: task.file.stat.mtimeMs / 1000, cwd: "", unreadable: false,
      });
    }

    const deleteFileIds: number[] = [];
    for (const [path, prev] of existingFiles) {
      if (!presentPaths.has(path)) deleteFileIds.push(prev.file_id);
    }

    return {
      scope,
      sessions,
      historyEdges,
      historyChanged,
      upsertFiles,
      relocateFiles,
      deleteFileIds,
      unreadableDirs,
      metaFtsUpdates,
      kvUpdates,
    };
  }

  private async executeIndexTasks(
    tasks: { adapter: Adapter; item: IndexFileItem }[],
    toolOutTokenCap: number,
  ): Promise<IndexBatchResult[]> {
    if (!tasks.length) return [];
    const results = new Array<IndexBatchResult>(tasks.length);
    const groups = new Map<Adapter, { index: number; item: IndexFileItem }[]>();
    tasks.forEach((task, index) => {
      let g = groups.get(task.adapter);
      if (!g) groups.set(task.adapter, g = []);
      g.push({ index, item: task.item });
    });

    const chunks: { adapter: Adapter; entries: { index: number; item: IndexFileItem }[] }[] = [];
    for (const [adapter, list] of groups) {
      for (let start = 0; start < list.length; start += WORKER_JOB_SIZE) {
        chunks.push({ adapter, entries: list.slice(start, start + WORKER_JOB_SIZE) });
      }
    }

    if (tasks.length >= WORKER_THRESHOLD) {
      try {
        const jobs = chunks.map((chunk) => chunk.adapter.indexJob(chunk.entries.map((e) => e.item), toolOutTokenCap));
        const workerOut = await runIndexWorkers(jobs);
        chunks.forEach((chunk, ci) => {
          const out = workerOut[ci]!;
          chunk.entries.forEach((entry, ei) => { results[entry.index] = out[ei]!; });
        });
        return results;
      } catch {
        // Fallback to inline execution if workers are unavailable.
      }
    }

    for (const chunk of chunks) {
      const paths = chunk.entries.filter((e) => e.item.parseMetadata).map((e) => e.item.path);
      if (paths.length > 4) prefetched = await prefetch(paths);
      try {
        const out = runIndexBatch(chunk.adapter.indexJob(chunk.entries.map((e) => e.item), toolOutTokenCap));
        chunk.entries.forEach((entry, ei) => { results[entry.index] = out[ei]!; });
      } finally {
        prefetched = undefined;
      }
    }
    return results;
  }

  private loadMarks(): Marks {
    try {
      const value: unknown = JSON.parse(readFileSync(this.marksFile, "utf8"));
      if (!isRecord(value)) return {};
      const marks: Marks = {};
      for (const [id, raw] of Object.entries(value)) {
        if (!isRecord(raw)) continue;
        const mark: Mark = {};
        if (typeof raw.starred === "boolean") mark.starred = raw.starred;
        if (typeof raw.note === "string") mark.note = raw.note;
        if (typeof raw.name === "string") mark.name = raw.name;
        if (typeof raw.archived === "boolean") mark.archived = raw.archived;
        if (typeof raw.pinned === "boolean") mark.pinned = raw.pinned;
        if (isStatus(raw.status)) mark.status = raw.status;
        if (typeof raw.added === "string") mark.added = raw.added;
        marks[id] = mark;
      }
      return marks;
    } catch {
      return {};
    }
  }

  private saveMarks(marks: Marks): void {
    atomicWrite(this.marksFile, JSON.stringify(marks, null, 1));
  }

  private async exact(id: string): Promise<Session> {
    const match = (rows: Session[]) => rows.find((row) => row.id === id);
    const fromCache = match(this.index?.rows ?? []);
    if (fromCache) return fromCache;
    if (this.searchIndex.hasValidDb()) {
      const stored = this.searchIndex.getSessionById(id);
      if (stored && this.ensureLocation(stored)) {
        return this.hydrateSession(stored, this.loadMarks());
      }
    }
    const session = match(await this.list({ fresh: true }));
    if (!session) throw new CatalogError("not_found", `没有 session 匹配 '${id}'`);
    return session;
  }
}
