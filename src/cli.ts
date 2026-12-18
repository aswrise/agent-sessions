#!/usr/bin/env bun
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { Excerpt, ExcerptSpec, SessionCatalog, SessionQuery } from "./catalog.ts";
import { shouldTriggerBackgroundChatGptSync, syncChatGptWork } from "./chatgptSync.ts";
import { isTool, toolLabel, type MatchKind, type SearchCoverage, type SearchHit, type SearchResult, type Session, type Tool } from "./contracts.ts";
import { binaryStamp, runViaDaemon, serveCliDaemon } from "./daemon.ts";
import { primaryAction, withResumeCommand } from "./resume.ts";
import { homeDirectory, userDataDirectory } from "./paths.ts";
import packageJson from "../package.json" with { type: "json" };

const HELP = `Agent Sessions

Usage:
  sessions                         print the active-session snapshot
  sessions list [-n 20] [claude|codex|pi|agy|chatgpt] [--json]
  sessions find <term>... [--since 7d|24h|2026-11-01] [--until ...] [--tool claude,codex,pi,agy,chatgpt]
                [--cwd <path>] [--sort relevance|time] [--self] [-n 20] [--json]
  sessions show <id-prefix> [--json]
  sessions show <id-prefix> <term>... [-C 2] [--chars 300] [-n 8] [--json]
  sessions show <id-prefix> --at [<thread>:]<n>[-<m>] [-C 0] [--chars 300] [--json]
  sessions sync [chatgpt] [--force] [--limit N] [--quiet] [--json]
  sessions index [--status | --rebuild | --optimize] [--json]
  sessions star <id-prefix> [note]
  sessions unstar <id-prefix>
  sessions stars
  sessions dash [--no-open]
  sessions dash --stop

find:  every term must occur in the Session (meta fields, tool calls and output,
       child threads included); case-insensitive literal substrings. Results
       rank by BM25F relevance + tier + recency by default (--sort time for
       time-within-tier order), with ★ for title/note/first-message/user hits.
       The calling Session (CLAUDE_CODE_SESSION_ID or ANTIGRAVITY_CONVERSATION_ID)
       is left out unless --self. A bare --since/--until date is a local day;
       --until includes that day.
show:  with terms, prints only windows around hits; --at reads a range by
       ordinal, in a child thread with <thread>:. --chars 0 keeps text whole.
index: inspect, rebuild, or optimize the local SQLite FTS5 search index.
-v     print every source diagnostic to stderr (default: errors only)
-h, --help anywhere prints this help
`;

function home(): string {
  return homeDirectory();
}

function stamp(epoch: number): string {
  const date = new Date(epoch * 1000), pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

interface CliIo {
  out: (line: string) => void;
  err: (line: string) => void;
  cwd: string;
  env: {
    CLAUDE_CODE_SESSION_ID?: string | undefined;
    ANTIGRAVITY_CONVERSATION_ID?: string | undefined;
  };
}

function printEntry(row: Session, io: CliIo, snippet?: string): void {
  io.out(`${row.starred ? "★" : " "} [${stamp(row.mtime)}] ${toolLabel(row).padEnd(7)} ${row.cwd}`);
  io.out(`    ${snippet ?? (row.name || row.first_msg)}`);
  io.out(`    ↳ ${primaryAction(row).value}\n`);
}

function reportSources(catalog: SessionCatalog, verbose: boolean, io: CliIo): void {
  for (const diagnostic of catalog.sourceDiagnostics()) if (verbose || diagnostic.level === "error")
    io.err(`[${diagnostic.source_id}${diagnostic.root_id ? `/${diagnostic.root_id}` : ""}] ${diagnostic.message}`);
}

function flag(args: string[], name: string): boolean {
  const index = args.indexOf(name);
  if (index < 0) return false;
  args.splice(index, 1);
  return true;
}

function option(args: string[], name: string): string | undefined {
  const index = args.indexOf(name);
  if (index < 0) return undefined;
  const value = args[index + 1];
  if (value === undefined) throw new Error(`${name} 缺少取值`);
  args.splice(index, 2);
  return value;
}

function integer(args: string[], name: string, minimum = 1): number | undefined {
  const raw = option(args, name);
  if (raw === undefined) return undefined;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < minimum) throw new Error(`${name} 必须是${minimum ? "正" : "非负"}整数`);
  return value;
}

const UNITS: Record<string, number> = { m: 60, h: 3600, d: 86_400, w: 604_800 };

function epoch(args: string[], name: string): number | undefined {
  const raw = option(args, name);
  if (raw === undefined) return undefined;
  const relative = /^(\d+)([mhdw])$/.exec(raw);
  if (relative) return Date.now() / 1000 - Number(relative[1]) * UNITS[relative[2]!]!;
  const day = /^(\d{4})-(\d{2})-(\d{2})$/.exec(raw);
  if (day) {
    const start = new Date(Number(day[1]), Number(day[2]) - 1, Number(day[3]) + (name === "--until" ? 1 : 0)).getTime() / 1000;
    return name === "--until" ? start - 0.001 : start;
  }
  const parsed = Date.parse(raw);
  if (Number.isNaN(parsed)) throw new Error(`${name} 无法解析: ${raw}`);
  return parsed / 1000;
}

function tildePath(path: string): string {
  const base = home();
  return path === base || path.startsWith(base + "/") ? "~" + path.slice(base.length) : path;
}

function line(text: string, limit: number): string {
  const value = text.replace(/\s+/g, " ").trim();
  return value.length > limit ? value.slice(0, limit) + "…" : value;
}

const KIND_LABELS: Record<MatchKind, string> = { user: "u", assistant: "a", thinking: "th", tool_call: "call", tool_output: "out", meta: "meta" };

function hitLabel(hit: SearchHit): string {
  if (hit.kind === "meta") return `meta:${hit.field}`;
  return `#${hit.thread === "main" ? "" : hit.thread + ":"}${hit.ordinal} ${KIND_LABELS[hit.kind]}${hit.tool ? ` [${hit.tool}]` : ""}`;
}

function coverageLine(coverage: SearchCoverage): string {
  const evicted = coverage.evicted_tool_out_files ? `，裁剪工具输出 ${coverage.evicted_tool_out_files}` : "";
  return `索引 ${coverage.indexed_files} 个文件，命中 ${coverage.matched_files}，不可读 ${coverage.unreadable_files}，孤儿 ${coverage.orphan_files}${evicted}`;
}

function formatMB(bytes: number): string {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** Shown paths per coverage list; the --json output carries all of them. */
const LISTED = 5;

function header(row: Session, id: string): string {
  return `${id} ${toolLabel(row)} ${stamp(row.mtime)} ${tildePath(row.cwd)}  ${line(row.name || row.first_msg, 80)}`;
}

function printMatch(row: SearchResult, io: CliIo): void {
  const { match } = row;
  io.out(`${match.tier === 1 ? "★" : " "} ${header(row, row.id.slice(0, 8))}`);
  const sub = match.threads.reduce((sum, thread) => sum + thread.hits, 0);
  const counts = [...(Object.entries(match.counts) as [MatchKind, number][]).filter(([, value]) => value).map(([kind, value]) => `${KIND_LABELS[kind]}${value}`), ...(sub ? [`sub${sub}`] : [])];
  const best = match.best[0];
  io.out(`    ${counts.join(" ")}${best ? `  ${hitLabel(best)}  ${line(best.snippet, 120)}` : ""}`);
}

function printExcerpt(excerpt: Excerpt, io: CliIo): void {
  io.out(header(excerpt, excerpt.id));
  io.out(`↳ ${primaryAction(excerpt).value}`);
  const hit = excerpt.threads.filter(({ hits }) => hits.length).map(({ thread, hits }) => `${thread} ${hits.join(" ")}`);
  if (hit.length) io.out(`hits: ${hit.join(" | ")}`);
  if (!excerpt.windows.length) io.out("没有命中");
  for (const window of excerpt.windows) {
    io.out(`── ${window.thread}${window.thread !== "main" && window.label !== window.thread ? ` (${line(window.label, 60)})` : ""} #${window.from}-${window.to}`);
    for (const event of window.events)
      io.out(`#${event.ordinal} ${KIND_LABELS[event.kind]}${event.tool ? ` [${event.tool}]` : ""}  ${line(event.text, Number.MAX_SAFE_INTEGER)}${event.length ? `  (原长 ${event.length})` : ""}`);
  }
  if (excerpt.omitted_windows) io.out(`还有 ${excerpt.omitted_windows} 个窗口未显示（调大 -n 或用 --at）`);
}

function atSpec(raw: string): { thread?: string; from: number; to: number } {
  const parsed = /^(?:(.+):)?(\d+)(?:-(\d+))?$/.exec(raw);
  if (!parsed) throw new Error(`--at 格式应为 [<thread>:]<n>[-<m>]: ${raw}`);
  const from = Number(parsed[2]), to = parsed[3] === undefined ? from : Number(parsed[3]);
  return { ...(parsed[1] ? { thread: parsed[1] } : {}), from, to };
}

function internal(args: string[], name: string): string {
  const index = args.indexOf(name), value = index >= 0 ? args[index + 1] : undefined;
  if (!value) throw new Error(`缺少 ${name}`);
  return value;
}

function maybeSpawnBackgroundChatGptSync(): void {
  if (process.env.AGENT_SESSIONS_NO_AUTO_SYNC === "1") return;
  const userHome = home();
  const dataDir = userDataDirectory(userHome);
  if (!shouldTriggerBackgroundChatGptSync(userHome, dataDir)) return;
  try {
    const isBunRuntime = process.execPath.endsWith("/bun") || process.execPath === "bun";
    const cmd = isBunRuntime
      ? [process.execPath, process.argv[1]!, "sync", "chatgpt", "--quiet"]
      : [process.execPath, "sync", "chatgpt", "--quiet"];
    const child = Bun.spawn(cmd, {
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      env: { ...process.env, AGENT_SESSIONS_NO_AUTO_SYNC: "1" },
    });
    child.unref();
  } catch {}
}

async function runSyncCommand(rawArgs: string[]): Promise<number> {
  const args = [...rawArgs];
  const json = flag(args, "--json");
  const quiet = flag(args, "--quiet");
  const force = flag(args, "--force");
  const noArchived = flag(args, "--no-archived");
  const limit = integer(args, "--limit");
  const target = args.shift() ?? "chatgpt";
  if (target !== "chatgpt") throw new Error(`不支持的同步源: ${target}（当前支持 chatgpt）`);

  const userHome = home();
  const dataDir = userDataDirectory(userHome);
  const started = performance.now();
  const summary = await syncChatGptWork({
    home: userHome,
    dataDirectory: dataDir,
    force,
    includeArchived: !noArchived,
    ...(limit === undefined ? {} : { limit }),
  });

  if (summary.fetched > 0) {
    const { SessionCatalog } = await import("./catalog.ts");
    const catalog = new SessionCatalog({ home: userHome, dataDirectory: dataDir });
    try { await catalog.indexStatus(); } finally { catalog.close(); }
  }

  const elapsedMs = Math.round(performance.now() - started);
  if (json) {
    console.log(JSON.stringify({ ...summary, elapsed_ms: elapsedMs }, null, 2));
  } else if (!quiet) {
    if (summary.authError) {
      console.error(`ChatGPT Work 同步受阻: ${summary.authError}`);
    } else if (summary.skipped) {
      console.log(`ChatGPT Work 同步跳过（${summary.reason ?? "无变更"}，${elapsedMs}ms）`);
    } else {
      console.log(
        `ChatGPT Work 同步完成（${elapsedMs}ms）：发现活跃 ${summary.activeDiscovered} + 归档 ${summary.archivedDiscovered}，新增/更新 ${summary.fetched}，复用 ${summary.reused}，失败 ${summary.failed}`,
      );
      for (const err of summary.errors.slice(0, LISTED)) console.error(`  ! ${err}`);
    }
  }
  return summary.authError ? 1 : 0;
}

const DAEMON_COMMANDS = new Set(["find", "show", "list", "index"]);

function daemonCandidateCommand(argv: string[]): string | undefined {
  for (const arg of argv) {
    if (arg === "-v" || arg === "--verbose" || arg === "--json") continue;
    return arg;
  }
  return undefined;
}

async function executeWithCatalog(catalog: SessionCatalog, rawArgs: string[], io: CliIo): Promise<number> {
  const args = [...rawArgs];
  const verbose = flag(args, "-v") || flag(args, "--verbose");
  const json = flag(args, "--json"), command = args.shift();
  const n = integer(args, "-n");

  if (command === "list") {
    const rawTool = args[0]; if (rawTool && !isTool(rawTool)) throw new Error(`未知工具: ${rawTool}`);
    const tool: Tool | undefined = rawTool && isTool(rawTool) ? rawTool : undefined;
    const rows = (await catalog.list({ fresh: true, ...(tool ? { tool } : {}) })).filter((row) => !row.archived).slice(0, n ?? 20);
    reportSources(catalog, verbose, io);
    if (json) io.out(JSON.stringify({ sessions: rows.map((row) => withResumeCommand(row)), diagnostics: catalog.sourceDiagnostics() }, null, 2));
    else rows.forEach((row) => printEntry(row, io));
    return 0;
  }
  if (command === "find") {
    const since = epoch(args, "--since"), until = epoch(args, "--until"), cwd = option(args, "--cwd"), tools = option(args, "--tool");
    const rawSort = option(args, "--sort");
    if (rawSort !== undefined && rawSort !== "relevance" && rawSort !== "time") throw new Error(`未知排序方式: ${rawSort}（仅支持 relevance 或 time）`);
    const sort = rawSort as "relevance" | "time" | undefined;
    const self = flag(args, "--self"), caller = io.env.CLAUDE_CODE_SESSION_ID || io.env.ANTIGRAVITY_CONVERSATION_ID;
    const parsedTools = tools?.split(",").map((tool) => { if (!isTool(tool)) throw new Error(`未知工具: ${tool}`); return tool; });
    if (!args.length) throw new Error("find 需要至少一个词");
    const query: SessionQuery = { terms: args, ...(since === undefined ? {} : { since }), ...(until === undefined ? {} : { until }),
      ...(parsedTools ? { tools: parsedTools } : {}), ...(cwd ? { cwd: resolve(io.cwd, cwd) } : {}), ...(sort ? { sort } : {}),
      ...(caller && !self ? { exclude: [caller] } : {}) };
    const { total, results, coverage } = await catalog.find(query, n);
    maybeSpawnBackgroundChatGptSync();
    reportSources(catalog, verbose, io);
    if (json) { io.out(JSON.stringify({ total, results: results.map((row) => withResumeCommand(row)), coverage }, null, 2)); return 0; }
    if (!results.length) io.out(`没有匹配的 session（${coverageLine(coverage)}）`);
    else {
      io.out(`共 ${total} 个匹配 session，显示 ${results.length} 个（${coverageLine(coverage)}）`);
      results.forEach((row) => printMatch(row, io));
    }
    for (const orphan of coverage.orphans.slice(0, LISTED)) io.out(`孤儿 ${orphan.hits} 处 ${line(orphan.label, 40)}  ${orphan.path}`);
    for (const path of coverage.unreadable.slice(0, LISTED)) io.out(`不可读 ${path}`);
    return 0;
  }
  if (command === "index") {
    const rebuild = flag(args, "--rebuild");
    const optimize = flag(args, "--optimize");
    flag(args, "--status");
    if (rebuild) {
      const started = performance.now();
      const st = await catalog.rebuildIndex();
      const elapsedMs = Math.round(performance.now() - started);
      if (json) io.out(JSON.stringify({ ...st, elapsed_ms: elapsedMs }, null, 2));
      else io.out(`重建完成（${elapsedMs}ms）：${formatMB(st.size_bytes + st.wal_bytes)} / ${formatMB(st.budget_bytes)}，live ${st.live_sessions} + archive ${st.archive_sessions} 会话，${st.indexed_files} 文件（不可读 ${st.unreadable_files}，裁剪工具输出 ${st.evicted_tool_out_files}）`);
      return 0;
    }
    if (optimize) {
      const { beforeBytes, afterBytes } = await catalog.optimizeIndex();
      if (json) io.out(JSON.stringify({ before_bytes: beforeBytes, after_bytes: afterBytes }, null, 2));
      else io.out(`压缩完成：${formatMB(beforeBytes)} → ${formatMB(afterBytes)}`);
      return 0;
    }
    const st = await catalog.indexStatus();
    if (json) io.out(JSON.stringify(st, null, 2));
    else {
      io.out(`路径: ${st.db_path}`);
      io.out(`体积: ${formatMB(st.size_bytes + st.wal_bytes)} / ${formatMB(st.budget_bytes)}（DB ${formatMB(st.size_bytes)} + WAL ${formatMB(st.wal_bytes)}）`);
      io.out(`会话: live ${st.live_sessions} + archive ${st.archive_sessions}，索引文件 ${st.indexed_files}（不可读 ${st.unreadable_files}，裁剪工具输出 ${st.evicted_tool_out_files}）`);
    }
    return 0;
  }
  if (command === "show") {
    const context = integer(args, "-C", 0), chars = integer(args, "--chars", 0), at = option(args, "--at");
    const shape = { ...(context === undefined ? {} : { context }), ...(chars === undefined ? {} : { chars }) };
    const target = args.shift();
    if (!target) throw new Error("show 需要 id 前缀");
    const row = await catalog.resolve(target);
    if (at || args.length) {
      const spec: ExcerptSpec = at ? { at: atSpec(at), ...shape } : { around: args, ...shape, ...(n === undefined ? {} : { windows: n }) };
      const excerpt = await catalog.excerpt(row.id, spec);
      reportSources(catalog, verbose, io);
      if (json) io.out(JSON.stringify(withResumeCommand(excerpt), null, 2));
      else printExcerpt(excerpt, io);
      return 0;
    }
    const transcript = await catalog.detail(row.id);
    reportSources(catalog, verbose, io);
    if (json) io.out(JSON.stringify(withResumeCommand(transcript), null, 2));
    else {
      printEntry(transcript, io);
      transcript.messages.forEach((message) => io.out(`[${message.role}] ${message.text}\n`));
    }
    return 0;
  }
  if (command === "star" && args.length) {
    const row = await catalog.resolve(args[0]!); const note = args.slice(1).join(" ");
    await catalog.updateMark(row.id, { star: true, ...(note ? { note } : {}) });
    io.out(`★ ${row.id}${note ? `  (${note})` : ""}`); return 0;
  }
  if (command === "unstar" && args.length) { io.out(`已取消 ${await catalog.unstar(args[0]!)}`); return 0; }
  if (command === "stars") {
    const stars = await catalog.listStars();
    if (!stars.length) io.out("还没有标记任何 session（sessions star <id前缀> [备注]）");
    else stars.forEach((star) => io.out(`★ ${star.id}  [${star.added}]  ${star.note}`));
    return 0;
  }
  if (command === "dash") {
    const { startDashboard, stopDashboard } = await import("./lifecycle.ts");
    if (args.includes("--stop")) io.out(await stopDashboard() ? "dashboard 已停止" : "dashboard 未运行");
    else io.out((await startDashboard({ open: !args.includes("--no-open") })).url);
    return 0;
  }
  io.err(HELP); return 1;
}

export async function main(argv = process.argv.slice(2), options: { html?: string; assets?: Record<string, { contentType: string; body: string }> } = {}): Promise<number> {
  try {
    const args = [...argv];
    if (!args.length) {
      try { console.log(readFileSync(join(userDataDirectory(home()), "last-active.txt"), "utf8")); }
      catch { console.log("还没有快照（session-tracker 每 5 分钟生成）"); }
      return 0;
    }
    if (args[0] !== "_serve" && args[0] !== "_daemon" && args.some((arg) => arg === "-h" || arg === "--help")) { console.log(HELP); return 0; }
    if (args[0] === "--version") { console.log(`sessions ${packageJson.version}`); return 0; }
    if (args[0] === "sync") {
      return await runSyncCommand(args.slice(1));
    }
    if (args[0] === "_serve") {
      const { serveResident } = await import("./lifecycle.ts");
      let html = options.html;
      let assets = options.assets;
      if (html === undefined || assets === undefined) {
        try {
          const generated = await import("../build/generated-html.ts");
          if (html === undefined) html = generated.INDEX_HTML;
          if (assets === undefined) assets = generated.EMBEDDED_ASSETS;
        } catch {}
      }
      await serveResident({
        port: Number(internal(args, "--port")),
        nonce: internal(args, "--nonce"),
        stateFile: internal(args, "--state"),
        ...(html === undefined ? {} : { html }),
        ...(assets === undefined ? {} : { assets }),
      });
      return 0;
    }
    if (args[0] === "_daemon") {
      const { SessionCatalog } = await import("./catalog.ts");
      const socketPath = internal(args, "--socket");
      const stamp = internal(args, "--stamp");
      const catalog = new SessionCatalog({ home: home(), syncCooldownMs: 1_000 });
      await serveCliDaemon({
        socketPath,
        stamp,
        onAfterRequest: () => catalog.releaseMemory(),
        onShutdown: () => catalog.close(),
        execute: async (req) => {
          const outLines: string[] = [];
          const errLines: string[] = [];
          try {
            const exitCode = await executeWithCatalog(catalog, req.argv, {
              out: (s) => outLines.push(s),
              err: (s) => errLines.push(s),
              cwd: req.cwd,
              env: req.env,
            });
            return {
              exitCode,
              stdout: outLines.length ? outLines.join("\n") + "\n" : "",
              stderr: errLines.length ? errLines.join("\n") + "\n" : "",
            };
          } catch (error) {
            errLines.push(error instanceof Error ? error.message : "操作失败");
            return {
              exitCode: 1,
              stdout: outLines.length ? outLines.join("\n") + "\n" : "",
              stderr: errLines.join("\n") + "\n",
            };
          }
        },
      });
      return 0;
    }

    const candidate = daemonCandidateCommand(args);
    if (candidate && DAEMON_COMMANDS.has(candidate)) {
      const rpc = await runViaDaemon(home(), {
        argv: args,
        cwd: process.cwd(),
        env: {
          ...(process.env.CLAUDE_CODE_SESSION_ID ? { CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID } : {}),
          ...(process.env.ANTIGRAVITY_CONVERSATION_ID ? { ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID } : {}),
        },
        stamp: binaryStamp(packageJson.version),
      });
      if (rpc) {
        if (rpc.stdout) process.stdout.write(rpc.stdout);
        if (rpc.stderr) process.stderr.write(rpc.stderr);
        return rpc.exitCode;
      }
    }

    const { SessionCatalog } = await import("./catalog.ts");
    const catalog = new SessionCatalog({ home: home() });
    try {
      return await executeWithCatalog(catalog, args, {
        out: (s) => console.log(s),
        err: (s) => console.error(s),
        cwd: process.cwd(),
        env: {
          CLAUDE_CODE_SESSION_ID: process.env.CLAUDE_CODE_SESSION_ID,
          ANTIGRAVITY_CONVERSATION_ID: process.env.ANTIGRAVITY_CONVERSATION_ID,
        },
      });
    } finally {
      catalog.close();
    }
  } catch (error) {
    console.error(error instanceof Error ? error.message : "操作失败");
    return 1;
  }
}

if (import.meta.main) process.exit(await main());
