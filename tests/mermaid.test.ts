import { describe, expect, test } from "bun:test";
import MarkdownIt from "markdown-it";
import { clearMermaidCache, renderMermaidSvg } from "../src/mermaid.ts";
import { enhanceMarkdownHtml } from "../src/transcript.ts";

describe("mermaid detection and rendering", () => {
  const md = new MarkdownIt({ breaks: true, html: false, linkify: true });

  test("enhanceMarkdownHtml wraps both explicit mermaid and unlabeled flowchart blocks", () => {
    const labeled = enhanceMarkdownHtml(md.render("```mermaid\nflowchart TD\n  A[Start] --> B[End]\n```"));
    expect(labeled).toContain("mermaid-block");
    expect(labeled).toContain("data-mermaid-toggle");

    const unlabeled = enhanceMarkdownHtml(md.render("```\nflowchart TD\n  A[生产系统出现问题] --> B[Agent 分析]\n```"));
    expect(unlabeled).toContain("mermaid-block");

    const normalCode = enhanceMarkdownHtml(md.render("```ts\nconst x = 1;\n```"));
    expect(normalCode).not.toContain("mermaid-block");
    expect(normalCode).toContain("code-block");
  });

  test("renderMermaidSvg renders flowchart with loop and caches repeated diagrams", async () => {
    clearMermaidCache();
    const diagram = [
      "flowchart TD",
      "    A[生产系统出现问题] --> B[Agent 分析日志和执行轨迹]",
      "    B --> C[生成问题与业务意图]",
      "    C --> A",
    ].join("\n");
    const svg1 = await renderMermaidSvg(diagram);
    expect(svg1).not.toBeNull();
    expect(svg1!).toContain("<svg");
    expect(svg1!).toContain("生产系统出现问题");
    expect(svg1!).toContain("var(--mermaid-surface)");
    expect(svg1!).toContain("var(--mermaid-border)");
    expect(svg1!).not.toContain("fonts.googleapis.com");

    const svg2 = await renderMermaidSvg(diagram);
    expect(svg2).toBe(svg1);
  });
});
