<script setup lang="ts">
import MarkdownIt from "markdown-it";
import { computed, nextTick, onBeforeUnmount, onMounted, ref, watch } from "vue";
import { markdownItMath, renderMathHtml } from "./math.ts";
import { renderMermaidSvg } from "./mermaid.ts";
import { compareModels, shortModel } from "./models.ts";
import { sourceCopy } from "./sourceCopy.ts";
import {
  CHECK_CODE_ICON_SVG,
  COPY_CODE_ICON_SVG,
  enhanceMarkdownHtml,
  groupTranscriptTurns,
} from "./transcript.ts";
import {
  isTool,
  parseDashboardSettings,
  type DashboardSettings,
  parseSearchEnvelope,
  parseSessionsEnvelope,
  parseTranscriptView,
  STATUSES,
  toolLabel,
  type SessionStatus,
  type SourceDiagnostic,
  type SessionView,
  type Tool,
  type TranscriptView,
} from "./contracts.ts";

type Tab = "" | Tool | "__star__" | "__arch__";
type SearchMode = "normal" | "deep";
type SortKey = keyof Pick<SessionView, "starred" | "mtime" | "model" | "name" | "size_kb" | "cwd">;
type MenuItem = { value: string; label: string };
type MenuState = {
  key: string;
  anchor: HTMLElement;
  items: MenuItem[];
  value: string;
  select: (value: string) => void | Promise<void>;
  style: Record<string, string>;
};
type Editing = { id: string; field: "name" | "star_note" };
type PreviewState =
  | { key: string; kind: "text"; text: string; anchor: HTMLElement; style: Record<string, string> }
  | { key: string; kind: "transcript"; detail?: TranscriptView; loading: boolean; anchor: HTMLElement; style: Record<string, string> };

const PAGE_SIZE = 100;
const MODEL_CHIP_LIMIT = 20;
const PREVIEW_DELAY_MS = 500;
const PREVIEW_HIDE_DELAY_MS = 150;
const markdown = new MarkdownIt({ breaks: true, html: false, linkify: true });
markdown.use(markdownItMath);
markdown.linkify.set({ fuzzyLink: false });
const baseValidateLink = markdown.validateLink.bind(markdown);
markdown.validateLink = (url: string) => baseValidateLink(url) || /^file:\/\/(?:localhost)?\//i.test(url.trim());
const statusMeta: Record<SessionStatus, { label: string; color: string }> = {
  "": { label: "无", color: "var(--ash)" },
  todo: { label: "todo", color: "var(--fog)" },
  "in progress": { label: "progress", color: "#78b8ff" },
  review: { label: "review", color: "#c6a4ff" },
  blocked: { label: "blocked", color: "#ff8d8d" },
  done: { label: "done", color: "#6fd49b" },
  archived: { label: "archived", color: "var(--ash)" },
};
const statusItems = STATUSES.map((value) => ({ value, label: value || "无" }));

const rows = ref<SessionView[]>([]);
const generatedAt = ref("");
const home = ref("");
const loading = ref(true);
const refreshing = ref(false);
const diagnostics = ref<SourceDiagnostic[]>([]);
const hasSourceErrors = computed(() => diagnostics.value.some((item) => item.level === "error"));
const copyGroups = computed(() => {
  const groups = new Map<string, SessionView[]>();
  for (const row of rows.value) {
    const key = JSON.stringify([row.tool, row.session_id ?? row.id]);
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  return groups;
});
const copies = (row: SessionView) => copyGroups.value.get(JSON.stringify([row.tool, row.session_id ?? row.id])) ?? [];
const error = ref("");
const notice = ref("");
const tab = ref<Tab>("");
const keyword = ref("");
const effectiveKeyword = ref("");
const searchMode = ref<SearchMode>("normal");
const deepSearching = ref(false);
const deepLoadingMore = ref(false);
const deepSearched = ref(false);
const deepTotal = ref(0);
const deepLoadedCount = ref(0);
const deepIds = ref(new Set<string>());
const deepOrder = ref(new Map<string, number>());
const deepSnippets = ref(new Map<string, string>());
const hasMoreDeep = computed(() => searchMode.value === "deep" && deepSearched.value && deepLoadedCount.value < deepTotal.value);
const path = ref("");
const model = ref("");
const modelExpanded = ref(false);
const status = ref<SessionStatus>("");
const updatedFrom = ref("");
const updatedTo = ref("");
const createdFrom = ref("");
const createdTo = ref("");
const sizeMin = ref("");
const sizeMax = ref("");
const advanced = ref(false);
const sortKey = ref<SortKey | "">("");
const sortAscending = ref(false);
const page = ref(1);
const pending = ref(new Set<string>());
const copiedPathId = ref("");
const detail = ref<TranscriptView>();
const detailLoading = ref(false);
const DEFAULT_DETAIL_WIDTH = 880;
const MIN_DETAIL_WIDTH = 560;
const MAX_DETAIL_WIDTH = 1600;

function savedDetailWidth(): number {
  const raw = Number(localStorage.getItem("detail_content_width"));
  return Number.isFinite(raw) && raw >= MIN_DETAIL_WIDTH && raw <= MAX_DETAIL_WIDTH
    ? Math.round(raw)
    : DEFAULT_DETAIL_WIDTH;
}

const detailFilter = ref("");
const detailRailCollapsed = ref(localStorage.getItem("detail_rail_collapsed") === "1");
const detailContentWidth = ref(savedDetailWidth());
const resizingDetail = ref(false);
const activeTurnId = ref("");
const expandedProgress = ref(new Set<number>());
const expandedSystemPrompts = ref(new Set<number>());
const detailTurns = computed(() =>
  detail.value
    ? groupTranscriptTurns(detail.value.messages, (text) => enhanceMarkdownHtml(markdown.render(text)))
    : [],
);
const filteredDetailTurns = computed(() => {
  const q = detailFilter.value.trim().toLowerCase();
  if (!q) return detailTurns.value;
  return detailTurns.value.filter((turn) => turn.searchText.includes(q));
});
const detailShellElement = ref<HTMLElement>();
const detailContentElement = ref<HTMLElement>();
let turnObserver: IntersectionObserver | undefined;
let mermaidObserver: IntersectionObserver | undefined;
let mermaidRenderEpoch = 0;
let mathObserver: IntersectionObserver | undefined;
let mathRenderEpoch = 0;
let stopDetailResizeListeners: (() => void) | undefined;
const codeCopyTimers = new Map<HTMLButtonElement, ReturnType<typeof setTimeout>>();
let detailRequest = 0;

function disconnectMermaidObserver(): void {
  ++mermaidRenderEpoch;
  mermaidObserver?.disconnect();
  mermaidObserver = undefined;
}

async function renderMermaidBlockEl(block: HTMLElement, epoch: number): Promise<void> {
  if (block.dataset.mermaidState !== "pending") return;
  const code = block.querySelector("pre code")?.textContent ?? "";
  const stage = block.querySelector<HTMLElement>(".mermaid-stage");
  if (!stage || !code.trim()) {
    block.dataset.mermaidState = "failed";
    return;
  }
  block.dataset.mermaidState = "rendering";
  const svg = await renderMermaidSvg(code);
  if (epoch !== mermaidRenderEpoch || !block.isConnected) return;
  if (svg) {
    stage.innerHTML = svg;
    block.dataset.mermaidState = "rendered";
  } else {
    block.dataset.mermaidState = "failed";
  }
}

function observeMermaidBlocks(): void {
  disconnectMermaidObserver();
  const root = detailShellElement.value;
  if (!root) return;
  const blocks = [...root.querySelectorAll<HTMLElement>('.mermaid-block[data-mermaid-state="pending"]')];
  if (!blocks.length) return;
  const epoch = mermaidRenderEpoch;
  if (typeof IntersectionObserver !== "function") {
    for (const block of blocks) void renderMermaidBlockEl(block, epoch);
    return;
  }
  mermaidObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const el = entry.target as HTMLElement;
        mermaidObserver?.unobserve(el);
        void renderMermaidBlockEl(el, epoch);
      }
    },
    { rootMargin: "200px 0px" },
  );
  for (const block of blocks) mermaidObserver.observe(block);
}

function disconnectMathObserver(): void {
  ++mathRenderEpoch;
  mathObserver?.disconnect();
  mathObserver = undefined;
}

async function renderMathEl(el: HTMLElement, epoch: number): Promise<void> {
  if (el.dataset.mathState !== "pending") return;
  const tex = el.querySelector(".math-source")?.textContent ?? "";
  const stage = el.querySelector<HTMLElement>(".math-stage");
  if (!stage || !tex.trim()) {
    el.dataset.mathState = "failed";
    return;
  }
  el.dataset.mathState = "rendering";
  const html = await renderMathHtml(tex, el.dataset.mathDisplay === "1");
  if (epoch !== mathRenderEpoch || !el.isConnected) return;
  if (html) {
    stage.innerHTML = html;
    el.dataset.mathState = "rendered";
  } else {
    el.dataset.mathState = "failed";
  }
}

function observeMathBlocks(): void {
  disconnectMathObserver();
  const root = detailShellElement.value;
  if (!root) return;
  const nodes = [...root.querySelectorAll<HTMLElement>('[data-math-state="pending"]')];
  if (!nodes.length) return;
  const epoch = mathRenderEpoch;
  if (typeof IntersectionObserver !== "function") {
    for (const node of nodes) void renderMathEl(node, epoch);
    return;
  }
  mathObserver = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (!entry.isIntersecting) continue;
        const el = entry.target as HTMLElement;
        mathObserver?.unobserve(el);
        void renderMathEl(el, epoch);
      }
    },
    { rootMargin: "200px 0px" },
  );
  for (const node of nodes) mathObserver.observe(node);
}

function disconnectTurnObserver(): void {
  turnObserver?.disconnect();
  turnObserver = undefined;
  disconnectMermaidObserver();
  disconnectMathObserver();
}

function observeDetailTurns(): void {
  disconnectTurnObserver();
  observeMermaidBlocks();
  observeMathBlocks();
  const turns = filteredDetailTurns.value;
  if (!turns.length) {
    activeTurnId.value = "";
    return;
  }
  if (!turns.some((turn) => turn.anchorId === activeTurnId.value)) {
    activeTurnId.value = turns[0]!.anchorId;
  }
  if (typeof IntersectionObserver === "undefined" || !detailShellElement.value) return;
  turnObserver = new IntersectionObserver(
    (entries) => {
      const visible = entries
        .filter((entry) => entry.isIntersecting)
        .sort((a, b) => a.boundingClientRect.top - b.boundingClientRect.top);
      const first = visible[0];
      if (first?.target.id) activeTurnId.value = first.target.id;
    },
    { rootMargin: "-70px 0px -65% 0px", threshold: 0 },
  );
  for (const el of detailShellElement.value.querySelectorAll(".turn-card")) {
    turnObserver.observe(el);
  }
}

watch(filteredDetailTurns, () => {
  void nextTick(observeDetailTurns);
});

function toggleDetailRail(): void {
  const y = window.scrollY;
  detailRailCollapsed.value = !detailRailCollapsed.value;
  localStorage.setItem("detail_rail_collapsed", detailRailCollapsed.value ? "1" : "0");
  void nextTick(() => {
    try { window.scrollTo(0, y); } catch {}
  });
}

function toggleTurnProgress(turnNumber: number): void {
  const next = new Set(expandedProgress.value);
  if (next.has(turnNumber)) next.delete(turnNumber);
  else next.add(turnNumber);
  expandedProgress.value = next;
  void nextTick(() => {
    observeMermaidBlocks();
    observeMathBlocks();
  });
}

function toggleSystemPrompt(turnNumber: number): void {
  const next = new Set(expandedSystemPrompts.value);
  if (next.has(turnNumber)) next.delete(turnNumber);
  else next.add(turnNumber);
  expandedSystemPrompts.value = next;
  void nextTick(() => {
    observeMermaidBlocks();
    observeMathBlocks();
  });
}

function startDetailResize(event: PointerEvent): void {
  event.preventDefault();
  stopDetailResizeListeners?.();
  const contentBox = detailContentElement.value?.getBoundingClientRect();
  const shellBox = detailShellElement.value?.getBoundingClientRect();
  const startX = event.clientX;
  const startWidth = contentBox?.width || detailContentWidth.value;
  const railOpen = !detailRailCollapsed.value && detailTurns.value.length > 0;
  const railAllowance = railOpen ? 328 : 48;
  const viewportWidth = window.innerWidth || MAX_DETAIL_WIDTH + railAllowance;
  const maxAllowed = Math.max(MIN_DETAIL_WIDTH, Math.min(MAX_DETAIL_WIDTH, viewportWidth - railAllowance));
  const isCentered = shellBox ? shellBox.left > 24 : true;
  const factor = isCentered ? 2 : 1;
  resizingDetail.value = true;

  const move = (next: PointerEvent) => {
    const candidate = Math.round(startWidth + (next.clientX - startX) * factor);
    detailContentWidth.value = Math.max(MIN_DETAIL_WIDTH, Math.min(maxAllowed, candidate));
  };
  const cleanup = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    window.removeEventListener("pointercancel", up);
    resizingDetail.value = false;
    stopDetailResizeListeners = undefined;
  };
  const up = () => {
    cleanup();
    localStorage.setItem("detail_content_width", String(detailContentWidth.value));
  };
  stopDetailResizeListeners = cleanup;
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
  window.addEventListener("pointercancel", up);
}

function resetDetailWidth(): void {
  detailContentWidth.value = DEFAULT_DETAIL_WIDTH;
  localStorage.removeItem("detail_content_width");
}

function jumpToTurn(anchorId: string): void {
  activeTurnId.value = anchorId;
  const reducedMotion = typeof matchMedia === "function" && matchMedia("(prefers-reduced-motion: reduce)").matches;
  try {
    document.getElementById(anchorId)?.scrollIntoView?.({ behavior: reducedMotion ? "auto" : "smooth", block: "start" });
  } catch {}
}

async function copyCodeBlock(button: HTMLButtonElement): Promise<void> {
  const code = button.closest(".code-block")?.querySelector("pre code")?.textContent ?? "";
  try {
    await navigator.clipboard.writeText(code);
    clipboardError.value = "";
    const existing = codeCopyTimers.get(button);
    if (existing) clearTimeout(existing);
    button.classList.add("copied");
    button.innerHTML = CHECK_CODE_ICON_SVG;
    const timer = setTimeout(() => {
      button.classList.remove("copied");
      button.innerHTML = COPY_CODE_ICON_SVG;
      codeCopyTimers.delete(button);
    }, 1200);
    codeCopyTimers.set(button, timer);
  } catch {
    clipboardError.value = "复制失败，请允许剪贴板访问后重试";
  }
}

function onDetailContentClick(event: MouseEvent): void {
  const target = event.target;
  if (target instanceof Element) {
    const toggleBtn = target.closest<HTMLButtonElement>("[data-mermaid-toggle]");
    if (toggleBtn) {
      event.preventDefault();
      const block = toggleBtn.closest<HTMLElement>(".mermaid-block");
      if (block) {
        const showSource = block.dataset.mermaidMode !== "source";
        block.dataset.mermaidMode = showSource ? "source" : "";
        toggleBtn.textContent = showSource ? "图表" : "源码";
        toggleBtn.setAttribute("aria-pressed", showSource ? "true" : "false");
      }
      return;
    }
    const copyBtn = target.closest<HTMLButtonElement>("[data-copy-code]");
    if (copyBtn) {
      event.preventDefault();
      void copyCodeBlock(copyBtn);
      return;
    }
  }
  void previewLocalLink(event);
}
type FilePreview = { path: string; extension: string; content: string };
const filePreview = ref<FilePreview>();
const filePreviewLoading = ref(false);
const filePreviewError = ref("");
const filePreviewOpen = ref(false);
let filePreviewRequest = 0;

async function previewLocalLink(event: MouseEvent, sessionId = detail.value?.id): Promise<void> {
  const target = event.target;
  if (!(target instanceof Element) || !sessionId || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  const link = target.closest("a");
  const href = link?.getAttribute("href") ?? "";
  const isFileUrl = /^file:\/\/(?:localhost)?\//i.test(href);
  if (!href || (!isFileUrl && /^(?:[a-z][a-z0-9+.-]*:|\/\/|#)/i.test(href))
    || !/\.(?:md|markdown|txt|sql|html?|jsonl?|xml|ya?ml|toml|csv|log|sh|py|jsx?|tsx?|vue|css|java|properties)(?::\d+(?::\d+)?)?(?:#.*)?$/i.test(href)) return;
  event.preventDefault();
  if (preview.value) hidePreview();
  const request = ++filePreviewRequest;
  filePreviewOpen.value = true;
  filePreview.value = undefined;
  filePreviewError.value = "";
  filePreviewLoading.value = true;
  try {
    const params = new URLSearchParams({ id: sessionId, href });
    const response = await fetch(`/api/file-preview?${params}`);
    const result: unknown = await response.json();
    if (request !== filePreviewRequest) return;
    if (!response.ok) {
      filePreviewError.value = typeof result === "object" && result !== null && "error" in result && typeof result.error === "string" ? result.error : "加载失败";
    } else if (typeof result === "object" && result !== null && "path" in result && typeof result.path === "string"
      && "extension" in result && typeof result.extension === "string" && "content" in result && typeof result.content === "string") {
      filePreview.value = { path: result.path, extension: result.extension, content: result.content };
    } else filePreviewError.value = "文件预览响应无效";
  } catch {
    if (request === filePreviewRequest) filePreviewError.value = "加载失败";
  } finally {
    if (request === filePreviewRequest) filePreviewLoading.value = false;
  }
}

function htmlPreview(content: string): string {
  return `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; img-src data:">${content}`;
}

function closeFilePreview(): void {
  filePreviewRequest++;
  filePreviewOpen.value = false;
}

const detailError = ref("");
const editing = ref<Editing>();
const editValue = ref("");
const menu = ref<MenuState>();
const menuElement = ref<HTMLElement>();
const preview = ref<PreviewState>();
const previewElement = ref<HTMLElement>();
const previewCache = new Map<string, TranscriptView>();
const previewRequests = new Map<string, Promise<TranscriptView>>();
let transcriptRevision = 0;
let searchTimer: ReturnType<typeof setTimeout> | undefined;
let deepSearchRequest = 0;
let toastTimer: ReturnType<typeof setTimeout> | undefined;
let copiedPathTimer: ReturnType<typeof setTimeout> | undefined;
let previewShowTimer: ReturnType<typeof setTimeout> | undefined;
let previewHideTimer: ReturnType<typeof setTimeout> | undefined;

function savedWidths(): number[] {
  try {
    const value: unknown = JSON.parse(localStorage.getItem("colw7") ?? "");
    if (Array.isArray(value)) return value.map((width) => typeof width === "number" && Number.isFinite(width) && width >= 36 ? width : 0);
  } catch {}
  return [];
}
const widths = ref(savedWidths());

function initialTheme(): "dark" | "light" {
  const saved = localStorage.getItem("theme");
  if (saved === "dark" || saved === "light") return saved;
  return typeof matchMedia === "function" && matchMedia("(prefers-color-scheme: light)").matches ? "light" : "dark";
}
const theme = ref<"dark" | "light">(initialTheme());
const compact = ref(localStorage.getItem("compact") === "1");
const settings = ref<DashboardSettings | null>(null);
const claudeResumeCutoff = ref("");
const resumeSettingsOpen = ref(false);
const settingsBusy = ref<"" | "loading" | "saving">("");
const settingsError = ref("");
const settingsSaved = ref(false);
const clipboardError = ref("");
let settingsRevision = 0;
const settingsDirty = computed(() => claudeResumeCutoff.value !== settings.value?.claudeResumeCutoff);
watch(claudeResumeCutoff, () => { settingsSaved.value = false; });

async function loadSettings(): Promise<boolean> {
  if (settingsBusy.value === "saving") return false;
  const revision = ++settingsRevision;
  const preserveDraft = settings.value !== null && settingsDirty.value;
  settingsBusy.value = "loading";
  try {
    const response = await fetch("/api/settings", { cache: "no-store" });
    if (!response.ok) throw new Error("恢复设置加载失败，请重试");
    const value = parseDashboardSettings(await response.json());
    if (revision !== settingsRevision) return false;
    settings.value = value;
    if (!preserveDraft) claudeResumeCutoff.value = value.claudeResumeCutoff;
    settingsError.value = "";
    return true;
  } catch (error) {
    if (revision === settingsRevision) settingsError.value = error instanceof Error ? error.message : "恢复设置加载失败，请重试";
    return false;
  } finally {
    if (revision === settingsRevision) settingsBusy.value = "";
  }
}

async function saveSettings(targetDate: string): Promise<void> {
  if (settingsBusy.value === "saving") return;
  let value: DashboardSettings;
  try {
    value = parseDashboardSettings({ claudeResumeCutoff: targetDate });
  } catch (error) {
    settingsError.value = error instanceof Error ? error.message : "恢复日期无效，请重新选择";
    return;
  }
  const confirmation = value.claudeResumeCutoff
    ? `确认将 Claude 恢复起始日期保存为 ${value.claudeResumeCutoff}？该日期之前的 Claude 会话将禁止复制恢复命令，当天允许。所有浏览器共享此设置。`
    : "确认清空 Claude 恢复起始日期？这将关闭日期限制，较早的 Claude 会话也可复制恢复命令。所有浏览器共享此设置。";
  if (!window.confirm(confirmation)) return;
  claudeResumeCutoff.value = value.claudeResumeCutoff;
  const revision = ++settingsRevision;
  settingsBusy.value = "saving";
  settingsSaved.value = false;
  try {
    const response = await fetch("/api/settings", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(value) });
    if (!response.ok) throw new Error("恢复设置保存失败，请重试");
    settings.value = parseDashboardSettings(await response.json());
    claudeResumeCutoff.value = settings.value.claudeResumeCutoff;
    settingsError.value = "";
    await nextTick();
    settingsSaved.value = true;
  } catch (error) {
    settingsError.value = error instanceof Error ? error.message : "恢复设置保存失败，请重试";
  } finally {
    if (revision === settingsRevision) settingsBusy.value = "";
  }
}

function refreshSettings(): void { void loadSettings(); }

const tabs = computed<{ value: Tab; label: string }[]>(() => [
  { value: "", label: "全部" },
  { value: "claude", label: "claude" },
  { value: "codex", label: "codex" },
  { value: "pi", label: "pi" },
  { value: "agy", label: "agy" },
  { value: "chatgpt", label: "chatgpt" },
  { value: "__star__", label: "★ 标记" },
  { value: "__arch__", label: "归档" },
]);

const tabCounts = computed<Record<Tab, number>>(() => ({
  "": rows.value.filter((row) => !row.archived).length,
  claude: rows.value.filter((row) => !row.archived && row.tool === "claude").length,
  codex: rows.value.filter((row) => !row.archived && row.tool === "codex").length,
  pi: rows.value.filter((row) => !row.archived && row.tool === "pi").length,
  agy: rows.value.filter((row) => !row.archived && row.tool === "agy").length,
  chatgpt: rows.value.filter((row) => !row.archived && row.tool === "chatgpt").length,
  __star__: rows.value.filter((row) => !row.archived && row.starred).length,
  __arch__: rows.value.filter((row) => row.archived).length,
}));

const modelChips = computed(() => {
  if (!isTool(tab.value)) return [];
  const counts = new Map<string, number>();
  for (const row of rows.value) {
    if (row.archived || row.tool !== tab.value) continue;
    counts.set(row.model, (counts.get(row.model) ?? 0) + 1);
  }
  return [...counts]
    .sort(([left], [right]) => compareModels(left, right))
    .map(([value, count]) => ({ value, label: shortModel(value), count }));
});
const visibleModelChips = computed(() => modelExpanded.value ? modelChips.value : modelChips.value.slice(0, MODEL_CHIP_LIMIT));

const pathItems = computed<MenuItem[]>(() => {
  const counts = new Map<string, number>();
  for (const row of rows.value) counts.set(row.cwd, (counts.get(row.cwd) ?? 0) + 1);
  return [{ value: "", label: "全部路径" }, ...[...counts]
    .sort((left, right) => right[1] - left[1])
    .map(([value, count]) => ({ value, label: `${shortPath(value)} (${count})` }))];
});
const pathLabel = computed(() => pathItems.value.find((item) => item.value === path.value)?.label ?? "全部路径");
const activeFilterCount = computed(() =>
  [updatedFrom, updatedTo, createdFrom, createdTo, sizeMin, sizeMax].filter((value) => value.value).length + (status.value ? 1 : 0));

function toEpoch(value: string, end = false): number | undefined {
  return value ? new Date(`${value}T${end ? "23:59:59" : "00:00:00"}`).getTime() / 1000 : undefined;
}

function dependsOnResumeCutoff(row: SessionView | TranscriptView): boolean {
  return row.tool === "claude" && (row.primary_action?.kind ?? "resume") === "resume";
}

function resumeBlockedReason(row: SessionView | TranscriptView): string {
  if (!dependsOnResumeCutoff(row)) return "";
  if (settingsBusy.value === "saving" || !settings.value) return "恢复设置尚未确认，请稍后重试或复制源文件路径";
  if (settingsError.value || settingsDirty.value) return "恢复设置未保存或加载失败，请重试或复制源文件路径";
  const cutoff = toEpoch(settings.value.claudeResumeCutoff);
  return cutoff !== undefined && row.birth < cutoff ? "该 Claude 会话早于恢复起始日期，请复制源文件路径" : "";
}

function resumeCopyBlocked(row: SessionView | TranscriptView): boolean {
  return Boolean(resumeBlockedReason(row));
}

const filtered = computed(() => {
  const query = searchMode.value === "normal" ? effectiveKeyword.value.trim().toLowerCase() : "";
  const fromUpdate = toEpoch(updatedFrom.value);
  const toUpdate = toEpoch(updatedTo.value, true);
  const fromCreate = toEpoch(createdFrom.value);
  const toCreate = toEpoch(createdTo.value, true);
  const min = Number.parseFloat(sizeMin.value);
  const max = Number.parseFloat(sizeMax.value);
  const result = rows.value.filter((row) => {
    if (tab.value === "__arch__" ? !row.archived : row.archived) return false;
    if (tab.value === "__star__" && !row.starred) return false;
    if (isTool(tab.value) && row.tool !== tab.value) return false;
    if (model.value && row.model !== model.value) return false;
    if (path.value && row.cwd !== path.value) return false;
    if (status.value && row.status !== status.value) return false;
    if (fromUpdate && row.mtime < fromUpdate || toUpdate && row.mtime > toUpdate) return false;
    if (fromCreate && row.birth < fromCreate || toCreate && row.birth > toCreate) return false;
    if (!Number.isNaN(min) && row.size_kb < min * 1024 || !Number.isNaN(max) && row.size_kb > max * 1024) return false;
    if (searchMode.value === "deep" && deepSearched.value) return deepIds.value.has(row.id);
    return !query || `${row.id} ${row.session_id ?? ""} ${row.source_path} ${row.name} ${row.star_note} ${row.first_msg}`.toLowerCase().includes(query);
  });
  const sorted = !sortKey.value
    ? (searchMode.value === "deep" && deepSearched.value
      ? result.sort((left, right) => (deepOrder.value.get(left.id) ?? Number.MAX_SAFE_INTEGER) - (deepOrder.value.get(right.id) ?? Number.MAX_SAFE_INTEGER))
      : result.sort((left, right) => right.mtime - left.mtime))
    : result.sort((left, right) => {
    const a = left[sortKey.value as SortKey];
    const b = right[sortKey.value as SortKey];
    return (a < b ? -1 : a > b ? 1 : 0) * (sortAscending.value ? 1 : -1);
  });
  return [...sorted.filter((row) => row.pinned), ...sorted.filter((row) => !row.pinned)];
});
const pages = computed(() => Math.ceil(filtered.value.length / PAGE_SIZE));
const visible = computed(() => filtered.value.slice((page.value - 1) * PAGE_SIZE, page.value * PAGE_SIZE));
const footerText = computed(() => {
  const total = filtered.value.length;
  if (!total) return "";
  const start = (page.value - 1) * PAGE_SIZE;
  const range = pages.value > 1 ? `显示第 ${start + 1}-${start + visible.value.length} 行，共 ${total} 个匹配` : `${total} 个匹配`;
  const deep = searchMode.value === "deep" && deepSearched.value && deepTotal.value > total ? `，深度检索共 ${deepTotal.value} 个` : "";
  return `${range}${deep}。${sourceCopy.footer}`;
});

watch(keyword, (value) => {
  clearTimeout(searchTimer);
  page.value = 1;
  if (searchMode.value === "deep") {
    resetDeepSearch();
    return;
  }
  searchTimer = setTimeout(() => { effectiveKeyword.value = value; }, 120);
});
watch([path, model, status, updatedFrom, updatedTo, createdFrom, createdTo, sizeMin, sizeMax], () => { page.value = 1; });
watch(pages, (value) => { page.value = value ? Math.min(page.value, value) : 1; });

function shortPath(value: string): string {
  if (!home.value) return value;
  const separator = home.value.includes("\\") ? "\\" : "/";
  return value === home.value || value.startsWith(home.value + separator) ? `~${value.slice(home.value.length)}` : value;
}

function formatDate(epoch: number): string {
  const date = new Date(epoch * 1000);
  const pad = (value: number) => String(value).padStart(2, "0");
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`;
}

function formatGeneratedAt(value: string): string {
  const epoch = Date.parse(value);
  if (Number.isNaN(epoch)) return "--";
  const date = new Date(epoch);
  const pad = (part: number) => String(part).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function formatSize(sizeKb: number): string {
  return sizeKb >= 1024 ? `${(sizeKb / 1024).toFixed(1)}M` : `${sizeKb}K`;
}

function showToast(message: string, failed = false): void {
  clearTimeout(toastTimer);
  if (failed) { error.value = message; notice.value = ""; }
  else { notice.value = message; error.value = ""; }
  toastTimer = setTimeout(() => { error.value = ""; notice.value = ""; }, 1200);
}

const isArchive = (row: SessionView) => row.source_kind === "archive";
let archiveRows: SessionView[] | undefined;
let archiveLoad: Promise<void> | undefined;

async function load(fresh = false): Promise<void> {
  const keepRows = fresh && rows.value.length > 0;
  if (keepRows) refreshing.value = true;
  else loading.value = true;
  error.value = "";
  try {
    const response = await fetch("/api/sessions?scope=live");
    if (!response.ok) throw new Error("加载失败");
    const envelope = parseSessionsEnvelope(await response.json());
    if (fresh) { transcriptRevision++; previewCache.clear(); }
    rows.value = [...envelope.sessions.filter((row) => !isArchive(row)), ...archiveRows ?? []];
    generatedAt.value = envelope.generatedAt;
    home.value = envelope.home;
    diagnostics.value = envelope.diagnostics ?? [];
  } catch (cause) {
    error.value = cause instanceof Error ? cause.message : "加载失败";
  } finally {
    if (keepRows) refreshing.value = false;
    else loading.value = false;
  }
  archiveLoad ??= loadArchive();
}

// Archive snapshots rarely change, so they load once after the live list renders and survive refreshes.
async function loadArchive(): Promise<void> {
  try {
    const response = await fetch("/api/sessions?scope=archive");
    if (!response.ok) throw new Error();
    const envelope = parseSessionsEnvelope(await response.json());
    archiveRows = envelope.sessions.filter(isArchive);
    rows.value = [...rows.value.filter((row) => !isArchive(row)), ...archiveRows];
    diagnostics.value = envelope.diagnostics ?? [];
  } catch {
    archiveLoad = undefined;
  }
}

function resetDeepSearch(): void {
  deepSearchRequest++;
  deepSearching.value = false;
  deepLoadingMore.value = false;
  deepSearched.value = false;
  deepTotal.value = 0;
  deepLoadedCount.value = 0;
  deepIds.value = new Set();
  deepOrder.value = new Map();
  deepSnippets.value = new Map();
}

function buildDeepSearchUrl(query: string, offset = 0): string {
  const parts = [`q=${encodeURIComponent(query)}`];
  if (offset > 0) parts.push(`offset=${offset}`);
  if (isTool(tab.value)) parts.push(`tool=${encodeURIComponent(tab.value)}`);
  if (path.value) parts.push(`cwd=${encodeURIComponent(path.value)}`);
  const since = toEpoch(updatedFrom.value);
  if (since !== undefined) parts.push(`since=${since}`);
  const until = toEpoch(updatedTo.value, true);
  if (until !== undefined) parts.push(`until=${until}`);
  return `/api/search?${parts.join("&")}`;
}

function setSearchMode(value: SearchMode): void {
  clearTimeout(searchTimer);
  searchMode.value = value;
  effectiveKeyword.value = value === "normal" ? keyword.value : "";
  resetDeepSearch();
  page.value = 1;
}

async function runDeepSearch(): Promise<void> {
  if (searchMode.value !== "deep") return;
  const query = keyword.value.trim();
  if (!query) {
    resetDeepSearch();
    return;
  }
  const request = ++deepSearchRequest;
  deepSearching.value = true;
  deepLoadingMore.value = false;
  try {
    const response = await fetch(buildDeepSearchUrl(query));
    if (!response.ok) throw new Error("深度检索失败");
    const result = parseSearchEnvelope(await response.json());
    if (request !== deepSearchRequest) return;
    deepTotal.value = result.total;
    deepLoadedCount.value = result.results.length;
    deepIds.value = new Set(result.results.map(({ id }) => id));
    deepOrder.value = new Map(result.results.map(({ id }, index) => [id, index]));
    deepSnippets.value = new Map(result.results.map(({ id, snippet }) => [id, snippet]));
    deepSearched.value = true;
    page.value = 1;
  } catch {
    if (request === deepSearchRequest) showToast("深度检索失败", true);
  } finally {
    if (request === deepSearchRequest) deepSearching.value = false;
  }
}

async function loadMoreDeepSearch(): Promise<void> {
  if (!hasMoreDeep.value || deepSearching.value || deepLoadingMore.value) return;
  const query = keyword.value.trim();
  if (!query) return;
  const request = ++deepSearchRequest;
  deepLoadingMore.value = true;
  try {
    const response = await fetch(buildDeepSearchUrl(query, deepLoadedCount.value));
    if (!response.ok) throw new Error("加载更多失败");
    const result = parseSearchEnvelope(await response.json());
    if (request !== deepSearchRequest) return;
    deepTotal.value = result.total;
    if (!result.results.length) {
      deepLoadedCount.value = result.total;
      return;
    }
    const nextIds = new Set(deepIds.value);
    const nextOrder = new Map(deepOrder.value);
    const nextSnippets = new Map(deepSnippets.value);
    let rank = nextOrder.size;
    for (const item of result.results) {
      nextIds.add(item.id);
      if (!nextOrder.has(item.id)) nextOrder.set(item.id, rank++);
      nextSnippets.set(item.id, item.snippet);
    }
    deepIds.value = nextIds;
    deepOrder.value = nextOrder;
    deepSnippets.value = nextSnippets;
    deepLoadedCount.value += result.results.length;
  } catch {
    if (request === deepSearchRequest) showToast("加载更多失败", true);
  } finally {
    if (request === deepSearchRequest) deepLoadingMore.value = false;
  }
}

watch([() => (isTool(tab.value) ? tab.value : ""), path, updatedFrom, updatedTo], () => {
  if (searchMode.value === "deep" && deepSearched.value && keyword.value.trim()) {
    void runDeepSearch();
  }
});

function messageText(row: SessionView): string {
  return searchMode.value === "deep" && deepSearched.value ? deepSnippets.value.get(row.id) || row.first_msg || "(空)" : row.first_msg || "(空)";
}

async function persist(row: SessionView, route: "/star" | "/rename", body: Record<string, unknown>, apply: () => void, success: string): Promise<boolean> {
  pending.value = new Set(pending.value).add(row.id);
  try {
    const response = await fetch(route, { method: "POST", body: JSON.stringify({ id: row.id, ...body }) });
    if (!response.ok) throw new Error("保存失败");
    apply();
    previewCache.delete(row.id);
    showToast(success);
    return true;
  } catch {
    showToast(route === "/rename" ? "改名失败" : "保存失败", true);
    return false;
  } finally {
    const next = new Set(pending.value);
    next.delete(row.id);
    pending.value = next;
  }
}

async function toggleStar(row: SessionView): Promise<void> {
  const starred = !row.starred;
  await persist(row, "/star", { star: starred }, () => { row.starred = starred; }, starred ? "已标记" : "已取消");
}

async function togglePin(row: SessionView): Promise<void> {
  const pinned = !row.pinned;
  await persist(row, "/star", { pin: pinned }, () => { row.pinned = pinned; }, pinned ? "已置顶" : "已取消置顶");
}

async function toggleArchive(row: SessionView): Promise<void> {
  const archived = !row.archived;
  await persist(row, "/star", { archive: archived }, () => { row.archived = archived; }, archived ? "已归档" : "已解除归档");
}

function startEdit(row: SessionView, field: Editing["field"]): void {
  if (pending.value.has(row.id) || field === "name" && row.source_kind === "archive") return;
  hidePreview();
  editing.value = { id: row.id, field };
  editValue.value = row[field];
  nextTick(() => {
    const input = document.querySelector<HTMLInputElement>(`[data-edit="${row.id}:${field}"]`);
    input?.focus();
    input?.select();
  });
}

async function finishEdit(row: SessionView, field: Editing["field"], save: boolean): Promise<void> {
  if (editing.value?.id !== row.id || editing.value.field !== field) return;
  imeComposing = false;
  imeEndedAt = 0;
  const old = row[field];
  const value = editValue.value.trim();
  editing.value = undefined;
  if (!save || value === old) return;
  if (field === "name" && !value) { showToast("名称不能为空", true); return; }
  const route = field === "name" ? "/rename" : "/star";
  const body = field === "name" ? { name: value } : { note: value };
  const success = field === "name" && (row.tool === "codex" || row.tool === "agy")
    ? `已同步 ${row.tool === "codex" ? "Codex" : toolLabel(row)} Session 名称`
    : "已保存";
  await persist(row, route, body, () => { row[field] = value; }, success);
}

let imeComposing = false;
let imeEndedAt = 0;

function onCompositionStart(): void {
  imeComposing = true;
}

function onCompositionEnd(event: CompositionEvent): void {
  imeComposing = false;
  imeEndedAt = event.timeStamp;
}

function isImeEvent(event: KeyboardEvent): boolean {
  return event.isComposing || event.keyCode === 229 || imeComposing
    || (imeEndedAt > 0 && event.timeStamp >= imeEndedAt && event.timeStamp - imeEndedAt < 30);
}

function searchEnter(event: KeyboardEvent): void {
  if (isImeEvent(event)) return;
  event.preventDefault();
  void runDeepSearch();
}

function editKeydown(row: SessionView, field: Editing["field"], event: KeyboardEvent): void {
  event.stopPropagation();
  if (isImeEvent(event)) return;
  if (event.key === "Enter") { event.preventDefault(); void finishEdit(row, field, true); }
  else if (event.key === "Escape") { event.preventDefault(); void finishEdit(row, field, false); }
}

function setTab(value: Tab): void {
  tab.value = value;
  model.value = "";
  modelExpanded.value = false;
  page.value = 1;
  closeMenu();
}

function sort(key: SortKey): void {
  sortAscending.value = sortKey.value === key ? !sortAscending.value : false;
  sortKey.value = key;
  page.value = 1;
}

async function copy(row: SessionView | TranscriptView): Promise<void> {
  if (!dependsOnResumeCutoff(row)) return copyAction(row);
  if (settingsBusy.value || !settings.value || settingsError.value || settingsDirty.value) {
    showToast(resumeBlockedReason(row) || "恢复设置尚未确认，请稍后重试或复制源文件路径");
    return;
  }
  if (!await loadSettings()) return;
  if (resumeCopyBlocked(row)) { showToast(resumeBlockedReason(row)); return; }
  return copyAction(row);
}

async function copyAction(row: SessionView | TranscriptView): Promise<void> {
  try {
    await navigator.clipboard.writeText(row.primary_action?.value ?? row.resume_command ?? "");
    clipboardError.value = "";
    const kind = row.primary_action?.kind ?? "resume";
    showToast(kind === "path" && row.source_kind !== "archive" ? "已复制源文件路径" : sourceCopy.actions[kind].success);
  } catch { clipboardError.value = "复制失败，请允许剪贴板访问后重试"; }
}

function copyLabel(row: SessionView | TranscriptView): string {
  const kind = row.primary_action?.kind ?? "resume";
  if (kind === "path" && row.source_kind !== "archive") return sourceCopy.copySourcePath;
  return sourceCopy.actions[kind].label;
}

async function copySourcePath(row: SessionView | TranscriptView): Promise<void> {
  try {
    await navigator.clipboard.writeText(row.source_path);
    clipboardError.value = "";
    clearTimeout(copiedPathTimer);
    copiedPathId.value = row.id;
    copiedPathTimer = setTimeout(() => { copiedPathId.value = ""; }, 1500);
  } catch { clipboardError.value = "复制失败，请允许剪贴板访问后重试"; }
}

function clearFilters(): void {
  keyword.value = "";
  effectiveKeyword.value = "";
  path.value = "";
  status.value = "";
  updatedFrom.value = updatedTo.value = createdFrom.value = createdTo.value = "";
  sizeMin.value = sizeMax.value = "";
  tab.value = "";
  model.value = "";
  modelExpanded.value = false;
  page.value = 1;
  advanced.value = false;
  resetDeepSearch();
  closeMenu();
}

async function placeMenu(): Promise<void> {
  await nextTick();
  if (!menu.value || !menuElement.value) return;
  const box = menu.value.anchor.getBoundingClientRect();
  const width = Math.min(Math.max(menu.value.key === "path" ? 320 : box.width, 150), innerWidth - 24);
  let top = box.bottom + 6;
  let origin = "top left";
  if (top + menuElement.value.offsetHeight > innerHeight - 12) {
    top = Math.max(12, box.top - menuElement.value.offsetHeight - 6);
    origin = "bottom left";
  }
  menu.value.style = {
    width: `${width}px`,
    left: `${Math.max(12, Math.min(box.left, innerWidth - width - 12))}px`,
    top: `${top}px`,
    transformOrigin: origin,
  };
  await nextTick();
  const selected = menuElement.value.querySelector<HTMLElement>("[aria-selected='true']") ?? menuElement.value.querySelector<HTMLElement>("button");
  selected?.focus();
}

function openMenu(key: string, anchor: HTMLElement, items: MenuItem[], value: string, select: MenuState["select"]): void {
  if (menu.value?.key === key) { closeMenu(true); return; }
  closeMenu();
  menu.value = { key, anchor, items, value, select, style: {} };
  void placeMenu();
}

function closeMenu(refocus = false): void {
  const anchor = menu.value?.anchor;
  menu.value = undefined;
  if (refocus) anchor?.focus();
}

function chooseMenu(item: MenuItem): void {
  const select = menu.value?.select;
  closeMenu();
  void select?.(item.value);
}

function menuKeydown(event: KeyboardEvent): void {
  if (!menuElement.value) return;
  const options = [...menuElement.value.querySelectorAll<HTMLElement>(".menu-option")];
  const index = options.indexOf(document.activeElement as HTMLElement);
  if (event.key === "ArrowDown" || event.key === "ArrowUp") {
    event.preventDefault();
    options[(index + (event.key === "ArrowDown" ? 1 : -1) + options.length) % options.length]?.focus();
  } else if (event.key === "Home") { event.preventDefault(); options[0]?.focus(); }
  else if (event.key === "End") { event.preventDefault(); options.at(-1)?.focus(); }
  else if (event.key === "Escape") { event.preventDefault(); closeMenu(true); }
}

function openPathMenu(event: MouseEvent): void {
  openMenu("path", event.currentTarget as HTMLElement, pathItems.value, path.value, (value) => { path.value = value; page.value = 1; });
}

function openStatusFilter(event: MouseEvent): void {
  openMenu("status-filter", event.currentTarget as HTMLElement,
    [{ value: "", label: "全部状态" }, ...statusItems.slice(1)], status.value,
    (value) => { status.value = value as SessionStatus; page.value = 1; });
}

function openRowStatus(row: SessionView, event: MouseEvent): void {
  event.stopPropagation();
  openMenu(`status:${row.id}`, event.currentTarget as HTMLElement, statusItems, row.status, async (value) => {
    const next = value as SessionStatus;
    await persist(row, "/star", { status: next }, () => { row.status = next; }, next ? `状态：${next}` : "已清除状态");
  });
}

async function fetchDetail(id: string): Promise<TranscriptView> {
  const revision = transcriptRevision, key = `${revision}:${id}`;
  const cached = previewCache.get(key);
  if (cached) return cached;
  const active = previewRequests.get(key);
  if (active) return active;
  const request = (async () => {
    try {
      const response = await fetch(`/api/session?id=${encodeURIComponent(id)}`);
      if (!response.ok) throw new Error("加载失败");
      const value = parseTranscriptView(await response.json());
      if (revision === transcriptRevision) previewCache.set(key, value);
      return value;
    } finally {
      previewRequests.delete(key);
    }
  })();
  previewRequests.set(key, request);
  return request;
}

async function openDetail(id: string, push = true): Promise<void> {
  const request = ++detailRequest;
  disconnectTurnObserver();
  detail.value = undefined;
  detailError.value = "";
  detailLoading.value = true;
  detailFilter.value = "";
  activeTurnId.value = "";
  expandedProgress.value = new Set();
  expandedSystemPrompts.value = new Set();
  hidePreview();
  closeMenu();
  if (push) history.pushState(null, "", `/?session=${encodeURIComponent(id)}`);
  try {
    const loaded = await fetchDetail(id);
    if (request !== detailRequest) return;
    detail.value = loaded;
  } catch {
    if (request === detailRequest) detailError.value = "加载失败";
  } finally {
    if (request === detailRequest) detailLoading.value = false;
  }
}

function showSessions(push = true): void {
  detailRequest++;
  disconnectTurnObserver();
  detail.value = undefined;
  detailError.value = "";
  detailLoading.value = false;
  detailFilter.value = "";
  activeTurnId.value = "";
  expandedProgress.value = new Set();
  expandedSystemPrompts.value = new Set();
  if (push) history.pushState(null, "", "/");
}

function syncHistory(): void {
  const params = new URLSearchParams(location.search), id = params.get("session");
  if (id) void openDetail(id, false);
  else showSessions(false);
}

async function placePreview(): Promise<void> {
  await nextTick();
  if (!preview.value || !previewElement.value) return;
  const box = preview.value.anchor.getBoundingClientRect();
  const width = Math.min(820, innerWidth - 24);
  let top = box.bottom + 6;
  let origin = "top left";
  if (top + previewElement.value.offsetHeight > innerHeight - 8) {
    top = Math.max(8, box.top - previewElement.value.offsetHeight - 6);
    origin = "bottom left";
  }
  preview.value.style = {
    left: `${Math.max(12, Math.min(box.left, innerWidth - width - 12))}px`,
    top: `${top}px`,
    transformOrigin: origin,
  };
}

function revealPreview(value: PreviewState): void {
  preview.value = value;
  void placePreview();
}

function showTextPreview(event: MouseEvent, key: string, text: string): void {
  if (editing.value) return;
  const cell = event.currentTarget as HTMLElement;
  if (cell.scrollWidth <= cell.clientWidth + 1) { hidePreview(); return; }
  clearTimeout(previewHideTimer);
  clearTimeout(previewShowTimer);
  if (preview.value?.key === key) return;
  if (preview.value) preview.value = undefined;
  const value: PreviewState = { key, kind: "text", text, anchor: cell, style: {} };
  previewShowTimer = setTimeout(() => {
    previewShowTimer = undefined;
    if (!editing.value) revealPreview(value);
  }, PREVIEW_DELAY_MS);
}

function showTranscriptPreview(row: SessionView, event: MouseEvent): void {
  if (editing.value) return;
  const anchor = event.currentTarget as HTMLElement;
  const key = `transcript:${row.id}`;
  clearTimeout(previewHideTimer);
  clearTimeout(previewShowTimer);
  if (preview.value?.key === key) return;
  if (preview.value) preview.value = undefined;
  const state: PreviewState = { key, kind: "transcript", loading: true, anchor, style: {} };
  previewShowTimer = setTimeout(() => {
    previewShowTimer = undefined;
    if (editing.value) return;
    revealPreview(state);
    void fetchDetail(row.id).then((value) => {
      if (preview.value?.key === key && preview.value.kind === "transcript") {
        preview.value = { ...preview.value, detail: value, loading: false };
        void placePreview();
      }
    }).catch(() => {
      if (preview.value?.key === key && preview.value.kind === "transcript")
        preview.value = { ...preview.value, loading: false };
    });
  }, PREVIEW_DELAY_MS);
}

function schedulePreviewHide(): void {
  clearTimeout(previewShowTimer);
  previewShowTimer = undefined;
  clearTimeout(previewHideTimer);
  previewHideTimer = setTimeout(hidePreview, PREVIEW_HIDE_DELAY_MS);
}

function keepPreview(): void {
  clearTimeout(previewHideTimer);
}

function hidePreview(): void {
  clearTimeout(previewShowTimer);
  clearTimeout(previewHideTimer);
  previewShowTimer = undefined;
  preview.value = undefined;
}

function resize(index: number, event: PointerEvent): void {
  event.preventDefault();
  event.stopPropagation();
  const start = event.clientX;
  const initial = widths.value[index] || (event.currentTarget as HTMLElement).parentElement!.getBoundingClientRect().width;
  const handle = event.currentTarget as HTMLElement;
  handle.classList.add("on");
  const move = (next: PointerEvent) => {
    const values = [...widths.value];
    values[index] = Math.max(36, initial + next.clientX - start);
    widths.value = values;
  };
  const up = () => {
    window.removeEventListener("pointermove", move);
    window.removeEventListener("pointerup", up);
    handle.classList.remove("on");
    const swallow = (click: Event) => click.stopPropagation();
    window.addEventListener("click", swallow, { capture: true, once: true });
    setTimeout(() => window.removeEventListener("click", swallow, true), 0);
    localStorage.setItem("colw7", JSON.stringify(widths.value.map((width) => width || null)));
  };
  window.addEventListener("pointermove", move);
  window.addEventListener("pointerup", up);
}

function changePage(value: number): void {
  page.value = value;
  try { window.scrollTo(0, 0); } catch {}
}

function toggleCompact(): void {
  compact.value = !compact.value;
  localStorage.setItem("compact", compact.value ? "1" : "0");
}

// 紧凑模式下首条消息不显示，名称格改挂 Transcript 预览，免得那条信息彻底没入口。
function previewSession(row: SessionView, event: MouseEvent): void {
  if (compact.value || !row.name) showTranscriptPreview(row, event);
  else showTextPreview(event, `${row.id}:name`, row.name);
}

function toggleTheme(): void {
  theme.value = theme.value === "dark" ? "light" : "dark";
  document.documentElement.dataset.theme = theme.value;
  localStorage.setItem("theme", theme.value);
}

function keydown(event: KeyboardEvent): void {
  if (isImeEvent(event)) return;
  const target = event.target as HTMLElement | null;
  const editingControl = target !== null && (["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName) || target.isContentEditable);
  if (event.key === "/" && !editingControl) {
    event.preventDefault();
    if (detail.value && detailTurns.value.length) {
      if (detailRailCollapsed.value) {
        detailRailCollapsed.value = false;
        localStorage.setItem("detail_rail_collapsed", "0");
        void nextTick(() => {
          document.querySelector<HTMLInputElement>("#detailSearch")?.focus();
        });
      } else {
        document.querySelector<HTMLInputElement>("#detailSearch")?.focus();
      }
    } else if (!detail.value && !detailError.value && !detailLoading.value) {
      document.querySelector<HTMLInputElement>("#q")?.focus();
    }
  } else if (event.key === "[" && !editingControl && detail.value && detailTurns.value.length) {
    event.preventDefault();
    toggleDetailRail();
  } else if (event.key === "Escape" && document.activeElement?.id === "q") {
    keyword.value = "";
    effectiveKeyword.value = "";
    resetDeepSearch();
    page.value = 1;
    (document.activeElement as HTMLElement).blur();
  } else if (event.key === "Escape" && document.activeElement?.id === "detailSearch") {
    detailFilter.value = "";
    (document.activeElement as HTMLElement).blur();
  } else if (event.key === "Escape" && filePreviewOpen.value) closeFilePreview();
  else if (event.key === "Escape" && (detail.value || detailError.value)) showSessions();
}

function documentClick(event: MouseEvent): void {
  const target = event.target as Node;
  if (menu.value && !menuElement.value?.contains(target) && !menu.value.anchor.contains(target)) closeMenu();
}

function closeFloatingOnScroll(event: Event): void {
  if (event.target !== previewElement.value) hidePreview();
  if (event.target !== menuElement.value) closeMenu();
}

onMounted(async () => {
  document.documentElement.dataset.theme = theme.value;
  window.addEventListener("popstate", syncHistory);
  window.addEventListener("keydown", keydown);
  window.addEventListener("scroll", closeFloatingOnScroll, true);
  document.addEventListener("click", documentClick);
  window.addEventListener("focus", refreshSettings);
  const sessions = load(new URLSearchParams(location.search).get("fresh") === "1");
  void loadSettings();
  await sessions;
  syncHistory();
});

onBeforeUnmount(() => {
  ++settingsRevision;
  disconnectTurnObserver();
  stopDetailResizeListeners?.();
  for (const timer of codeCopyTimers.values()) clearTimeout(timer);
  codeCopyTimers.clear();
  window.removeEventListener("focus", refreshSettings);
  clearTimeout(searchTimer);
  clearTimeout(toastTimer);
  clearTimeout(copiedPathTimer);
  clearTimeout(previewShowTimer);
  clearTimeout(previewHideTimer);
  window.removeEventListener("popstate", syncHistory);
  window.removeEventListener("keydown", keydown);
  window.removeEventListener("scroll", closeFloatingOnScroll, true);
  document.removeEventListener("click", documentClick);
});
</script>

<template>
  <header v-if="!detail && !detailError && !detailLoading">
    <div class="brand">
      <span class="mark" aria-hidden="true">◆</span>
      <div><h1>Agent Sessions</h1><p class="tagline">找到上下文，继续工作。</p></div>
    </div>
    <span class="meta"><strong>{{ rows.length }}</strong> 个会话 · 更新于 {{ formatGeneratedAt(generatedAt) }}</span>
  </header>

  <div v-if="!detail && !detailError && !detailLoading" id="chrome" class="chrome">
    <div class="bar">
      <div class="search-modes" role="group" aria-label="检索范围">
        <button id="searchModeNormal" type="button" class="f" :class="{ on: searchMode === 'normal' }" :aria-pressed="searchMode === 'normal'" @click="setSearchMode('normal')">普通</button>
        <button id="searchModeDeep" type="button" class="f" :class="{ on: searchMode === 'deep' }" :aria-pressed="searchMode === 'deep'" @click="setSearchMode('deep')">深度</button>
      </div>
      <label class="searchbox">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><circle cx="11" cy="11" r="7" /><path d="m16.5 16.5 4 4" /></svg>
        <input id="q" v-model="keyword" type="search" :placeholder="searchMode === 'deep' ? '搜索完整 Transcript，按 Enter…' : '搜索名称、备注、首条消息或 Session ID…'" aria-label="搜索会话" @compositionstart="onCompositionStart" @compositionend="onCompositionEnd" @keydown.enter="searchEnter($event)" />
        <kbd aria-hidden="true">/</kbd>
      </label>
      <button v-if="searchMode === 'deep'" id="deepSearch" type="button" class="f act" :disabled="deepSearching || !keyword.trim()" @click="runDeepSearch">{{ deepSearching ? "检索中…" : "检索" }}</button>
      <div class="tabs" role="group" aria-label="会话来源">
        <button v-for="item in tabs" :key="item.value" type="button" class="f" :class="{ on: tab === item.value }" :data-count="tabCounts[item.value]" :aria-pressed="tab === item.value" @click="setTab(item.value)">{{ item.label }}</button>
      </div>
      <button id="pathButton" type="button" class="select-button" aria-haspopup="listbox" :aria-expanded="menu?.key === 'path'" @click.stop="openPathMenu">
        <span class="select-label">{{ pathLabel }}</span><svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m2 4 4 4 4-4" /></svg>
      </button>
      <button id="filterToggle" type="button" class="f act filter-toggle" :class="{ on: advanced || activeFilterCount > 0 }" :aria-expanded="advanced" @click="advanced = !advanced">
        筛选<span v-if="activeFilterCount" class="filter-count">{{ activeFilterCount }}</span>
      </button>
      <button id="resumeSettingsToggle" type="button" class="f act" :class="{ on: resumeSettingsOpen }" :aria-expanded="resumeSettingsOpen" aria-controls="resumeSettings" @click="resumeSettingsOpen = !resumeSettingsOpen">恢复设置</button>
      <button id="density" type="button" class="f act" :class="{ on: compact }" :aria-pressed="compact" :title="compact ? '显示首条消息' : '隐藏首条消息'" @click="toggleCompact">紧凑</button>
      <button id="reload" type="button" class="f act" title="重新扫描 session 数据" :disabled="loading || refreshing" @click="load(true); refreshSettings()">{{ refreshing ? "刷新中…" : "刷新" }}</button>
      <button id="theme" type="button" class="f act" :title="theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'" :aria-label="theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'" @click="toggleTheme">{{ theme === "dark" ? "☀︎" : "☾" }}</button>
    </div>
    <div id="resumeSettings" v-show="resumeSettingsOpen" class="bar2" role="group" aria-label="恢复设置">
      <label for="claudeResumeCutoff">Claude 恢复起始日期</label>
      <input id="claudeResumeCutoff" v-model="claudeResumeCutoff" type="date" :disabled="!!settingsBusy" aria-describedby="resumeCutoffHelp" />
      <button id="saveResumeSettings" type="button" class="f" :disabled="!!settingsBusy" @click="saveSettings(claudeResumeCutoff)">保存恢复日期</button>
      <button id="clearResumeSettings" type="button" class="f" :disabled="!!settingsBusy || !claudeResumeCutoff" @click="saveSettings('')">清空恢复日期</button>
      <span id="resumeCutoffHelp">按本地日期判断，当天允许；留空关闭。由本地服务保存，所有浏览器共享，重启后保留</span>
    </div>
    <div v-if="settingsBusy === 'saving' || (!settings && settingsBusy === 'loading') || settingsSaved || (settingsDirty && settings) || settingsError" class="bar2">
      <span v-if="settingsBusy === 'saving' || (!settings && settingsBusy === 'loading')" role="status">{{ settingsBusy === 'saving' ? '保存中…' : '加载恢复设置…' }}</span>
      <span v-else-if="settingsSaved" role="status">恢复日期已保存</span>
      <span v-else-if="settingsDirty && settings" role="status">恢复日期未保存</span>
      <span id="resumeSettingsError" v-if="settingsError" role="alert">{{ settingsError }}</span>
      <button v-if="settingsError" type="button" class="f" :disabled="!!settingsBusy" @click="refreshSettings">重试加载恢复设置</button>
    </div>
    <div v-if="modelChips.length" id="modelChips" class="bar3">
      <span class="bar3-label">模型</span>
      <button type="button" class="chip" :class="{ on: !model }" :aria-pressed="!model" @click="model = ''">全部<span class="n">{{ tabCounts[tab] }}</span></button>
      <button v-for="item in visibleModelChips" :key="item.value" type="button" class="chip" :class="{ on: model === item.value }" :aria-pressed="model === item.value" :title="item.value || '无模型'" @click="model = item.value">
        {{ item.label }}<span class="n">{{ item.count }}</span>
      </button>
      <button v-if="modelChips.length > visibleModelChips.length" type="button" class="chip more" @click="modelExpanded = true">更多 {{ modelChips.length - visibleModelChips.length }}</button>
      <button v-else-if="modelExpanded" type="button" class="chip more" @click="modelExpanded = false">收起</button>
    </div>
    <div v-show="advanced" id="advancedFilters" class="bar2">
      <label>更新</label><input v-model="updatedFrom" type="date" aria-label="更新起始" /> - <input v-model="updatedTo" type="date" aria-label="更新截止" />
      <label>创建</label><input v-model="createdFrom" type="date" aria-label="创建起始" /> - <input v-model="createdTo" type="date" aria-label="创建截止" />
      <label>大小(MB)</label><input v-model="sizeMin" type="number" min="0" step="0.1" placeholder="最小" aria-label="最小 MB" />
      - <input v-model="sizeMax" type="number" min="0" step="0.1" placeholder="最大" aria-label="最大 MB" />
      <label>状态</label><button id="statusFilter" type="button" class="select-button" aria-haspopup="listbox" :aria-expanded="menu?.key === 'status-filter'" @click.stop="openStatusFilter">
        <span class="select-label">{{ status || "全部状态" }}</span><svg viewBox="0 0 12 12" fill="none" stroke="currentColor" stroke-width="1.5" aria-hidden="true"><path d="m2 4 4 4 4-4" /></svg>
      </button>
      <button type="button" class="f" @click="clearFilters">清除筛选</button>
    </div>
  </div>

  <main :class="{ 'in-detail': Boolean(detail || detailError || detailLoading) }">
    <details v-if="diagnostics.length && !detail && !detailError && !detailLoading" class="source-diagnostics" :open="hasSourceErrors"><summary>{{ hasSourceErrors ? sourceCopy.scanProblem : sourceCopy.scanInfo }}</summary><p v-for="item in diagnostics" :key="`${item.source_id}/${item.root_id}`">[{{ item.source_id }}{{ item.root_id ? `/${item.root_id}` : '' }}] {{ item.message }}</p></details>
    <section v-if="!detail && !detailError && !detailLoading" id="list" aria-label="Session 列表">
      <table :class="{ compact }">
        <colgroup>
          <col v-for="(className, index) in ['c-star','c-date','c-model','','c-stat','c-path','c-ops']" :key="index" :class="className" :style="widths[index] ? { width: `${widths[index]}px` } : undefined" />
        </colgroup>
        <thead><tr>
          <th v-for="(column, index) in [
            { key: 'starred', label: '★', className: 'action-head' }, { key: 'mtime', label: '更新' }, { key: 'model', label: '模型' },
            { key: 'name', label: '会话' }, { key: 'size_kb', label: '大小' }, { key: 'cwd', label: '路径' },
          ]" :key="column.key" :class="['className' in column ? column.className : '', sortKey === column.key ? (sortAscending ? 's-asc' : 's-desc') : '']" @click="sort(column.key as SortKey)">
            {{ column.label }}<span class="rs" @pointerdown="resize(index, $event)" />
          </th>
          <th class="action-head">操作</th>
        </tr></thead>
        <tbody>
          <tr v-if="loading"><td colspan="7"><div class="empty">加载中...</div></td></tr>
          <tr v-else-if="!filtered.length"><td colspan="7"><div class="empty">没有匹配的 session，试试更短的关键词或切换筛选</div></td></tr>
          <tr v-for="row in visible" v-else :key="row.id" class="row" :class="{ starred: row.starred, pinned: row.pinned, archived: row.archived, pending: pending.has(row.id) }" :title="copyLabel(row)" tabindex="0" @click="copy(row)" @keydown.enter.self="copy(row)">
            <td class="starcell"><button type="button" class="rowbtn starbtn" :disabled="pending.has(row.id)" :aria-label="row.starred ? '取消标记' : '标记重要'" :title="row.starred ? '取消标记' : '标记重要'" @click.stop="toggleStar(row)">{{ row.starred ? "★" : "☆" }}</button></td>
            <td class="dt" @mouseenter="showTextPreview($event, `${row.id}:mtime`, `更新 ${formatDate(row.mtime)}　创建 ${formatDate(row.birth)}　${formatSize(row.size_kb)}`)" @mouseleave="schedulePreviewHide">{{ formatDate(row.mtime) }}</td>
            <td class="modelcell" @mouseenter="showTextPreview($event, `${row.id}:model`, row.model || '无模型')" @mouseleave="schedulePreviewHide">
              <span class="tool-pill" :class="[row.tool, row.client ? `${row.tool}-${row.client}` : '']">{{ toolLabel(row) }}</span><span class="model-name">{{ shortModel(row.model) }}</span>
            </td>
            <td class="sessioncell">
              <div class="line1">
                <span v-if="row.source_kind === 'archive'" class="source-label" :title="`${row.source_id}/${row.root_id} · ${row.session_id}`">{{ row.source_label }}{{ row.source_scope ? ` · ${row.source_scope}` : '' }}</span>
                <span v-if="copies(row).length > 1" class="source-label">{{ sourceCopy.copies(copies(row).length) }}</span>
                <span class="nm" :aria-disabled="row.source_kind === 'archive'" :title="row.source_kind === 'archive' ? sourceCopy.readonlyName : undefined" @mousedown="hidePreview" @click.stop="startEdit(row, 'name')">
                  <input v-if="editing?.id === row.id && editing.field === 'name'" v-model="editValue" class="cell-input" :data-edit="`${row.id}:name`" aria-label="名称" @click.stop @compositionstart="onCompositionStart" @compositionend="onCompositionEnd" @keydown="editKeydown(row, 'name', $event)" @blur="finishEdit(row, 'name', true)" />
                  <span v-else class="name-text" @mouseenter="previewSession(row, $event)" @mouseleave="schedulePreviewHide">{{ row.name || (compact ? row.first_msg || row.session_id || row.id : '未命名会话') }}</span>
                </span>
                <span v-if="resumeCopyBlocked(row)" class="resume-blocked" :title="resumeBlockedReason(row)">恢复已禁用</span>
                <span class="note-slot" :title="row.star_note || '添加备注'" @mousedown="hidePreview" @click.stop="startEdit(row, 'star_note')">
                  <input v-if="editing?.id === row.id && editing.field === 'star_note'" v-model="editValue" class="cell-input" :data-edit="`${row.id}:star_note`" aria-label="备注" @click.stop @compositionstart="onCompositionStart" @compositionend="onCompositionEnd" @keydown="editKeydown(row, 'star_note', $event)" @blur="finishEdit(row, 'star_note', true)" />
                  <template v-else>{{ row.star_note }}</template>
                </span>
              </div>
              <div v-if="!compact" class="line2 msg" @mouseenter="showTranscriptPreview(row, $event)" @mouseleave="schedulePreviewHide">{{ messageText(row) }}</div>
            </td>
            <td class="sz">{{ formatSize(row.size_kb) }}</td>
            <td class="p" @mouseenter="showTextPreview($event, `${row.id}:path`, shortPath(row.cwd))" @mouseleave="schedulePreviewHide">{{ shortPath(row.cwd) }}</td>
            <td class="opscell">
              <div class="ops">
                <button type="button" class="iconbtn hoveronly" title="打开详情页" aria-label="打开详情页" @click.stop="openDetail(row.id)">
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M1.5 8S3.9 3.6 8 3.6 14.5 8 14.5 8 12.1 12.4 8 12.4 1.5 8 1.5 8Z" /><circle cx="8" cy="8" r="2" /></svg>
                </button>
                <button type="button" class="iconbtn pinbtn" :class="{ hoveronly: !row.pinned }" :disabled="pending.has(row.id)" :title="row.pinned ? '取消置顶' : '置顶'" :aria-label="row.pinned ? '取消置顶' : '置顶'" @click.stop="togglePin(row)">
                  <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round" aria-hidden="true"><path d="M5.4 2.2h5.2M6.4 2.2v3.6L4.2 8.6h7.6L9.6 5.8V2.2M8 8.6v5.2" /></svg>
                </button>
                <button type="button" class="iconbtn hoveronly" :disabled="pending.has(row.id)" :title="row.archived ? '解除归档' : '归档（在“已归档”视图可找回）'" :aria-label="row.archived ? '解除归档' : '归档'" @click.stop="toggleArchive(row)">
                  <svg v-if="row.archived" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M8 13.2V4.4M4.6 7.4 8 4 11.4 7.4M2.6 13.4h10.8" /></svg>
                  <svg v-else viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="M1.8 4.6h12.4v8.1H1.8zM1.2 4.6 2.6 2.4h10.8l1.4 2.2M6.4 7.6h3.2" /></svg>
                </button>
                <button type="button" class="iconbtn hoveronly" :class="{ copied: copiedPathId === row.id }" title="复制源文件路径" aria-label="复制源文件路径" aria-live="polite" @click.stop="copySourcePath(row)">
                  <svg v-if="copiedPathId === row.id" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.9" aria-hidden="true"><path d="m3.4 8.4 3 3 6.2-6.6" /></svg>
                  <svg v-else viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><rect x="5.4" y="5.4" width="8.2" height="8.2" rx="1.6" /><path d="M10.6 5.4V3.9a1.6 1.6 0 0 0-1.6-1.6H3.9a1.6 1.6 0 0 0-1.6 1.6V9a1.6 1.6 0 0 0 1.6 1.6h1.5" /></svg>
                </button>
              </div>
            </td>
          </tr>
        </tbody>
      </table>
      <div class="foot">
        <span>{{ footerText }}</span>
        <button v-if="hasMoreDeep" id="deepLoadMore" type="button" class="foot-more" :disabled="deepLoadingMore" @click="loadMoreDeepSearch">
          {{ deepLoadingMore ? "加载中…" : "加载更多" }}
        </button>
      </div>
      <nav v-if="pages > 1" class="pager" aria-label="分页">
        <button type="button" class="f act" aria-label="上一页" :disabled="page === 1" @click="changePage(page - 1)">上一页</button>
        <span class="p" aria-live="polite">第 {{ page }} / {{ pages }} 页</span>
        <button type="button" class="f act" aria-label="下一页" :disabled="page === pages" @click="changePage(page + 1)">下一页</button>
      </nav>
    </section>

    <section v-else id="detail" aria-label="Transcript 详情" :class="{ resizing: resizingDetail }" :style="{ '--detail-width': `${detailContentWidth}px` }">
      <div v-if="detailLoading" class="empty">加载中...</div>
      <div v-else-if="detailError" class="empty">{{ detailError }} <button type="button" class="f act" @click="showSessions()">返回</button></div>
      <template v-else-if="detail">
        <header class="detail-topbar">
          <div class="detail-topbar-inner">
            <div class="detail-top-left">
              <button type="button" class="detail-icon-btn" title="返回列表" aria-label="返回列表" @click="showSessions()">
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M10 3.5 5.5 8 10 12.5" /></svg>
              </button>
              <button v-if="detailTurns.length" type="button" class="detail-icon-btn detail-rail-toggle" :class="{ active: !detailRailCollapsed }" :aria-pressed="!detailRailCollapsed" :title="detailRailCollapsed ? '展开目录 ([)' : '收起目录 ([)'" aria-label="切换目录" @click="toggleDetailRail">
                <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="2" y="2.5" width="12" height="11" rx="2" /><path d="M6 2.5v11" /></svg>
              </button>
              <span class="detail-top-divider" aria-hidden="true" />
              <span class="tool-pill" :class="[detail.tool, detail.client ? `${detail.tool}-${detail.client}` : '']">{{ toolLabel(detail) }}</span>
              <span class="detail-top-title" :title="detail.name || detail.first_msg || detail.id">{{ detail.name || detail.first_msg || detail.id }}</span>
            </div>
            <div class="detail-top-right">
              <button type="button" class="detail-action accent" :disabled="resumeCopyBlocked(detail) || (dependsOnResumeCutoff(detail) && !!settingsBusy)" @click="copy(detail)">{{ copyLabel(detail) }}</button>
              <button type="button" class="detail-action" @click="copySourcePath(detail)">{{ copiedPathId === detail.id ? "已复制源文件路径" : sourceCopy.copySourcePath }}</button>
              <button type="button" class="detail-icon-btn" :title="theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'" :aria-label="theme === 'dark' ? '切换到浅色主题' : '切换到深色主题'" @click="toggleTheme">{{ theme === "dark" ? "☀︎" : "☾" }}</button>
            </div>
          </div>
        </header>

        <div ref="detailShellElement" class="detail-shell" :class="{ 'rail-collapsed': detailRailCollapsed || !detailTurns.length }">
          <aside v-if="detailTurns.length" class="detail-rail" aria-label="轮次目录">
            <div class="detail-filter-wrap">
              <svg viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="7" cy="7" r="4.5" /><path d="m10.5 10.5 3 3" /></svg>
              <input id="detailSearch" v-model="detailFilter" type="search" class="detail-filter-input" placeholder="搜索…" aria-label="搜索对话轮次" @compositionstart="onCompositionStart" @compositionend="onCompositionEnd" />
            </div>
            <nav class="detail-outline-list" aria-label="对话大纲">
              <button v-for="turn in filteredDetailTurns" :key="turn.number" type="button" class="detail-nav-item" :class="{ active: activeTurnId === turn.anchorId, 'is-system': turn.isSystemPrompt }" @click="jumpToTurn(turn.anchorId)">
                <span class="detail-nav-num">{{ String(turn.number).padStart(2, "0") }}</span>
                <span class="detail-nav-text">{{ turn.outlineText || "(空消息)" }}</span>
              </button>
              <div v-if="!filteredDetailTurns.length" class="detail-nav-empty">无匹配</div>
            </nav>
          </aside>

          <div ref="detailContentElement" class="detail-content">
            <div class="detail-resize-handle" :class="{ on: resizingDetail }" role="separator" aria-orientation="vertical" aria-label="拖动调整会话宽度（双击恢复默认）" title="拖动调整会话宽度（双击恢复默认）" @pointerdown="startDetailResize" @dblclick="resetDetailWidth">
              <span v-if="resizingDetail" class="detail-resize-badge mono">{{ detailContentWidth }}px</span>
            </div>
            <div class="detail-meta mono">
              <span>{{ toolLabel(detail) }}</span>
              <span class="detail-meta-dot" aria-hidden="true">·</span>
              <span>{{ detail.model || "无模型" }}</span>
              <span class="detail-meta-dot" aria-hidden="true">·</span>
              <span class="detail-meta-path" :title="shortPath(detail.cwd)">{{ shortPath(detail.cwd) }}</span>
              <span class="detail-meta-dot" aria-hidden="true">·</span>
              <span>{{ formatSize(detail.size_kb) }}</span>
              <span class="detail-meta-dot" aria-hidden="true">·</span>
              <span>{{ detail.messages.length }} 条</span>
              <template v-if="detail.source_kind === 'archive'">
                <span class="detail-meta-dot" aria-hidden="true">·</span>
                <span>{{ detail.source_label }}</span>
                <span class="detail-meta-dot" aria-hidden="true">·</span>
                <span>{{ detail.session_id }}</span>
              </template>
            </div>

            <div v-if="resumeCopyBlocked(detail) || detail.primary_action?.kind === 'fork' || detail.primary_action?.kind === 'path' || copies(detail).length > 1" class="detail-notices">
              <p v-if="resumeCopyBlocked(detail)" class="resume-blocked">{{ resumeBlockedReason(detail) }}</p>
              <p v-if="detail.primary_action?.kind === 'fork'" class="detail-hint">{{ sourceCopy.forkHelp }}</p>
              <p v-else-if="detail.primary_action?.kind === 'path' && detail.source_kind === 'archive'" class="detail-hint">{{ sourceCopy.pathHelp }}</p>
              <p v-else-if="detail.primary_action?.kind === 'path'" class="detail-hint">{{ sourceCopy.appPathHelp }}</p>
              <div v-if="copies(detail).length > 1" class="detail-copies">
                <span>{{ sourceCopy.otherCopies }}：</span>
                <button v-for="copyItem in copies(detail).filter((row) => row.id !== detail!.id)" :key="copyItem.id" type="button" class="f act" @click="openDetail(copyItem.id)">{{ copyItem.source_label ?? sourceCopy.live }} · {{ copyItem.root_id ?? copyItem.tool }}</button>
              </div>
            </div>

            <div class="detail-turns" @click="onDetailContentClick($event)">
              <div v-if="!detail.messages.length" class="empty">没有可展示的 user / assistant 文本消息</div>
              <div v-else-if="!filteredDetailTurns.length" class="empty">无匹配内容</div>
              <article v-for="turn in filteredDetailTurns" :key="turn.number" :id="turn.anchorId" class="turn-card">
                <div v-if="turn.user" class="turn-prompt bubble user" :class="{ 'is-system': Boolean(turn.user.systemPrompt), 'is-collapsed': Boolean(turn.user.systemPrompt) && !expandedSystemPrompts.has(turn.number) }">
                  <span class="turn-num">{{ String(turn.number).padStart(2, "0") }}</span>
                  <div v-if="turn.user.systemPrompt" class="turn-system-wrap">
                    <button type="button" class="turn-system-btn" :aria-expanded="expandedSystemPrompts.has(turn.number)" @click="toggleSystemPrompt(turn.number)">
                      <span class="turn-system-caret" aria-hidden="true">{{ expandedSystemPrompts.has(turn.number) ? "▾" : "▸" }}</span>
                      <span class="turn-system-label">{{ turn.user.systemPrompt.label }}</span>
                    </button>
                    <div v-if="expandedSystemPrompts.has(turn.number)" class="body markdown prose turn-system-body" v-html="turn.user.html" />
                  </div>
                  <div v-else class="body markdown prose" v-html="turn.user.html" />
                </div>
                <div v-if="turn.progress.length || turn.replies.length" class="turn-body">
                  <div v-if="turn.progress.length" class="turn-progress">
                    <button type="button" class="turn-progress-btn" :aria-expanded="expandedProgress.has(turn.number)" @click="toggleTurnProgress(turn.number)">
                      {{ expandedProgress.has(turn.number) ? "▾" : "▸" }} {{ turn.progress.length }} 条过程记录
                    </button>
                    <div v-if="expandedProgress.has(turn.number)" class="turn-progress-list">
                      <div v-for="item in turn.progress" :key="item.index" class="bubble assistant">
                        <div class="markdown prose" v-html="item.html" />
                      </div>
                    </div>
                  </div>
                  <div v-for="reply in turn.replies" :key="reply.index" class="turn-reply bubble assistant">
                    <div class="body markdown prose" v-html="reply.html" />
                  </div>
                </div>
              </article>
            </div>
          </div>
        </div>
      </template>
    </section>
  </main>

  <div v-if="filePreviewOpen" class="file-preview-backdrop" @click.self="closeFilePreview">
    <section class="file-preview" role="dialog" aria-modal="true" aria-label="本地文件预览">
      <header class="file-preview-header"><strong>{{ filePreview?.path || "本地文件预览" }}</strong><button type="button" class="f act" @click="closeFilePreview">关闭</button></header>
      <div v-if="filePreviewLoading" class="file-preview-content">加载中...</div>
      <div v-else-if="filePreviewError" class="file-preview-content" role="alert">{{ filePreviewError }}</div>
      <template v-else-if="filePreview">
        <iframe v-if="['.html', '.htm'].includes(filePreview.extension)" class="file-preview-frame" title="HTML 文件预览" sandbox="" :srcdoc="htmlPreview(filePreview.content)" />
        <div v-else-if="['.md', '.markdown'].includes(filePreview.extension)" class="file-preview-content markdown" v-html="markdown.render(filePreview.content)" />
        <pre v-else class="file-preview-content file-preview-text">{{ filePreview.content }}</pre>
      </template>
    </section>
  </div>

  <div v-if="menu" ref="menuElement" class="menu show" role="listbox" tabindex="-1" :style="menu.style" @click.stop @keydown="menuKeydown">
    <button v-for="item in menu.items" :key="item.value" type="button" class="menu-option" role="option" :aria-selected="item.value === menu.value" @click="chooseMenu(item)"><span>{{ item.label }}</span><span class="check">✓</span></button>
  </div>

  <div v-if="clipboardError" role="alert">{{ clipboardError }}</div>
  <div v-if="error || notice" id="toast" class="show" :role="error ? 'alert' : 'status'">{{ error || notice }}</div>

  <aside v-if="preview" id="tip" ref="previewElement" class="show" :style="preview.style" @mouseenter="keepPreview" @mouseleave="schedulePreviewHide" @click="preview.kind === 'transcript' && previewLocalLink($event, preview.detail?.id)">
    <template v-if="preview.kind === 'text'">{{ preview.text }}</template>
    <template v-else-if="preview.detail">
      <div class="tiptitle">{{ preview.detail.name || preview.detail.first_msg || preview.detail.id }}</div>
      <div v-if="!preview.detail.messages.length" class="tipmsg">没有可展示的 user / assistant 文本消息</div>
      <div v-for="(message, index) in preview.detail.messages" :key="index" class="tipmsg" :class="message.role">
        <div class="tiprole">{{ message.role }}</div><div class="tiptext markdown" v-html="markdown.render(message.text)" />
      </div>
    </template>
    <template v-else>{{ preview.loading ? "加载对话预览..." : "加载失败" }}</template>
  </aside>

</template>

<style>
/* Python dashboard visual contract, ported without redesign. */
:root{--void:#0c0d12;--carbon:#12141b;--surface-subtle:#161922;--material:rgba(18,20,27,.86);--obsidian:#1b1e27;--graphite:#292d39;--smoke:#3d4251;
  --ash:#73798a;--fog:#9da4b6;--mist:#d2d6e0;--bone:#f2f3f7;--paper:#ffffff;--lime:#8b9cff;
  --lime-soft:rgba(139,156,255,.11);--lime-border:rgba(139,156,255,.26);
  --hover:rgba(139,156,255,.055);--chip:rgba(255,255,255,.055);
  --input-bg:rgba(255,255,255,.035);--input-line:rgba(255,255,255,.09);
  --code-bg:#171a24;--inline-code-bg:rgba(255,255,255,.075);--inline-code-border:rgba(255,255,255,.09);
  --mermaid-surface:#1f2433;--mermaid-border:#4f5873;--mermaid-group-bg:#12151f;--mermaid-group-border:#424b63;--mermaid-group-hdr:#1b202e;--mermaid-line:#848ca3;
  --table-stripe:rgba(255,255,255,.02);--table-head:rgba(255,255,255,.035);
  --font-mono:"Berkeley Mono",ui-monospace,"SF Mono","JetBrains Mono","Cascadia Code",Menlo,Consolas,monospace;
  --star-wash:rgba(139,156,255,.07);--ease-out:cubic-bezier(.23,1,.32,1);color-scheme:dark}
:root[data-theme=light]{--void:#f5f6f8;--carbon:#ffffff;--surface-subtle:#f8f9fb;--material:rgba(255,255,255,.88);--obsidian:#eceef3;--graphite:#dde0e7;
  --smoke:#bcc1cd;--ash:#73798a;--fog:#555c6d;--mist:#303442;--bone:#191b22;--paper:#101218;
  --lime:#596de8;--lime-soft:rgba(89,109,232,.075);--lime-border:rgba(89,109,232,.22);
  --hover:rgba(69,85,190,.045);--chip:rgba(30,35,50,.055);
  --input-bg:#fafbfc;--input-line:rgba(25,30,45,.12);
  --code-bg:#f6f7fa;--inline-code-bg:rgba(30,38,60,.06);--inline-code-border:rgba(30,38,60,.08);
  --mermaid-surface:#ffffff;--mermaid-border:#96a1b5;--mermaid-group-bg:#eef1f6;--mermaid-group-border:#a5afc2;--mermaid-group-hdr:#e2e6f0;--mermaid-line:#646d82;
  --table-stripe:rgba(24,30,48,.018);--table-head:#f7f8fb;
  --star-wash:rgba(89,109,232,.075);color-scheme:light}
*{box-sizing:border-box}
html{background:var(--void);transition:background-color 180ms ease}
body{background:radial-gradient(900px 460px at 16% -10%,color-mix(in srgb,var(--lime) 9%,transparent),transparent 65%),var(--void);
  color:var(--mist);margin:0;min-height:100vh;
  font:400 13px/1.5 Inter,"Inter Variable",-apple-system,BlinkMacSystemFont,"Segoe UI","PingFang SC","Microsoft YaHei",system-ui,sans-serif;
  font-feature-settings:"cv01" on,"ss03" on,"zero" on;font-optical-sizing:auto;
  transition:background-color 180ms ease,color 180ms ease}
button,input,select{font:inherit}
.mono{font-family:"Berkeley Mono",ui-monospace,"Cascadia Code",Consolas,monospace;
  font-variant-numeric:tabular-nums;letter-spacing:-.013em}
header{display:flex;align-items:center;justify-content:space-between;gap:24px;flex-wrap:wrap;
  padding:38px 32px 24px;max-width:1600px;margin:0 auto}
.brand{display:flex;align-items:center;gap:13px}
.mark{display:grid;place-items:center;width:38px;height:38px;border:1px solid color-mix(in srgb,var(--lime) 32%,var(--graphite));
  border-radius:11px;background:color-mix(in srgb,var(--lime) 10%,var(--carbon));color:var(--lime);
  font-size:15px;box-shadow:inset 0 1px 0 rgba(255,255,255,.08)}
h1{font-size:19px;line-height:1.2;font-weight:650;letter-spacing:-.025em;margin:0;color:var(--paper)}
.tagline{margin:3px 0 0;color:var(--ash);font-size:12px;letter-spacing:.005em}
.meta{color:var(--ash);font-size:12px;padding:7px 10px;border:1px solid var(--obsidian);
  border-radius:8px;background:var(--carbon)}
.meta strong{color:var(--paper);font-weight:600;font-variant-numeric:tabular-nums}
.chrome{position:sticky;top:12px;z-index:4;max-width:1760px;margin:0 auto 18px;
  border:1px solid color-mix(in srgb,var(--graphite) 76%,transparent);border-radius:15px;
  background:var(--material);backdrop-filter:blur(24px) saturate(160%);
  box-shadow:0 16px 44px rgba(0,0,0,.14),inset 0 1px 0 rgba(255,255,255,.055)}
.bar{display:flex;gap:8px;align-items:center;flex-wrap:wrap;padding:12px}
.searchbox{position:relative;display:flex;align-items:center;flex:1;min-width:280px}
.searchbox svg{position:absolute;left:11px;width:15px;height:15px;color:var(--ash);pointer-events:none}
.searchbox kbd{position:absolute;right:9px;min-width:20px;padding:1px 5px;border:1px solid var(--graphite);
  border-radius:5px;color:var(--ash);background:var(--carbon);font:500 10px/16px ui-monospace,monospace;text-align:center}
input[type=search]{width:100%;padding:9px 38px 9px 34px;font:inherit;color:var(--mist);
  border:1px solid var(--input-line);border-radius:9px;background:var(--input-bg);outline:none}
input[type=search]::placeholder{color:var(--ash)}
input[type=search]:focus{border-color:color-mix(in srgb,var(--lime) 65%,var(--graphite));
  box-shadow:0 0 0 3px color-mix(in srgb,var(--lime) 12%,transparent)}
.tabs,.search-modes{display:flex;align-items:center;gap:2px;padding:3px;border:1px solid var(--obsidian);border-radius:9px;background:color-mix(in srgb,var(--void) 76%,transparent)}
.f{padding:5px 10px;font:inherit;font-size:12px;border:none;border-radius:7px;
  background:none;color:var(--fog);cursor:pointer;transition:transform 140ms var(--ease-out),background-color 140ms ease,color 140ms ease}
.f.on{background:var(--chip);color:var(--paper);font-weight:560;box-shadow:0 1px 2px rgba(0,0,0,.16)}
.tabs .f::after{content:attr(data-count);margin-left:5px;color:var(--ash);font-size:10px;font-variant-numeric:tabular-nums}
.tabs .f.on::after{color:var(--fog)}
.f:active:not(:disabled){transform:scale(.97)}
.f:focus-visible,input:focus-visible,select:focus-visible{outline:2px solid var(--lime);outline-offset:2px}
.act{border:1px solid var(--graphite);border-radius:8px;background:var(--input-bg)}
#density.on{color:var(--paper);border-color:color-mix(in srgb,var(--lime) 40%,var(--graphite));
  background:color-mix(in srgb,var(--lime) 10%,var(--input-bg))}
.filter-toggle.on{color:var(--paper);border-color:color-mix(in srgb,var(--lime) 40%,var(--graphite));
  background:color-mix(in srgb,var(--lime) 10%,var(--input-bg))}
.filter-count{display:inline-grid;place-items:center;min-width:17px;height:17px;margin-left:5px;padding:0 5px;
  border-radius:999px;background:var(--lime);color:var(--void);font-size:10px;font-weight:700}
main{max-width:1760px;margin:0 auto;padding:0 32px 56px}
main.in-detail{max-width:none;padding:0 0 96px;min-height:100vh;background:var(--void)}
.source-diagnostics{margin:12px 0;color:var(--ash);font-size:12px;overflow-wrap:anywhere}
.source-diagnostics summary{cursor:pointer}
.source-label{max-width:140px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:11px;color:var(--ash)}
.nm[aria-disabled="true"]{cursor:default}
.nm[aria-disabled="true"]:empty::after{content:""}
#list{overflow-x:auto;border:1px solid var(--obsidian);border-radius:14px;background:var(--carbon);
  box-shadow:0 16px 40px rgba(0,0,0,.08)}
table{width:100%;min-width:1040px;border-collapse:collapse;table-layout:fixed}
col.c-star{width:36px}col.c-date{width:92px}col.c-model{width:176px}
col.c-stat{width:72px}col.c-path{width:190px}col.c-ops{width:176px}
.select-button{display:inline-flex;align-items:center;justify-content:space-between;gap:8px;max-width:240px;height:34px;
  padding:0 10px;border:1px solid var(--input-line);border-radius:9px;background:var(--input-bg);
  color:var(--fog);font:inherit;font-size:12px;cursor:pointer;white-space:nowrap}
.select-button .select-label{overflow:hidden;text-overflow:ellipsis}
.select-button svg{width:12px;height:12px;flex:none;transition:transform 140ms var(--ease-out)}
.select-button[aria-expanded=true]{border-color:color-mix(in srgb,var(--lime) 55%,var(--graphite));color:var(--paper)}
.select-button[aria-expanded=true] svg{transform:rotate(180deg)}
.select-button:focus-visible,.status:focus-visible{outline:2px solid var(--lime);outline-offset:2px}
#pathButton{width:240px}
.bar3{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:10px 12px 11px;
  border-top:1px solid color-mix(in srgb,var(--graphite) 70%,transparent)}
.bar3-label{margin-right:2px;color:var(--ash);font-size:10px;text-transform:uppercase;letter-spacing:.06em}
.chip{display:inline-flex;align-items:center;gap:6px;height:25px;padding:0 9px;border:1px solid var(--input-line);
  border-radius:999px;background:var(--input-bg);color:var(--fog);font:inherit;font-size:11.5px;cursor:pointer;
  white-space:nowrap;transition:color 140ms ease,border-color 140ms ease,background-color 140ms ease}
.chip .n{color:var(--ash);font-family:ui-monospace,monospace;font-size:10px;font-variant-numeric:tabular-nums}
.chip.on{border-color:color-mix(in srgb,var(--lime) 46%,transparent);color:var(--paper);
  background:color-mix(in srgb,var(--lime) 12%,transparent)}
.chip.on .n{color:var(--lime)}
.chip.more{border-style:dashed;color:var(--ash)}
.chip:focus-visible{outline:2px solid var(--lime);outline-offset:2px}
.bar2{display:flex;gap:6px;align-items:center;flex-wrap:wrap;padding:11px 12px 12px;
  color:var(--ash);font-size:11px;border-top:1px solid color-mix(in srgb,var(--graphite) 70%,transparent)}
.resume-blocked{color:var(--fog);font-size:11px}
#resumeCutoffHelp{color:var(--fog);font-size:11px}
.bar2 label{margin-left:10px;text-transform:uppercase;letter-spacing:.04em}
.bar2 input{padding:6px 8px;font:inherit;font-size:12px;color:var(--mist);
  border:1px solid var(--input-line);border-radius:7px;background:var(--input-bg);outline:none}
.bar2 .select-button{height:30px;min-width:112px;border-radius:7px}
.bar2 input[type=number]{width:76px}
.bar2 input:focus{border-color:var(--lime)}
th{text-align:left;height:44px;font-size:10px;font-weight:600;line-height:1;color:var(--ash);position:sticky;top:0;z-index:1;
  padding:0 10px;vertical-align:middle;border-bottom:1px solid var(--graphite);cursor:pointer;user-select:none;white-space:nowrap;
  text-transform:uppercase;letter-spacing:.055em;background:var(--carbon)}
th.s-asc::after{content:" ↑";color:var(--mist)}
th.s-desc::after{content:" ↓";color:var(--mist)}
.rs{position:absolute;top:0;right:-3px;width:7px;height:100%;cursor:col-resize;z-index:1}
.rs:hover,.rs.on{border-right:2px solid var(--lime)}
th.num{text-align:right}
th.action-head{text-align:center;padding-left:0;padding-right:0}
td{height:56px;padding:9px 10px;border-bottom:1px solid var(--obsidian);vertical-align:middle;
  overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
td.num{text-align:right}
tr.row{cursor:pointer}
tr.pending{opacity:.72}
.empty{padding:48px 8px;color:var(--ash);text-align:center}
tr.row.starred td{background:var(--star-wash)}
.dt,.model-name{font-family:"Berkeley Mono",ui-monospace,"Cascadia Code",Consolas,monospace;
  font-size:12px;color:var(--ash);letter-spacing:-.013em}
.model-name{margin-left:7px}
.line1{display:flex;align-items:baseline;gap:9px;min-width:0}
.line1 .nm{flex:1;min-width:0;cursor:text}
table.compact td{height:40px}
.line2{margin-top:2px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-size:12px}
.note-slot{flex:none;max-width:180px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
  color:var(--ash);font-size:11px;cursor:text}
.note-slot:empty::after{content:"+ 备注";color:var(--smoke);transition:opacity 120ms ease}
td.opscell{padding-right:6px}
.ops{display:flex;align-items:center;justify-content:flex-end;gap:3px}
.iconbtn{display:inline-grid;grid-auto-flow:column;place-items:center;gap:3px;min-width:28px;height:28px;padding:0 6px;
  border:0;border-radius:7px;background:transparent;color:var(--ash);font:inherit;cursor:pointer;
  transition:transform 120ms var(--ease-out),background-color 120ms ease,color 120ms ease,opacity 130ms ease}
.iconbtn svg{width:14px;height:14px}
.iconbtn:active{transform:scale(.94)}
.iconbtn:disabled{cursor:wait}
.iconbtn:focus-visible{outline:2px solid var(--lime);outline-offset:-1px}
.iconbtn.copied{color:#6fd49b;opacity:1}
.hoveronly{transition:opacity 130ms ease}
.tool-pill{display:inline-flex;align-items:center;padding:2px 6px;border-radius:5px;
  background:var(--chip);color:var(--fog);font:600 10px/16px ui-monospace,monospace;letter-spacing:.01em}
.tool-pill.codex{color:#aab5ff;background:rgba(139,156,255,.1)}
.tool-pill.claude{color:#e9a884;background:rgba(222,137,91,.1)}
.tool-pill.pi{color:#76d5b0;background:rgba(77,190,147,.1)}
.tool-pill.agy{color:#7dd3fc;background:rgba(56,189,248,.11)}
.tool-pill.agy-app{color:#c4b5fd;background:rgba(167,139,250,.13)}
td.starcell{padding-left:3px;padding-right:3px;text-align:center}
.rowbtn{display:inline-grid;place-items:center;min-width:28px;height:28px;padding:0 7px;border:0;border-radius:7px;
  background:transparent;color:var(--ash);font:inherit;font-size:11px;cursor:pointer;
  transition:transform 120ms var(--ease-out),background-color 120ms ease,color 120ms ease}
.rowbtn:active{transform:scale(.94)}
.rowbtn:focus-visible{outline:2px solid var(--lime);outline-offset:1px}
.rowbtn:disabled{cursor:wait}
.starbtn{padding:0;font-size:15px;color:var(--smoke)}
tr.starred .starbtn{color:var(--lime)}
.nm{font-weight:560;color:var(--paper)}
.nm:empty::after{content:"点击命名";color:var(--smoke);font-weight:400;transition:opacity 120ms ease}
.name-text{display:block;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
.cell-input{display:block;width:100%;height:30px;margin:-3px -5px;padding:4px 6px;border:1px solid var(--lime);
  border-radius:6px;background:var(--input-bg);color:var(--paper);font:inherit;outline:none;
  box-shadow:0 0 0 3px color-mix(in srgb,var(--lime) 12%,transparent)}
tr.archived td{opacity:.6}
tr.row.pinned td:first-child{box-shadow:inset 2px 0 0 color-mix(in srgb,var(--lime) 70%,transparent)}
tr.pinned .pinbtn{color:var(--lime)}
#detail{min-height:100vh;background:var(--void)}
#detail.resizing{user-select:none;cursor:ew-resize}
#detail .detail-topbar{display:block;max-width:none;margin:0;padding:0;position:sticky;top:0;z-index:10;
  background:var(--material);backdrop-filter:blur(20px) saturate(160%);border-bottom:1px solid var(--obsidian)}
#detail .detail-topbar-inner{max-width:min(calc(100vw - 16px),calc(var(--detail-width,880px) + 328px));margin:0 auto;height:50px;padding:0 24px;
  display:flex;align-items:center;justify-content:space-between;gap:16px}
#detail .detail-top-left{display:flex;align-items:center;gap:10px;min-width:0}
#detail .detail-top-left .tool-pill{flex:none}
#detail .detail-icon-btn{display:inline-grid;place-items:center;width:30px;height:30px;padding:0;border:0;border-radius:8px;
  background:transparent;color:var(--fog);cursor:pointer;flex:none;
  transition:background-color 120ms ease,color 120ms ease}
#detail .detail-icon-btn:hover{background:var(--chip);color:var(--paper)}
#detail .detail-icon-btn:focus-visible{outline:2px solid var(--lime);outline-offset:2px}
#detail .detail-icon-btn svg{width:16px;height:16px}
#detail .detail-rail-toggle.active{color:var(--paper);background:var(--chip)}
#detail .detail-top-divider{width:1px;height:14px;background:var(--obsidian);margin:0 2px;flex:none}
#detail .detail-top-title{font-size:14px;font-weight:600;letter-spacing:-.015em;color:var(--paper);
  white-space:nowrap;overflow:hidden;text-overflow:ellipsis;min-width:0}
#detail .detail-top-right{display:flex;align-items:center;gap:4px;flex:none}
#detail .detail-action{height:28px;padding:0 10px;border:0;border-radius:7px;background:transparent;
  color:var(--fog);font-size:12px;font-weight:500;cursor:pointer;white-space:nowrap;
  transition:background-color 120ms ease,color 120ms ease}
#detail .detail-action:hover:not(:disabled){background:var(--chip);color:var(--paper)}
#detail .detail-action:focus-visible{outline:2px solid var(--lime);outline-offset:2px}
#detail .detail-action.accent{color:var(--lime)}
#detail .detail-action.accent:hover:not(:disabled){background:var(--lime-soft)}
#detail .detail-action:disabled{opacity:.4;cursor:default}

#detail .detail-shell{max-width:min(calc(100vw - 16px),calc(var(--detail-width,880px) + 328px));margin:0 auto;padding:24px 24px 0;
  display:grid;grid-template-columns:244px minmax(0,1fr);gap:36px;align-items:start}
#detail .detail-shell.rail-collapsed{max-width:min(calc(100vw - 16px),calc(var(--detail-width,880px) + 48px));grid-template-columns:minmax(0,1fr)}
#detail .detail-shell.rail-collapsed .detail-rail{display:none}
#detail .detail-shell.rail-collapsed .detail-content{margin:0 auto;width:100%}

#detail .detail-rail{position:sticky;top:72px;max-height:calc(100vh - 104px);
  display:flex;flex-direction:column;gap:10px}
#detail .detail-filter-wrap{position:relative}
#detail .detail-filter-wrap svg{position:absolute;left:10px;top:50%;transform:translateY(-50%);
  width:13px;height:13px;color:var(--ash);pointer-events:none}
#detail .detail-filter-input{width:100%;height:32px;padding:0 10px 0 30px;border:1px solid transparent;border-radius:8px;
  background:color-mix(in srgb,var(--carbon) 76%,transparent);color:var(--mist);font-size:12.5px;outline:none;box-shadow:none;
  transition:border-color 140ms ease,background-color 140ms ease}
#detail .detail-filter-input::placeholder{color:var(--ash)}
#detail .detail-filter-input:hover{background:var(--carbon)}
#detail .detail-filter-input:focus{background:var(--carbon);border-color:var(--lime-border);box-shadow:none}
#detail .detail-outline-list{flex:1;min-height:0;overflow-y:auto;padding:2px 4px 2px 0;
  display:grid;gap:2px;align-content:start}
#detail .detail-nav-item{position:relative;display:grid;grid-template-columns:28px minmax(0,1fr);gap:6px;align-items:baseline;
  width:100%;padding:8px 10px;border:0;border-radius:8px;background:transparent;color:var(--fog);
  text-align:left;cursor:pointer;transition:background-color 120ms ease,color 120ms ease}
#detail .detail-nav-item.is-system{color:var(--ash)}
#detail .detail-nav-item:hover{background:color-mix(in srgb,var(--carbon) 82%,transparent);color:var(--paper)}
#detail .detail-nav-item:focus-visible{outline:2px solid var(--lime);outline-offset:-2px}
#detail .detail-nav-item.active{background:var(--carbon);color:var(--paper);box-shadow:0 1px 4px rgba(18,22,34,.05)}
#detail .detail-nav-item.active::before{content:"";position:absolute;left:0;top:8px;bottom:8px;width:2.5px;
  border-radius:2px;background:var(--lime)}
#detail .detail-nav-item.active .detail-nav-num{color:var(--lime);font-weight:650}
#detail .detail-nav-num{font:500 10.5px/1.45 var(--font-mono);color:var(--ash)}
#detail .detail-nav-text{font-size:12.5px;line-height:1.48;display:-webkit-box;-webkit-line-clamp:2;
  -webkit-box-orient:vertical;overflow:hidden}
#detail .detail-nav-empty{padding:14px;text-align:center;color:var(--ash);font-size:12px}

#detail .detail-content{position:relative;min-width:0;max-width:var(--detail-width,880px);width:100%;display:grid;gap:20px}
#detail .detail-resize-handle{position:absolute;top:0;right:-14px;bottom:0;width:16px;cursor:ew-resize;z-index:3}
#detail .detail-resize-handle::after{content:"";position:absolute;top:24px;bottom:24px;left:7px;width:2px;border-radius:2px;
  background:var(--lime);opacity:0;transition:opacity 140ms ease}
#detail .detail-resize-handle:hover::after,#detail .detail-resize-handle.on::after{opacity:.55}
#detail .detail-resize-badge{position:fixed;top:62px;right:24px;z-index:20;padding:4px 9px;border-radius:7px;
  background:var(--bone);color:var(--void);font-size:11px;font-weight:600;pointer-events:none;
  box-shadow:0 6px 20px rgba(0,0,0,.18)}
#detail .detail-meta{display:flex;flex-wrap:wrap;align-items:center;gap:6px 10px;padding:0 4px 2px;
  font-size:11.5px;color:var(--ash)}
#detail .detail-meta-dot{opacity:.45;user-select:none}
#detail .detail-meta-path{overflow:hidden;text-overflow:ellipsis;white-space:nowrap;max-width:360px}
#detail .detail-notices{display:grid;gap:8px;padding:0 4px}
#detail .detail-notices p{margin:0;font-size:12px;line-height:1.55}
#detail .detail-hint{color:var(--fog)}
#detail .detail-copies{display:flex;align-items:center;gap:6px;flex-wrap:wrap;font-size:12px;color:var(--ash)}

#detail .detail-turns{display:grid;gap:24px}
#detail .turn-card{border:1px solid var(--obsidian);border-radius:14px;background:var(--carbon);
  overflow:hidden;scroll-margin-top:72px}
#detail .turn-prompt{padding:16px 28px;background:color-mix(in srgb,var(--lime) 10%,var(--carbon));
  border-bottom:1px solid color-mix(in srgb,var(--lime) 20%,var(--obsidian));
  display:grid;grid-template-columns:28px minmax(0,1fr);gap:10px;align-items:baseline}
#detail .turn-prompt.is-system{background:var(--surface-subtle);border-bottom-color:var(--obsidian)}
#detail .turn-prompt.is-collapsed{padding:11px 28px}
#detail .turn-prompt:last-child{border-bottom:0}
#detail .turn-num{font:600 11px/1 var(--font-mono);color:var(--ash);user-select:none}
#detail .turn-prompt:not(.is-system) .turn-num{color:var(--lime)}
#detail .turn-prompt .prose{--prose-size:14.5px;--prose-lh:1.68;color:var(--paper);font-weight:460}
#detail .turn-system-wrap{min-width:0}
#detail .turn-system-btn{display:inline-flex;align-items:baseline;gap:7px;max-width:100%;padding:1px 0;border:0;
  background:transparent;color:var(--ash);font-size:12.5px;line-height:1.5;text-align:left;cursor:pointer;
  transition:color 120ms ease}
#detail .turn-system-btn:hover{color:var(--fog)}
#detail .turn-system-btn:focus-visible{outline:2px solid var(--lime);outline-offset:2px;border-radius:4px}
#detail .turn-system-caret{flex:none;font-size:11px}
#detail .turn-system-label{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
#detail .turn-system-body{margin-top:12px;padding-top:12px;border-top:1px solid var(--obsidian);
  --prose-size:13.5px;--prose-lh:1.68;color:var(--fog);font-weight:400}
#detail .turn-body{padding:24px 28px 28px}
#detail .turn-progress{margin-bottom:16px}
#detail .turn-progress-btn{display:inline-flex;align-items:center;gap:6px;border:0;background:transparent;
  color:var(--ash);font-size:12px;cursor:pointer;padding:2px 0;transition:color 120ms ease}
#detail .turn-progress-btn:hover{color:var(--fog)}
#detail .turn-progress-btn:focus-visible{outline:2px solid var(--lime);outline-offset:2px;border-radius:4px}
#detail .turn-progress-list{margin-top:8px;padding:2px 0 2px 12px;border-left:2px solid var(--obsidian);
  display:grid;gap:8px}
#detail .turn-progress-list .prose{--prose-size:12.5px;--prose-lh:1.62;color:var(--ash)}
#detail .turn-reply + .turn-reply{margin-top:20px;padding-top:20px;border-top:1px dashed var(--obsidian)}
#detail .prose{color:var(--mist);font-size:var(--prose-size,15px);line-height:var(--prose-lh,1.78);
  word-break:break-word;overflow-wrap:anywhere}
#detail .prose > :first-child{margin-top:0}
#detail .prose > :last-child{margin-bottom:0}
#detail .prose p{margin:0 0 .9em}
#detail .prose strong{color:var(--paper);font-weight:620}
#detail .prose h1,#detail .prose h2,#detail .prose h3,#detail .prose h4{color:var(--paper);
  letter-spacing:-.02em;line-height:1.35;font-weight:650}
#detail .prose h1{font-size:1.34em;margin:1.5em 0 .65em}
#detail .prose h2{font-size:1.22em;margin:1.65em 0 .7em;padding-bottom:.35em;border-bottom:1px solid var(--obsidian)}
#detail .prose h3{font-size:1.07em;margin:1.35em 0 .5em}
#detail .prose h4{font-size:.98em;margin:1.1em 0 .4em;color:var(--fog)}
#detail .prose ul,#detail .prose ol{margin:.65em 0 1em;padding-left:1.55em}
#detail .prose li{margin:.42em 0;padding-left:.2em}
#detail .prose li::marker{color:var(--ash);font-weight:500}
#detail .prose li > p{margin:.35em 0}
#detail .prose blockquote{margin:.9em 0;padding:.55em 0 .55em 1em;border-left:3px solid var(--lime-border);
  color:var(--fog);background:var(--surface-subtle);border-radius:0 8px 8px 0}
#detail .prose a{color:var(--lime);text-decoration:underline;
  text-decoration-color:color-mix(in srgb,var(--lime) 38%,transparent);text-underline-offset:3px}
#detail .prose a:hover{text-decoration-color:var(--lime)}
#detail .prose hr{border:0;border-top:1px solid var(--obsidian);margin:1.5em 0}
#detail .prose :not(pre) > code{font-family:var(--font-mono);font-size:.85em;line-height:1.35;
  padding:.14em .42em;border-radius:5px;background:var(--inline-code-bg);
  border:1px solid var(--inline-code-border);color:var(--bone);word-break:break-word;vertical-align:.02em}
#detail .prose .code-block{position:relative;margin:1.05em 0 1.2em;border:1px solid var(--obsidian);
  border-radius:10px;background:var(--code-bg);overflow:hidden}
#detail .prose .code-copy{position:absolute;top:8px;right:8px;z-index:1;display:inline-grid;place-items:center;
  width:28px;height:28px;padding:0;border:1px solid var(--obsidian);border-radius:7px;
  background:var(--carbon);color:var(--ash);cursor:pointer;opacity:0;
  transition:opacity 140ms ease,color 120ms ease,border-color 120ms ease}
#detail .prose .code-block:hover .code-copy,
#detail .prose .code-copy:focus-visible,
#detail .prose .code-copy.copied{opacity:1}
#detail .prose .code-copy:hover{color:var(--paper);border-color:var(--graphite)}
#detail .prose .code-copy:focus-visible{outline:2px solid var(--lime);outline-offset:1px}
#detail .prose .code-copy.copied{color:#3fb97c;border-color:color-mix(in srgb,#3fb97c 40%,var(--obsidian))}
#detail .prose .mermaid-toolbar{position:absolute;top:8px;right:8px;z-index:1;display:inline-flex;align-items:center;gap:6px}
#detail .prose .mermaid-toolbar .code-copy{position:static}
#detail .prose .mermaid-toggle{height:28px;padding:0 9px;border:1px solid var(--obsidian);border-radius:7px;
  background:var(--carbon);color:var(--ash);font-size:11.5px;line-height:1;cursor:pointer;opacity:0;
  transition:opacity 140ms ease,color 120ms ease,border-color 120ms ease}
#detail .prose .mermaid-block:hover .mermaid-toggle,
#detail .prose .mermaid-toggle:focus-visible,
#detail .prose .mermaid-block[data-mermaid-mode="source"] .mermaid-toggle{opacity:1}
#detail .prose .mermaid-toggle:hover{color:var(--paper);border-color:var(--graphite)}
#detail .prose .mermaid-block:not([data-mermaid-state="rendered"]) .mermaid-toggle,
#detail .prose .mermaid-block:not([data-mermaid-state="rendered"]) .mermaid-stage{display:none}
#detail .prose .mermaid-block[data-mermaid-state="rendered"]:not([data-mermaid-mode="source"]) pre{display:none}
#detail .prose .mermaid-block[data-mermaid-mode="source"] .mermaid-stage{display:none}
#detail .prose .mermaid-stage{padding:18px 16px 14px;overflow-x:auto}
#detail .prose .mermaid-stage svg{display:block;max-width:100%;height:auto;margin:0 auto}
#detail .prose .mermaid-stage svg g.subgraph>rect:first-child{fill:var(--mermaid-group-bg);stroke:var(--mermaid-group-border);stroke-width:1.45px}
#detail .prose .mermaid-stage svg g.subgraph>rect:nth-child(2){fill:var(--mermaid-group-hdr);stroke:var(--mermaid-group-border);stroke-width:1.45px}
#detail .prose .mermaid-stage svg g.node rect,
#detail .prose .mermaid-stage svg g.node polygon,
#detail .prose .mermaid-stage svg g.node circle,
#detail .prose .mermaid-stage svg g.node ellipse,
#detail .prose .mermaid-stage svg g.node path{stroke:var(--mermaid-border);stroke-width:1.35px}
#detail .prose .mermaid-stage svg g.node rect{rx:6px;ry:6px}
#detail .prose .mermaid-stage svg g.node{filter:drop-shadow(0 1px 2px rgba(16,18,24,.07))}
#detail .prose .mermaid-stage svg polyline.edge{stroke-width:1.3px}
.math-block{margin:1em 0 1.15em;padding:12px 16px;overflow-x:auto;text-align:center;
  border:1px solid var(--obsidian);border-radius:10px;background:var(--code-bg);color:var(--paper)}
.math-block .math-stage{display:block;font-size:1.08em;line-height:1.5}
.math-block .math-source{display:block;text-align:left;white-space:pre-wrap;font-family:var(--font-mono);
  font-size:12.5px;line-height:1.5;color:var(--bone);background:none;border:0;padding:0}
.math-inline{display:inline;vertical-align:baseline}
.math-inline.math-inline-display{display:block;margin:.6em 0;text-align:center;overflow-x:auto}
.math-inline .math-source{font-family:var(--font-mono);font-size:.9em}
[data-math-state="rendered"]>.math-source{display:none}
[data-math-state]:not([data-math-state="rendered"])>.math-stage{display:none}
.math-stage math{color:inherit;font-size:1em}
.math-stage mfrac{padding:0 .12em}
#detail .prose pre{margin:0;padding:15px 18px;overflow-x:auto;border-radius:0;background:transparent;
  font-family:var(--font-mono);font-size:12.5px;line-height:1.48;color:var(--bone);white-space:pre}
#detail .prose pre code{font-family:inherit;font-size:inherit;background:none;border:0;padding:0}
#detail .prose .md-table-wrap{margin:1em 0 1.15em;overflow-x:auto;border:1px solid var(--obsidian);
  border-radius:10px;background:var(--carbon)}
#detail .prose table{width:100%;min-width:0;border-collapse:collapse;font-size:.91em;line-height:1.58;table-layout:auto}
#detail .prose thead th{position:static;z-index:auto;height:auto;text-align:left;padding:9px 13px;
  font-size:11.5px;font-weight:620;line-height:1.4;text-transform:none;letter-spacing:.02em;
  color:var(--fog);background:var(--table-head);border-bottom:1px solid var(--graphite);
  white-space:nowrap;cursor:default;user-select:text}
#detail .prose thead th:hover{color:var(--fog)}
#detail .prose tbody td{height:auto;padding:9px 13px;vertical-align:top;border-bottom:1px solid var(--obsidian);
  color:var(--mist);overflow:visible;text-overflow:clip;white-space:normal;word-break:break-word}
#detail .prose tbody tr:last-child td{border-bottom:0}
#detail .prose tbody tr:nth-child(even) td{background:var(--table-stripe)}
#detail .prose tbody td:first-child{white-space:nowrap}
#detail .prose tbody td code{font-size:.85em;line-height:1.5}
.sz{font:11px ui-monospace,"Cascadia Code",Consolas,monospace;opacity:.6}
.status{display:inline-grid;max-width:100%;padding:0;border:0;background:none;font:inherit;vertical-align:middle;cursor:pointer}
.status span{display:inline-flex;align-items:center;gap:6px;min-width:0;height:22px;
  padding:0 7px;border:1px solid color-mix(in srgb,var(--sc) 28%,transparent);
  border-radius:9999px;background:color-mix(in srgb,var(--sc) 9%,transparent);
  color:var(--sc);font-size:11px;font-weight:510;letter-spacing:-.01em;line-height:1;
  box-shadow:inset 0 1px 0 rgba(255,255,255,.04)}
.status span::before{content:"";width:5px;height:5px;border-radius:9999px;background:var(--sc);
  box-shadow:0 0 0 2px color-mix(in srgb,var(--sc) 9%,transparent)}
.status .none::before{background:var(--smoke)}
.status:hover span,.status:focus-within span{border-color:var(--sc);
  background:color-mix(in srgb,var(--sc) 13%,transparent)}
.menu{position:fixed;z-index:12;min-width:150px;max-width:min(360px,calc(100vw - 24px));max-height:min(360px,calc(100vh - 24px));
  overflow-x:hidden;overflow-y:auto;padding:5px;visibility:hidden;opacity:0;transform:scale(.98);pointer-events:none;
  border:1px solid var(--graphite);border-radius:12px;background:var(--material);backdrop-filter:blur(24px) saturate(160%);
  box-shadow:0 20px 60px rgba(0,0,0,.34),inset 0 1px 0 rgba(255,255,255,.055);
  transform-origin:top left;transition:opacity 130ms var(--ease-out),transform 130ms var(--ease-out)}
.menu.show{visibility:visible;opacity:1;transform:scale(1);pointer-events:auto}
.menu-option{display:flex;align-items:center;justify-content:space-between;gap:12px;width:100%;min-height:34px;
  padding:7px 9px;border:0;border-radius:8px;background:transparent;color:var(--mist);font:inherit;font-size:12px;
  text-align:left;white-space:nowrap;cursor:pointer}
.menu-option>span:first-child{min-width:0;overflow:hidden;text-overflow:ellipsis}
.menu-option .check{width:14px;color:var(--lime);opacity:0;text-align:center}
.menu-option[aria-selected=true]{background:var(--chip);color:var(--paper)}
.menu-option[aria-selected=true] .check{opacity:1}
.menu-option:focus-visible{outline:2px solid var(--lime);outline-offset:-2px}
.msg{cursor:pointer;color:var(--fog)}
.p{color:var(--ash);font-size:12px;font-family:"Berkeley Mono",ui-monospace,Consolas,monospace;letter-spacing:-.013em}
.foot{display:flex;align-items:center;gap:10px;color:var(--ash);font-size:11px;padding:14px 16px}
.foot-more{background:transparent;border:1px solid var(--graphite);color:var(--mist);font:inherit;font-size:11px;padding:3px 10px;border-radius:6px;cursor:pointer;transition:border-color .15s,color .15s}
.foot-more:hover:not(:disabled){border-color:color-mix(in srgb,var(--lime) 65%,var(--graphite));color:var(--lime)}
.foot-more:disabled{opacity:.55;cursor:default}
.pager{display:flex;align-items:center;justify-content:center;gap:8px;padding:0 16px 16px;color:var(--ash)}
.pager button:disabled{opacity:.4;cursor:default}
#tip{position:fixed;max-width:min(820px,calc(100vw - 24px));max-height:70vh;overflow:auto;
  visibility:hidden;opacity:0;transform:scale(.985);pointer-events:none;z-index:5;overscroll-behavior:contain;
  background:var(--material);backdrop-filter:blur(24px) saturate(150%);border:1px solid var(--graphite);color:var(--mist);
  padding:12px 14px;border-radius:11px;font-size:12px;line-height:1.65;
  white-space:pre-wrap;word-break:break-all;box-shadow:0 18px 55px rgba(0,0,0,.36);
  transition:opacity 110ms var(--ease-out),transform 110ms var(--ease-out)}
#tip.show{visibility:visible;opacity:1;transform:scale(1);pointer-events:auto}
.tiptitle{font-weight:600;color:var(--paper);margin-bottom:8px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
.tipmsg{padding:9px 11px;margin-top:8px;border:1px solid var(--obsidian);border-radius:10px 10px 10px 3px;
  background:var(--carbon);white-space:normal;word-break:break-word}
.tipmsg.user{margin-left:36px;border-radius:10px 10px 3px 10px;
  border-color:color-mix(in srgb,var(--lime) 22%,var(--obsidian));
  background:color-mix(in srgb,var(--lime) 9%,var(--carbon))}
.tipmsg.assistant{margin-right:36px}
.tiprole{display:inline-flex;align-items:center;padding:2px 6px;border-radius:9999px;font-size:9px;font-weight:700;
  line-height:1;letter-spacing:.07em;text-transform:uppercase;color:var(--fog);background:var(--chip);margin-bottom:6px}
.tipmsg.user .tiprole{color:var(--lime);background:color-mix(in srgb,var(--lime) 12%,transparent)}
.tiptext{color:var(--mist);line-height:1.6}
#toast{position:fixed;bottom:24px;left:50%;transform:translate(-50%,8px);opacity:0;z-index:20;
  background:var(--bone);color:var(--void);padding:8px 14px;border-radius:9px;font-size:12px;font-weight:600;
  box-shadow:0 12px 36px rgba(0,0,0,.3);pointer-events:none;
  transition:opacity 160ms var(--ease-out),transform 160ms var(--ease-out)}
#toast.show{opacity:1;transform:translate(-50%,0)}
.markdown>:first-child{margin-top:0}.markdown>:last-child{margin-bottom:0}
.markdown p{margin:.35em 0}.markdown ul,.markdown ol{margin:.45em 0;padding-left:1.6em}
.markdown a{color:var(--lime)}.markdown img{max-width:100%}
.markdown pre{overflow:auto;padding:10px;border-radius:8px;background:color-mix(in srgb,var(--lime) 7%,var(--void));white-space:pre}
.markdown code{font-family:ui-monospace,"Cascadia Code",Consolas,monospace}
.markdown table{width:auto;min-width:0;table-layout:auto}.markdown th,.markdown td{height:auto;padding:5px 7px;white-space:normal}
@media (hover:hover) and (pointer:fine){
  .f:hover{background:var(--chip);color:var(--paper)}
  th:hover{color:var(--mist)}
  tr.row:hover td{background:var(--hover)}
  .rowbtn:hover,.iconbtn:hover{background:var(--chip);color:var(--paper)}
  .hoveronly,.nm:empty::after,.note-slot:empty::after{opacity:0}
  tr.row:hover .hoveronly,tr.row:focus-within .hoveronly,.hoveronly:focus-visible,
  tr.row:hover .nm:empty::after,tr.row:hover .note-slot:empty::after{opacity:1}
  .menu-option:hover{background:var(--chip);color:var(--paper)}
  .chip:hover{border-color:var(--smoke);color:var(--paper)}
}
@media (hover:none){
  #detail .prose .code-copy{opacity:.85}
}
@media (max-width:960px){
  #detail .detail-shell{grid-template-columns:minmax(0,1fr);gap:16px;padding:18px 18px 0}
  #detail .detail-rail{position:static;max-height:220px}
  #detail .detail-content{margin:0 auto}
  #detail .detail-resize-handle{display:none}
}
@media (max-width:760px){
  header{padding:24px 16px 18px}.meta{width:100%}.chrome{top:8px;margin:0 12px 14px}
  main{padding:0 12px 36px}.searchbox{min-width:100%}.tabs{order:3;width:100%;overflow-x:auto}
  #detail .detail-topbar-inner{padding:0 14px;gap:10px}
  #detail .detail-shell{padding:14px 12px 0}
  #detail .turn-prompt{padding:14px 18px}
  #detail .turn-body{padding:18px 18px 22px}
}
@media (prefers-reduced-motion:reduce){
  html,body{transition:background-color 120ms ease,color 120ms ease}
  .f,.rowbtn,.iconbtn{transition:background-color 120ms ease,color 120ms ease,opacity 120ms ease}
  .f:active:not(:disabled),.rowbtn:active,.iconbtn:active{transform:none}
  .select-button svg{transition:none}
  .menu,#tip{transform:none;transition:opacity 120ms ease}
  #toast,#toast.show{transform:translateX(-50%);transition:opacity 120ms ease}
  #detail .detail-icon-btn,#detail .detail-action,#detail .detail-nav-item,
  #detail .detail-filter-input,#detail .prose .code-copy{transition:none}
}
@media (prefers-reduced-transparency:reduce){.chrome,.menu,#tip,#detail .detail-topbar{background:var(--carbon);backdrop-filter:none}}
@media (prefers-contrast:more){.chrome,.menu,#tip,#list,#detail .detail-topbar,#detail .turn-card,#detail .prose .code-block,#detail .prose .md-table-wrap{border-color:var(--fog)}}
</style>

<style>
.file-preview-backdrop{position:fixed;inset:0;z-index:1000;background:rgba(0,0,0,.55);display:flex;align-items:center;justify-content:center;padding:24px}.file-preview{display:flex;flex-direction:column;width:min(1100px,100%);height:min(850px,90vh);background:var(--material);color:var(--paper);border:1px solid var(--graphite);border-radius:12px;overflow:hidden}.file-preview-header{display:flex;align-items:center;gap:16px;padding:14px 18px;border-bottom:1px solid var(--graphite)}.file-preview-header strong{flex:1;overflow-wrap:anywhere}.file-preview-content{flex:1;overflow:auto;padding:20px;margin:0}.file-preview-text{white-space:pre-wrap;overflow-wrap:anywhere;font:13px/1.6 ui-monospace,monospace}.file-preview-frame{flex:1;width:100%;border:0;background:white}
</style>
