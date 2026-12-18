import type MarkdownIt from "markdown-it";

const MAX_CACHE_ENTRIES = 256;
const mathCache = new Map<string, string>();
let loaderPromise: Promise<typeof import("katex")> | null = null;

function loadKatex(): Promise<typeof import("katex")> {
  if (!loaderPromise) {
    loaderPromise = import("katex");
  }
  return loaderPromise;
}

export function clearMathCache(): void {
  mathCache.clear();
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

function isEscaped(src: string, pos: number): boolean {
  let backslashes = 0;
  for (let i = pos - 1; i >= 0 && src.charCodeAt(i) === 0x5c; i--) {
    backslashes++;
  }
  return (backslashes & 1) === 1;
}

function isAsciiSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function findUnescapedDelimiter(src: string, from: number, max: number, delim: string): number {
  let idx = src.indexOf(delim, from);
  while (idx !== -1 && idx + delim.length <= max) {
    if (!isEscaped(src, idx)) return idx;
    idx = src.indexOf(delim, idx + 1);
  }
  return -1;
}

/**
 * Registers block (`\[...\]`, `$$...$$`) and inline (`\(...\)`, `\[...\]`, `$$...$$`, `$...$`)
 * math rules before markdown-it's heading, escape, and emphasis rules so LaTeX syntax
 * (such as standalone `=` lines inside `\[...\]`) is never mangled by Markdown parsing.
 */
export function markdownItMath(md: MarkdownIt): void {
  md.block.ruler.before(
    "fence",
    "math_block",
    (state, startLine, endLine, silent) => {
      if (state.sCount[startLine]! - state.blkIndent >= 4) return false;

      const startPos = state.bMarks[startLine]! + state.tShift[startLine]!;
      const startMax = state.eMarks[startLine]!;
      if (startPos + 2 > startMax) return false;

      const c0 = state.src.charCodeAt(startPos);
      const c1 = state.src.charCodeAt(startPos + 1);
      let closeDelim: string;
      if (c0 === 0x5c && c1 === 0x5b) {
        closeDelim = "\\]";
      } else if (c0 === 0x24 && c1 === 0x24) {
        closeDelim = "$$";
      } else {
        return false;
      }

      const firstRest = state.src.slice(startPos + 2, startMax);
      const sameLineClose = findUnescapedDelimiter(firstRest, 0, firstRest.length, closeDelim);
      if (sameLineClose !== -1) {
        const trailing = firstRest.slice(sameLineClose + 2).trim();
        if (trailing.length > 0) return false;
        const content = firstRest.slice(0, sameLineClose).trim();
        if (!content) return false;
        if (silent) return true;
        const token = state.push("math_block", "div", 0);
        token.block = true;
        token.content = content;
        token.map = [startLine, startLine + 1];
        state.line = startLine + 1;
        return true;
      }

      let nextLine = startLine + 1;
      let foundLine = -1;
      let closingPrefix = "";
      for (; nextLine < endLine; nextLine++) {
        const lineStart = state.bMarks[nextLine]! + state.tShift[nextLine]!;
        const lineEnd = state.eMarks[nextLine]!;
        const lineText = state.src.slice(lineStart, lineEnd);
        const closeIdx = findUnescapedDelimiter(lineText, 0, lineText.length, closeDelim);
        if (closeIdx !== -1 && lineText.slice(closeIdx + 2).trim().length === 0) {
          foundLine = nextLine;
          closingPrefix = lineText.slice(0, closeIdx);
          break;
        }
      }

      if (foundLine === -1) return false;

      const parts: string[] = [];
      if (firstRest.trim().length > 0) parts.push(firstRest);
      for (let line = startLine + 1; line < foundLine; line++) {
        const lineStart = state.bMarks[line]!;
        const lineEnd = state.eMarks[line]!;
        parts.push(state.src.slice(lineStart, lineEnd));
      }
      if (closingPrefix.trim().length > 0) parts.push(closingPrefix);

      const content = parts.join("\n").trim();
      if (!content) return false;
      if (silent) return true;

      const token = state.push("math_block", "div", 0);
      token.block = true;
      token.content = content;
      token.map = [startLine, foundLine + 1];
      state.line = foundLine + 1;
      return true;
    },
    { alt: ["paragraph", "reference", "blockquote", "list"] },
  );

  md.inline.ruler.before("escape", "math_inline", (state, silent) => {
    const pos = state.pos;
    const max = state.posMax;
    const src = state.src;
    if (pos + 2 > max) return false;

    const c0 = src.charCodeAt(pos);
    const c1 = src.charCodeAt(pos + 1);

    // \( ... \) or \[ ... \]
    if (c0 === 0x5c && (c1 === 0x28 || c1 === 0x5b)) {
      const displayMode = c1 === 0x5b;
      const closeDelim = displayMode ? "\\]" : "\\)";
      const closePos = findUnescapedDelimiter(src, pos + 2, max, closeDelim);
      if (closePos === -1) return false;
      const content = src.slice(pos + 2, closePos).trim();
      if (!content) return false;
      if (!silent) {
        const token = state.push("math_inline", "span", 0);
        token.content = content;
        token.meta = { displayMode };
      }
      state.pos = closePos + 2;
      return true;
    }

    // $$ ... $$
    if (c0 === 0x24 && c1 === 0x24) {
      const closePos = findUnescapedDelimiter(src, pos + 2, max, "$$");
      if (closePos === -1) return false;
      const content = src.slice(pos + 2, closePos).trim();
      if (!content) return false;
      if (!silent) {
        const token = state.push("math_inline", "span", 0);
        token.content = content;
        token.meta = { displayMode: true };
      }
      state.pos = closePos + 2;
      return true;
    }

    // Strict inline $ ... $ (avoids currency like $100 or $5 - $10)
    if (c0 === 0x24) {
      if (pos + 2 >= max) return false;
      if (isAsciiSpace(c1) || c1 === 0x24) return false;
      let scan = pos + 1;
      let closePos = -1;
      while (scan < max) {
        const ch = src.charCodeAt(scan);
        if (ch === 0x0a) return false;
        if (ch === 0x24 && !isEscaped(src, scan)) {
          if (scan + 1 < max && (src.charCodeAt(scan + 1) === 0x24 || isAsciiDigit(src.charCodeAt(scan + 1)))) {
            return false;
          }
          if (!isAsciiSpace(src.charCodeAt(scan - 1))) {
            closePos = scan;
            break;
          }
        }
        scan++;
      }
      if (closePos === -1) return false;
      const content = src.slice(pos + 1, closePos).trim();
      if (!content) return false;
      if (!silent) {
        const token = state.push("math_inline", "span", 0);
        token.content = content;
        token.meta = { displayMode: false };
      }
      state.pos = closePos + 1;
      return true;
    }

    return false;
  });

  md.renderer.rules.math_block = (tokens, idx) => {
    const tex = tokens[idx]!.content;
    return `<div class="math-block" data-math-state="pending" data-math-display="1"><span class="math-stage"></span><code class="math-source">${escapeHtml(tex)}</code></div>\n`;
  };

  md.renderer.rules.math_inline = (tokens, idx) => {
    const token = tokens[idx]!;
    const displayMode = Boolean((token.meta as { displayMode?: boolean } | undefined)?.displayMode);
    return `<span class="math-inline${displayMode ? " math-inline-display" : ""}" data-math-state="pending" data-math-display="${displayMode ? "1" : "0"}"><span class="math-stage"></span><code class="math-source">${escapeHtml(token.content)}</code></span>`;
  };
}

/**
 * Lazily loads KaTeX on first math formula and renders native MathML (`output: "mathml"`)
 * so zero webfont files or external stylesheets are required and non-math sessions pay 0 cost.
 */
export async function renderMathHtml(tex: string, displayMode: boolean): Promise<string | null> {
  const source = tex.trim();
  if (!source) return null;

  const key = `${displayMode ? "1" : "0"}\0${source}`;
  const cached = mathCache.get(key);
  if (cached !== undefined) {
    mathCache.delete(key);
    mathCache.set(key, cached);
    return cached;
  }

  try {
    const mod = await loadKatex();
    const katex = mod.default ?? mod;
    const html = katex.renderToString(source, {
      displayMode,
      output: "mathml",
      throwOnError: true,
      strict: "ignore",
      trust: false,
    });
    if (!html || !html.includes("<math")) return null;
    if (mathCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = mathCache.keys().next().value;
      if (oldest !== undefined) mathCache.delete(oldest);
    }
    mathCache.set(key, html);
    return html;
  } catch {
    return null;
  }
}
