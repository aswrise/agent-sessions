import type { TranscriptMessage } from "./contracts.ts";

export interface SystemPromptMeta {
  kind: "teammate" | "task" | "compaction" | "command" | "system";
  label: string;
}

export interface RenderedMessage {
  index: number;
  role: "user" | "assistant";
  text: string;
  html: string;
  systemPrompt?: SystemPromptMeta;
}

export interface TranscriptTurn {
  number: number;
  anchorId: string;
  outlineText: string;
  searchText: string;
  isSystemPrompt: boolean;
  user: RenderedMessage | null;
  progress: RenderedMessage[];
  replies: RenderedMessage[];
}

export const COPY_CODE_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="5.4" y="5.4" width="8.2" height="8.2" rx="1.6"/><path d="M10.6 5.4V3.9a1.6 1.6 0 0 0-1.6-1.6H3.9a1.6 1.6 0 0 0-1.6 1.6V9a1.6 1.6 0 0 0 1.6 1.6h1.5"/></svg>';

export const CHECK_CODE_ICON_SVG =
  '<svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true"><path d="m3.4 8.4 3 3 6.2-6.6"/></svg>';

const MAX_PROGRESS_LENGTH = 180;

const MERMAID_HEADER_RE = /^(?:flowchart|graph)\s+(?:TB|TD|BT|RL|LR)\b|^sequenceDiagram\b|^stateDiagram(?:-v2)?\b|^classDiagram\b|^erDiagram\b/i;

function decodeHtmlEntitiesForDetect(raw: string): string {
  return raw
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'");
}

function isMermaidBlock(attrs: string, innerHtml: string): boolean {
  if (/\blanguage-mermaid\b/i.test(attrs)) return true;
  if (/\blanguage-[a-z0-9_-]+\b/i.test(attrs)) return false;
  const firstLine = decodeHtmlEntitiesForDetect(innerHtml).trimStart().split(/\r?\n/, 1)[0]?.trim() ?? "";
  return MERMAID_HEADER_RE.test(firstLine);
}

export function enhanceMarkdownHtml(rawHtml: string): string {
  const withTables = rawHtml
    .replace(/<table>/g, '<div class="md-table-wrap"><table>')
    .replace(/<\/table>/g, "</table></div>");
  return withTables.replace(
    /<pre><code([^>]*)>([\s\S]*?)<\/code><\/pre>/g,
    (_match, attrs: string, inner: string) => {
      if (isMermaidBlock(attrs, inner)) {
        return (
          `<div class="code-block mermaid-block" data-mermaid-state="pending">` +
          `<div class="mermaid-toolbar">` +
          `<button type="button" class="mermaid-toggle" data-mermaid-toggle aria-pressed="false" title="切换源码与图表">源码</button>` +
          `<button type="button" class="code-copy" data-copy-code title="复制代码" aria-label="复制代码">${COPY_CODE_ICON_SVG}</button>` +
          `</div>` +
          `<div class="mermaid-stage" aria-label="Mermaid 图表"></div>` +
          `<pre><code${attrs}>${inner}</code></pre></div>`
        );
      }
      return `<div class="code-block"><button type="button" class="code-copy" data-copy-code title="复制代码" aria-label="复制代码">${COPY_CODE_ICON_SVG}</button><pre><code${attrs}>${inner}</code></pre></div>`;
    },
  );
}

function collapsePreview(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

function truncateText(text: string, maxChars: number): string {
  const clean = collapsePreview(text);
  return clean.length > maxChars ? `${clean.slice(0, maxChars - 1)}…` : clean;
}

function extractXmlTag(text: string, tag: string): string {
  const match = new RegExp(`<${tag}\\b[^>]*>([\\s\\S]*?)<\\/${tag}>`, "i").exec(text);
  return match?.[1] ? collapsePreview(match[1]) : "";
}

function extractAttr(text: string, attr: string): string {
  const match = new RegExp(`\\b${attr}="([^"]+)"`, "i").exec(text);
  return match?.[1] ? collapsePreview(match[1]) : "";
}

function shortAgentId(id: string): string {
  return /^[a-f0-9-]{14,}$/i.test(id) ? id.slice(0, 8) : id;
}

export function classifySystemPrompt(text: string): SystemPromptMeta | undefined {
  const trimmed = text.trimStart();
  if (!trimmed) return undefined;

  if (
    /^(?:Another Claude session sent a message:\s*)?<(?:teammate-message|agent-message|subagent_notification)\b/i.test(trimmed) ||
    /^Another Claude session sent a message:/i.test(trimmed) ||
    /^\[Message\]\s+timestamp=/i.test(trimmed)
  ) {
    const sender = shortAgentId(
      extractAttr(trimmed, "teammate_id") ||
      extractAttr(trimmed, "from") ||
      (/\bsender=([^\s]+)/i.exec(trimmed)?.[1] ?? ""),
    );
    const summary = extractAttr(trimmed, "summary");
    const isIdle = /"type"\s*:\s*"idle_notification"/i.test(trimmed);
    const detail = summary ? truncateText(summary, 52) : isIdle ? "空闲通知" : "";
    const parts = ["协同消息"];
    if (sender) parts.push(sender);
    const head = parts.join(" · ");
    return { kind: "teammate", label: detail ? `${head}：${detail}` : head };
  }

  if (/^<task-notification\b/i.test(trimmed)) {
    const summary = extractXmlTag(trimmed, "summary");
    const status = extractXmlTag(trimmed, "status");
    const detail = summary ? truncateText(summary, 56) : status;
    return { kind: "task", label: detail ? `任务通知 · ${detail}` : "任务通知" };
  }

  if (/^This session is being continued from a previous conversation\b/i.test(trimmed)) {
    return { kind: "compaction", label: "上下文压缩摘要" };
  }

  const skillMatch = /^Base directory for this skill:\s*([^\n]+)/i.exec(trimmed);
  if (skillMatch?.[1]) {
    const folder = skillMatch[1].trim().replace(/[\\/]+$/, "").split(/[\\/]/).at(-1) ?? "";
    return { kind: "command", label: folder ? `技能加载 · ${folder}` : "技能加载" };
  }

  if (/^<command-(?:name|message)\b/i.test(trimmed)) {
    const name = extractXmlTag(trimmed, "command-name") || extractXmlTag(trimmed, "command-message");
    return { kind: "command", label: name ? `命令 · ${truncateText(name, 48)}` : "命令" };
  }

  if (/^<local-command-stdout\b/i.test(trimmed)) {
    const out = extractXmlTag(trimmed, "local-command-stdout");
    return { kind: "command", label: out ? `命令输出 · ${truncateText(out, 48)}` : "命令输出" };
  }

  if (/^<local-command-caveat\b/i.test(trimmed)) {
    return { kind: "system", label: "系统提示" };
  }

  if (/^<system-reminder\b/i.test(trimmed)) {
    return { kind: "system", label: "系统提醒" };
  }

  return undefined;
}

function isShortProgressMessage(message: RenderedMessage): boolean {
  return (
    message.text.length <= MAX_PROGRESS_LENGTH &&
    !message.html.includes("<table>") &&
    !message.html.includes("<pre>") &&
    !message.html.includes("math-block")
  );
}

interface RawTurn {
  user: RenderedMessage | null;
  assistants: RenderedMessage[];
}

export function groupTranscriptTurns(
  messages: readonly TranscriptMessage[],
  renderHtml: (text: string) => string,
): TranscriptTurn[] {
  const rawTurns: RawTurn[] = [];
  let current: RawTurn | undefined;

  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]!;
    const systemPrompt = message.role === "user" ? classifySystemPrompt(message.text) : undefined;
    const rendered: RenderedMessage = {
      index,
      role: message.role,
      text: message.text,
      html: renderHtml(message.text),
      ...(systemPrompt ? { systemPrompt } : {}),
    };
    if (message.role === "user") {
      current = { user: rendered, assistants: [] };
      rawTurns.push(current);
    } else {
      if (!current) {
        current = { user: null, assistants: [] };
        rawTurns.push(current);
      }
      current.assistants.push(rendered);
    }
  }

  return rawTurns.map((raw, idx) => {
    const number = idx + 1;
    const progress: RenderedMessage[] = [];
    const replies: RenderedMessage[] = [];
    const count = raw.assistants.length;
    let takingLeadingProgress = count > 1;

    for (let i = 0; i < count; i++) {
      const assistant = raw.assistants[i]!;
      if (takingLeadingProgress && i < count - 1 && isShortProgressMessage(assistant)) {
        progress.push(assistant);
      } else {
        takingLeadingProgress = false;
        replies.push(assistant);
      }
    }

    const outlineSource = raw.user?.systemPrompt?.label ?? raw.user?.text ?? raw.assistants[0]?.text ?? "";
    const searchParts: string[] = [];
    if (raw.user) searchParts.push(raw.user.text);
    for (const assistant of raw.assistants) searchParts.push(assistant.text);

    return {
      number,
      anchorId: `turn-${number}`,
      outlineText: collapsePreview(outlineSource),
      searchText: searchParts.join(" ").toLowerCase(),
      isSystemPrompt: Boolean(raw.user?.systemPrompt),
      user: raw.user,
      progress,
      replies,
    };
  });
}
