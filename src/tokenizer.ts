export interface TokenizeOptions {
  /** Cap occurrences per unique token in this field; 0 or omitted means unlimited. */
  maxFreq?: number;
  /** Drop single tokens longer than this (base64/minified blobs); default 64. */
  maxTokenLen?: number;
  /** Cap total unique tokens emitted for this field (used by storage budget guardrail). */
  maxUnique?: number;
}

export interface CompiledTerm {
  raw: string;
  lower: string;
  /** FTS5 MATCH expression, or null when the term must use literal scanning. */
  ftsQuery: string | null;
  /** True for 0-token punctuation, single CJK character, or tokens > MAX_TOKEN_LEN. */
  needsLiteralScan: boolean;
}

export const MAX_TOKEN_LEN = 64;

const RUN_RE = /[\u4e00-\u9fff]+|[A-Za-z0-9]+/g;
const SINGLE_CJK_RE = /^[\u4e00-\u9fff]$/;
const PURE_ALNUM_RE = /^[A-Za-z0-9]+$/;

function splitCamel(segment: string): string[] {
  const split = segment
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(" ");
  return split.length > 1 ? split.filter((word) => word.length >= 2) : [];
}

export interface StreamTokenizer {
  feed(text: string): void;
  finish(): string;
}

/**
 * Incremental tokenizer for SQLite FTS5 `unicode61` that processes text chunk-by-chunk
 * without concatenating an entire session's raw text into one string.
 */
export function createTokenizer(opts: TokenizeOptions = {}): StreamTokenizer {
  const maxFreq = opts.maxFreq ?? 0;
  const maxTokenLen = opts.maxTokenLen ?? MAX_TOKEN_LEN;
  const maxUnique = opts.maxUnique ?? 0;
  const out: string[] = [];
  const freq = maxFreq > 0 || maxUnique > 0 ? new Map<string, number>() : null;

  const emit = (token: string) => {
    if (!token || token.length > maxTokenLen) return;
    if (freq) {
      const seen = freq.get(token);
      if (seen === undefined) {
        if (maxUnique > 0 && freq.size >= maxUnique) return;
        freq.set(token, 1);
      } else {
        if (maxFreq > 0 && seen >= maxFreq) return;
        freq.set(token, seen + 1);
      }
    }
    out.push(token);
  };

  return {
    feed(text: string): void {
      if (!text) return;
      if (maxUnique > 0 && freq && freq.size >= maxUnique && maxFreq === 1) return;
      const matches = text.match(RUN_RE);
      if (!matches) return;
      for (const run of matches) {
        if (run.charCodeAt(0) >= 0x4e00) {
          if (run.length === 1) {
            emit(run);
            continue;
          }
          for (let i = 0; i < run.length - 1; i++) emit(run.slice(i, i + 2));
        } else {
          const lower = run.toLowerCase();
          emit(lower);
          for (const word of splitCamel(run)) {
            if (word !== lower) emit(word);
          }
        }
      }
    },
    finish(): string {
      return out.join(" ");
    },
  };
}

/**
 * Pre-tokenizes mixed CJK + code text for SQLite FTS5 `unicode61`:
 * - CJK runs: overlapping 2-grams (single char kept as-is)
 * - ASCII/code runs: lowercased full token + camelCase subwords (>= 2 chars)
 * All emitted tokens contain only `[a-z0-9\u4e00-\u9fff]+`.
 */
export function tokenizeText(text: string, opts: TokenizeOptions = {}): string {
  if (!text) return "";
  const tok = createTokenizer(opts);
  tok.feed(text);
  return tok.finish();
}

/**
 * Compiles one search term into an FTS5 MATCH expression.
 * Tokens are double-quoted so FTS5 operators (AND/OR/NOT/NEAR) stay literal.
 * Multi-token terms join with AND (Top-K literal verification enforces exact phrase/substring).
 */
export function compileTerm(rawTerm: string): CompiledTerm {
  const raw = rawTerm.trim();
  const lower = raw.toLowerCase();
  if (!raw) return { raw, lower, ftsQuery: null, needsLiteralScan: false };
  if (SINGLE_CJK_RE.test(raw)) return { raw, lower, ftsQuery: null, needsLiteralScan: true };

  const runs = raw.match(RUN_RE);
  if (!runs || !runs.length) return { raw, lower, ftsQuery: null, needsLiteralScan: true };

  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const run of runs) {
    if (run.charCodeAt(0) >= 0x4e00) {
      if (run.length === 1) {
        // A 1-char CJK run mixed into a longer query cannot match inside a 2-gram CJK word.
        return { raw, lower, ftsQuery: null, needsLiteralScan: true };
      }
      for (let i = 0; i < run.length - 1; i++) {
        const bg = run.slice(i, i + 2);
        if (!seen.has(bg)) { seen.add(bg); tokens.push(bg); }
      }
    } else {
      if (run.length > MAX_TOKEN_LEN) return { raw, lower, ftsQuery: null, needsLiteralScan: true };
      const tok = run.toLowerCase();
      if (!seen.has(tok)) { seen.add(tok); tokens.push(tok); }
    }
  }
  if (!tokens.length) return { raw, lower, ftsQuery: null, needsLiteralScan: true };

  // Single ASCII alphanumeric token >= 3 chars gets prefix wildcard ("launch" matches "launchctl").
  if (tokens.length === 1 && PURE_ALNUM_RE.test(raw) && tokens[0]!.length >= 3) {
    return { raw, lower, ftsQuery: `"${tokens[0]}"*`, needsLiteralScan: false };
  }
  return {
    raw,
    lower,
    ftsQuery: tokens.map((tok) => `"${tok}"`).join(" AND "),
    needsLiteralScan: false,
  };
}
