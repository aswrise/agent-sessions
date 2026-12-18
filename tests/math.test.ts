import { describe, expect, test } from "bun:test";
import MarkdownIt from "markdown-it";
import { clearMathCache, markdownItMath, renderMathHtml } from "../src/math.ts";

function createMarkdown(): MarkdownIt {
  const md = new MarkdownIt({ breaks: true, html: false, linkify: true });
  md.use(markdownItMath);
  return md;
}

describe("markdownItMath", () => {
  test("parses multiline \\[...\\] with standalone = line without creating Setext h1", () => {
    const md = createMarkdown();
    const src = [
      "我认为未来 Agent 产品需要更加重视一个指标：",
      "",
      "\\[",
      "\\text{人类注意力杠杆}",
      "=",
      "\\frac{\\text{等效人工完成任务所需时间}}",
      "{\\text{用户实际投入的时间}}",
      "\\]",
      "",
      "例如：",
    ].join("\n");

    const html = md.render(src);
    expect(html).not.toContain("<h1>");
    expect(html).toContain('class="math-block"');
    expect(html).toContain('data-math-state="pending"');
    expect(html).toContain('data-math-display="1"');
    expect(html).toContain("\\frac{\\text{等效人工完成任务所需时间}}");
  });

  test("parses single-line \\[...\\] and $$...$$ display blocks", () => {
    const md = createMarkdown();
    const html = md.render("\\[ pass@k = 1 - (1 - p)^k \\]\n\n$$ E = mc^2 $$");
    const blocks = html.match(/class="math-block"/g) ?? [];
    expect(blocks.length).toBe(2);
    expect(html).toContain("pass@k = 1 - (1 - p)^k");
    expect(html).toContain("E = mc^2");
  });

  test("parses inline \\(...\\) and strict $...$ while ignoring currency", () => {
    const md = createMarkdown();
    const html = md.render("变量 \\(h\\) 和 $x_1 + x_2$ 的成本在 $100 到 $200 之间，另有 $5 - $10 浮动。");
    const inlines = html.match(/class="math-inline"/g) ?? [];
    expect(inlines.length).toBe(2);
    expect(html).toContain(">h</code>");
    expect(html).toContain(">x_1 + x_2</code>");
    expect(html).toContain("$100 到 $200");
    expect(html).toContain("$5 - $10");
  });

  test("does not touch math delimiters inside code spans or fenced code blocks", () => {
    const md = createMarkdown();
    const html = md.render("行内 `\\(x+1\\)` 与 `$a+b$`。\n\n```tex\n\\[\nx = 1\n\\]\n```");
    expect(html).not.toContain("math-block");
    expect(html).not.toContain("math-inline");
    expect(html).toContain("\\(x+1\\)");
    expect(html).toContain("$a+b$");
  });

  test("does not swallow rest of document when \\[ is unclosed", () => {
    const md = createMarkdown();
    const html = md.render("\\[\n未闭合内容\n\n后续段落");
    expect(html).not.toContain("math-block");
    expect(html).toContain("后续段落");
  });
});

describe("renderMathHtml", () => {
  test("renders display CJK fraction and inline formulas to native MathML", async () => {
    clearMathCache();
    const display = await renderMathHtml(
      "\\text{人类注意力杠杆} = \\frac{\\text{等效人工完成任务所需时间}}{\\text{用户实际投入的时间}}",
      true,
    );
    expect(display).not.toBeNull();
    expect(display).toContain("<math");
    expect(display).toContain("<mfrac>");
    expect(display).toContain("人类注意力杠杆");

    const bareCjk = await renderMathHtml("最大吞吐量 \\approx \\frac{人类可用注意力}{单个任务需要的人工干预时间}", true);
    expect(bareCjk).not.toBeNull();
    expect(bareCjk).toContain("<mfrac>");

    const inline = await renderMathHtml("h", false);
    expect(inline).not.toBeNull();
    expect(inline).toContain("<math");
  });

  test("returns null gracefully on invalid TeX", async () => {
    clearMathCache();
    expect(await renderMathHtml("\\frac{unclosed", true)).toBeNull();
    expect(await renderMathHtml("   ", false)).toBeNull();
  });
});
