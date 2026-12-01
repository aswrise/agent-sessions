import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";

export interface LintIssue {
  file: string;
  line: number;
  rule: string;
  message: string;
}

export const LINT_RULES = [
  "no-raw-homedir",
  "no-fts5-contentless-detail-column",
  "no-unquoted-fts5-match",
  "no-hash-import-meta-path",
  "no-unbounded-search-limit",
  "no-unguarded-ime-keydown",
  "no-raw-sqlite-open",
  "no-raw-head-lines-generator",
] as const;

export type LintRule = (typeof LINT_RULES)[number];

const ALLOW_RE = /lint-allow\(([a-z0-9-]+)\):\s*.+\(expires\s+\d{4}-\d{2}-\d{2},\s*approved:\s*[^)]+\)/;

function lineNumberAt(content: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < content.length; i++) {
    if (content.charCodeAt(i) === 10) line++;
  }
  return line;
}

function isAllowed(lines: string[], line: number, rule: LintRule): boolean {
  const candidates = [lines[line - 1] ?? "", lines[line - 2] ?? ""];
  for (const text of candidates) {
    const match = ALLOW_RE.exec(text);
    if (match && match[1] === rule) return true;
  }
  return false;
}

function normalizeRelPath(relPath: string): string {
  return relPath.replace(/\\/g, "/").replace(/^\.\//, "");
}

function findEnclosingFunctionName(lines: string[], lineIndex: number): string {
  for (let i = lineIndex; i >= Math.max(0, lineIndex - 20); i--) {
    const fn = /\bfunction\s+([A-Za-z0-9_]+)\s*\(/.exec(lines[i] ?? "");
    if (fn) return fn[1]!;
  }
  return "";
}

function extractFunctionBody(script: string, fnName: string): { body: string; offset: number } | undefined {
  const re = new RegExp(`\\b(?:async\\s+)?function\\s+${fnName}\\s*\\([^)]*\\)[^{]*\\{`);
  const match = re.exec(script);
  if (!match) return undefined;
  const openBrace = match.index + match[0].length - 1;
  let depth = 0;
  for (let i = openBrace; i < script.length; i++) {
    const ch = script[i];
    if (ch === "{") depth++;
    else if (ch === "}") {
      depth--;
      if (depth === 0) return { body: script.slice(openBrace, i + 1), offset: match.index };
    }
  }
  return undefined;
}

/** Runs all static invariant lint rules against a single source file. */
export function lintFile(relPath: string, content: string): LintIssue[] {
  const file = normalizeRelPath(relPath);
  const lines = content.split("\n");
  const issues: LintIssue[] = [];
  const report = (line: number, rule: LintRule, message: string) => {
    if (!isAllowed(lines, line, rule)) issues.push({ file, line, rule, message });
  };

  // 1. no-raw-homedir: use homeDirectory() in src/paths.ts so Snap SNAP_REAL_HOME works everywhere.
  if (file !== "src/paths.ts") {
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i]!;
      if (/\bfrom\s+["']node:os["']/.test(text) && /\bhomedir\b/.test(text)) {
        report(i + 1, "no-raw-homedir", "Use homeDirectory() from src/paths.ts instead of homedir() from node:os (Snap SNAP_REAL_HOME).");
      }
      if (/\bprocess\.env\.(?:HOME|USERPROFILE)\b/.test(text)) {
        report(i + 1, "no-raw-homedir", "Use homeDirectory() from src/paths.ts instead of reading process.env.HOME/USERPROFILE directly.");
      }
    }
  }

  // 2. no-fts5-contentless-detail-column: content='' + detail=column makes SQLite bm25() always return 0.
  const ftsDetailByTable = new Map<string, string>();
  const ftsTableRe = /CREATE\s+VIRTUAL\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?([A-Za-z0-9_]+)\s+USING\s+fts5\s*\(([\s\S]*?)\)\s*;/gi;
  for (const match of content.matchAll(ftsTableRe)) {
    const table = match[1]!;
    const body = match[2]!;
    const contentless = /\bcontent\s*=\s*(?:''|"")/i.test(body);
    const detailMatch = /\bdetail\s*=\s*(full|column|none)\b/i.exec(body);
    const detail = detailMatch ? detailMatch[1]!.toLowerCase() : "full";
    ftsDetailByTable.set(table, detail);
    if (contentless && detail === "column") {
      report(
        lineNumberAt(content, match.index ?? 0),
        "no-fts5-contentless-detail-column",
        `FTS5 table "${table}" uses content='' with detail=column, which makes SQLite bm25() always return 0. Use detail=full for BM25F tables, or detail=none for presence-only tables without bm25().`,
      );
    }
  }
  const bm25Re = /\bbm25\s*\(\s*([A-Za-z0-9_]+)/gi;
  for (const match of content.matchAll(bm25Re)) {
    const table = match[1]!;
    const detail = ftsDetailByTable.get(table);
    if (detail === "none" || detail === "column") {
      report(
        lineNumberAt(content, match.index ?? 0),
        "no-fts5-contentless-detail-column",
        `bm25(${table}) called on FTS5 table declared with detail=${detail}. Change "${table}" to detail=full or drop bm25().`,
      );
    }
  }

  // 3. no-unquoted-fts5-match: MATCH clauses must use parameterized `MATCH ?` with compileTerm() from src/tokenizer.ts.
  const matchInterpRe = /\bMATCH\s+(?:['"`]\s*)?\$\{/g;
  for (const match of content.matchAll(matchInterpRe)) {
    report(
      lineNumberAt(content, match.index ?? 0),
      "no-unquoted-fts5-match",
      "Never interpolate raw strings into SQLite FTS5 MATCH. Compile terms via compileTerm() in src/tokenizer.ts and bind via parameterized `MATCH ?`.",
    );
  }

  // 4. no-hash-import-meta-path: never read/hash the executable binary at runtime.
  const readMetaPathRe = /\b(?:readFileSync|readFile|Bun\.file)\s*\(\s*(?:import\.meta\.path|process\.execPath)\b/g;
  for (const match of content.matchAll(readMetaPathRe)) {
    report(
      lineNumberAt(content, match.index ?? 0),
      "no-hash-import-meta-path",
      "Do not read or hash import.meta.path / process.execPath at runtime (reads the 90 MB compiled binary and splits dev vs prod index). Bump INDEX_CODE_VERSION in src/catalog.ts instead.",
    );
  }

  // 5. no-unbounded-search-limit: HTTP routes in src/server.ts must never default to MAX_SAFE_INTEGER / Infinity.
  if (file === "src/server.ts") {
    for (let i = 0; i < lines.length; i++) {
      if (/\b(?:Number\.MAX_SAFE_INTEGER|Infinity)\b/.test(lines[i]!)) {
        report(
          i + 1,
          "no-unbounded-search-limit",
          "Do not use Number.MAX_SAFE_INTEGER or Infinity in src/server.ts. Use a bounded page default (e.g. DEFAULT_SEARCH_LIMIT = 50) with offset pagination.",
        );
      }
    }
  }

  // 6. no-unguarded-ime-keydown: text inputs with @keydown / @keydown.enter in src/App.vue must guard IME composition.
  if (file === "src/App.vue") {
    const templateMatch = /<template>([\s\S]*?)<\/template>/.exec(content);
    const scriptMatch = /<script\b[^>]*>([\s\S]*?)<\/script>/.exec(content);
    const template = templateMatch?.[1] ?? "";
    const templateOffset = templateMatch ? templateMatch.index + "<template>".length : 0;
    const script = scriptMatch?.[1] ?? "";
    const scriptOffset = scriptMatch ? scriptMatch.index + scriptMatch[0].indexOf(">") + 1 : 0;

    const checkedHandlers = new Set<string>();
    const inputRe = /<input\b[^>]*>/g;
    for (const match of template.matchAll(inputRe)) {
      const tag = match[0];
      const keydownMatch = /@keydown(?:\.[a-z]+)*\s*=\s*"([^"]+)"/.exec(tag);
      if (!keydownMatch) continue;
      const line = lineNumberAt(content, templateOffset + (match.index ?? 0));
      if (!/@compositionstart\s*=/.test(tag) || !/@compositionend\s*=/.test(tag)) {
        report(
          line,
          "no-unguarded-ime-keydown",
          '<input> with @keydown must also bind @compositionstart="onCompositionStart" and @compositionend="onCompositionEnd" so IME Enter does not submit prematurely.',
        );
      }
      const expr = keydownMatch[1]!.trim();
      const fnMatch = /^([A-Za-z0-9_]+)\s*(?:\(|$)/.exec(expr);
      if (fnMatch) {
        const fnName = fnMatch[1]!;
        if (!checkedHandlers.has(fnName)) {
          checkedHandlers.add(fnName);
          const fnInfo = extractFunctionBody(script, fnName);
          if (fnInfo && !/\bisImeEvent\s*\(/.test(fnInfo.body)) {
            report(
              lineNumberAt(content, scriptOffset + fnInfo.offset),
              "no-unguarded-ime-keydown",
              `Input keydown handler "${fnName}" must call isImeEvent(event) before acting on Enter/Escape.`,
            );
          }
        }
      }
    }

    const finishEdit = extractFunctionBody(script, "finishEdit");
    if (finishEdit && (!/\bimeComposing\s*=\s*false\b/.test(finishEdit.body) || !/\bimeEndedAt\s*=\s*0\b/.test(finishEdit.body))) {
      report(
        lineNumberAt(content, scriptOffset + finishEdit.offset),
        "no-unguarded-ime-keydown",
        "finishEdit() must reset imeComposing = false and imeEndedAt = 0 so IME state never leaks across inline edits.",
      );
    }
  }

  // 7. no-raw-sqlite-open: outside src/searchIndex.ts, Database opens must be { readonly: true } or inside guarded helpers.
  if (file !== "src/searchIndex.ts") {
    const guardedHelpers = new Set(["openTempWalSnapshot", "openAgyRenameDb"]);
    for (let i = 0; i < lines.length; i++) {
      const text = lines[i]!;
      if (!/\bnew\s+Database\s*\(/.test(text)) continue;
      if (/\breadonly\s*:\s*true\b/.test(text)) continue;
      if (file === "src/catalog.ts" && guardedHelpers.has(findEnclosingFunctionName(lines, i))) continue;
      report(
        i + 1,
        "no-raw-sqlite-open",
        "Source SQLite databases must stay read-only: pass { readonly: true } to new Database(...), or use openTempWalSnapshot() in src/catalog.ts.",
      );
    }
  }

  // 8. no-raw-head-lines-generator: never call readHeadLines(...).next() outside withHeadLines().
  for (let i = 0; i < lines.length; i++) {
    const text = lines[i]!;
    if (/\breadHeadLines\s*\(/.test(text)) {
      report(
        i + 1,
        "no-raw-head-lines-generator",
        "Do not call raw readHeadLines() generators (unclosed .next() leaks file descriptors). Use withHeadLines() or headLine() in src/catalog.ts.",
      );
    }
  }

  return issues;
}

function collectSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) out.push(...collectSourceFiles(full));
    else if (full.endsWith(".ts") || full.endsWith(".vue")) out.push(full);
  }
  return out.sort();
}

export function lintRepo(rootDir: string): { files: number; issues: LintIssue[] } {
  const srcDir = join(rootDir, "src");
  const files = collectSourceFiles(srcDir);
  const issues: LintIssue[] = [];
  for (const full of files) {
    const rel = normalizeRelPath(relative(rootDir, full));
    issues.push(...lintFile(rel, readFileSync(full, "utf8")));
  }
  return { files: files.length, issues };
}

if (import.meta.main) {
  const rootDir = resolve(import.meta.dir, "..");
  const { files, issues } = lintRepo(rootDir);
  if (issues.length) {
    for (const issue of issues) {
      console.error(`${issue.file}:${issue.line} [${issue.rule}] ${issue.message}`);
    }
    process.exit(1);
  }
  console.log(`lint ok (${files} files, ${LINT_RULES.length} rules)`);
}
