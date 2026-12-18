import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { extname, join } from "node:path";
import { fileURLToPath } from "node:url";

const dist = fileURLToPath(new URL("../dist/", import.meta.url));
let html = readFileSync(join(dist, "index.html"), "utf8");
const inlined = new Set<string>();
html = html.replace(/<link\s+rel="stylesheet"[^>]*href="([^"]+)"[^>]*>/g, (_, href: string) => {
  inlined.add(href.replace(/^\//, ""));
  return `<style>${readFileSync(join(dist, href.replace(/^\//, "")), "utf8")}</style>`;
});

// Keep ES module entry and lazy chunks under /assets/* so dynamic import() shares one module graph
// with immutable browser caching and zero startup cost for lazy chunks (e.g. mermaid renderer).
const assets: Record<string, { contentType: string; body: string }> = {};
const assetsDir = join(dist, "assets");
if (existsSync(assetsDir)) {
  for (const name of readdirSync(assetsDir)) {
    const rel = `assets/${name}`;
    if (inlined.has(rel)) continue;
    const ext = extname(name).toLowerCase();
    const contentType = ext === ".js" ? "text/javascript; charset=utf-8"
      : ext === ".css" ? "text/css; charset=utf-8"
        : "application/octet-stream";
    assets[`/${rel}`] = { contentType, body: readFileSync(join(assetsDir, name), "utf8") };
  }
}

const build = fileURLToPath(new URL("../build/", import.meta.url));
mkdirSync(build, { recursive: true });
writeFileSync(
  join(build, "generated-html.ts"),
  `export const INDEX_HTML = ${JSON.stringify(html)};\nexport const EMBEDDED_ASSETS: Record<string, { contentType: string; body: string }> = ${JSON.stringify(assets)};\n`,
);
writeFileSync(
  join(build, "standalone.ts"),
  `import { main } from "../src/cli.ts";\nimport { EMBEDDED_ASSETS, INDEX_HTML } from "./generated-html.ts";\nprocess.exit(await main(process.argv.slice(2), { html: INDEX_HTML, assets: EMBEDDED_ASSETS }));\n`,
);
