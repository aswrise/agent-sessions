const MAX_CACHE_ENTRIES = 64;
const svgCache = new Map<string, string>();
let loaderPromise: Promise<typeof import("beautiful-mermaid")> | null = null;

function loadRenderer(): Promise<typeof import("beautiful-mermaid")> {
  if (!loaderPromise) {
    loaderPromise = import("beautiful-mermaid");
  }
  return loaderPromise;
}

export function clearMermaidCache(): void {
  svgCache.clear();
}

/**
 * Lazily loads `beautiful-mermaid` on first diagram and renders pure SVG using
 * page CSS variables so light/dark themes stay in sync with zero DOM layout thrashing.
 */
export async function renderMermaidSvg(code: string): Promise<string | null> {
  const source = code.trim();
  if (!source) return null;

  const cached = svgCache.get(source);
  if (cached !== undefined) {
    svgCache.delete(source);
    svgCache.set(source, cached);
    return cached;
  }

  try {
    const { renderMermaidSVG } = await loadRenderer();
    const rawSvg = renderMermaidSVG(source, {
      bg: "var(--code-bg)",
      fg: "var(--paper)",
      line: "var(--mermaid-line)",
      accent: "var(--lime)",
      surface: "var(--mermaid-surface)",
      border: "var(--mermaid-border)",
      muted: "var(--fog)",
      font: "Inter, -apple-system, BlinkMacSystemFont, 'PingFang SC', 'Segoe UI', sans-serif",
      transparent: true,
    });
    const svg = rawSvg.replace(/@import\s+url\([^)]*fonts\.googleapis\.com[^)]*\);\s*/gi, "");
    if (!svg || !svg.includes("<svg")) return null;
    if (svgCache.size >= MAX_CACHE_ENTRIES) {
      const oldest = svgCache.keys().next().value;
      if (oldest !== undefined) svgCache.delete(oldest);
    }
    svgCache.set(source, svg);
    return svg;
  } catch {
    return null;
  }
}
