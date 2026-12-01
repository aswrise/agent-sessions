import { resolve } from "node:path";
import { describe, expect, test } from "bun:test";
import { lintFile, lintRepo } from "../scripts/lint.ts";

describe("static invariant lint", () => {
  test("passes cleanly on current src/ tree", () => {
    const { files, issues } = lintRepo(resolve(import.meta.dir, ".."));
    expect(files).toBeGreaterThan(0);
    expect(issues).toEqual([]);
  });

  test("no-raw-homedir catches homedir() and process.env.HOME outside src/paths.ts", () => {
    const homedirIssues = lintFile("src/lifecycle.ts", 'import { homedir } from "node:os";\nconst h = homedir();\n');
    expect(homedirIssues.map((i) => i.rule)).toEqual(["no-raw-homedir"]);
    expect(homedirIssues[0]!.message).toContain("homeDirectory()");

    const envIssues = lintFile("src/cli.ts", "const h = process.env.HOME ?? process.env.USERPROFILE;\n");
    expect(envIssues.map((i) => i.rule)).toEqual(["no-raw-homedir"]);

    expect(lintFile("src/paths.ts", "const h = process.env.HOME;\n")).toEqual([]);
  });

  test("no-fts5-contentless-detail-column catches detail=column and bm25() on detail=none", () => {
    const colIssues = lintFile(
      "src/searchIndex.ts",
      "const SQL = `CREATE VIRTUAL TABLE fts_dialog USING fts5(user_t, content='', contentless_delete=1, detail=column);`;\n",
    );
    expect(colIssues.map((i) => i.rule)).toEqual(["no-fts5-contentless-detail-column"]);
    expect(colIssues[0]!.message).toContain("detail=full");

    const bm25OnNone = lintFile(
      "src/searchIndex.ts",
      "const SQL = `CREATE VIRTUAL TABLE fts_tool_out USING fts5(out_t, content='', detail=none);`;\nconst q = `SELECT bm25(fts_tool_out) FROM fts_tool_out`;\n",
    );
    expect(bm25OnNone.map((i) => i.rule)).toEqual(["no-fts5-contentless-detail-column"]);
  });

  test("no-unquoted-fts5-match catches interpolated MATCH clauses", () => {
    const issues = lintFile("src/searchIndex.ts", "db.query(`SELECT rowid FROM fts_dialog WHERE fts_dialog MATCH '${q}'`);\n");
    expect(issues.map((i) => i.rule)).toEqual(["no-unquoted-fts5-match"]);
    expect(issues[0]!.message).toContain("compileTerm()");
  });

  test("no-hash-import-meta-path catches reading import.meta.path or process.execPath", () => {
    const issues = lintFile("src/catalog.ts", "const bytes = readFileSync(import.meta.path);\n");
    expect(issues.map((i) => i.rule)).toEqual(["no-hash-import-meta-path"]);
    expect(issues[0]!.message).toContain("INDEX_CODE_VERSION");
  });

  test("no-unbounded-search-limit catches Number.MAX_SAFE_INTEGER in src/server.ts", () => {
    const issues = lintFile("src/server.ts", "const limit = rawLimit === null ? Number.MAX_SAFE_INTEGER : Number(rawLimit);\n");
    expect(issues.map((i) => i.rule)).toEqual(["no-unbounded-search-limit"]);
    expect(issues[0]!.message).toContain("DEFAULT_SEARCH_LIMIT");
  });

  test("no-unguarded-ime-keydown catches missing composition bindings, missing isImeEvent, and missing finishEdit reset", () => {
    const unguardedInput = lintFile(
      "src/App.vue",
      `<script setup lang="ts">
function submit(event: KeyboardEvent): void { void runDeepSearch(); }
function finishEdit(): void { editing.value = undefined; }
</script>
<template>
  <input id="q" @keydown.enter="submit($event)" />
</template>
`,
    );
    expect(unguardedInput.map((i) => i.rule)).toEqual([
      "no-unguarded-ime-keydown",
      "no-unguarded-ime-keydown",
      "no-unguarded-ime-keydown",
    ]);
    expect(unguardedInput.some((i) => i.message.includes("@compositionstart"))).toBe(true);
    expect(unguardedInput.some((i) => i.message.includes("isImeEvent"))).toBe(true);
    expect(unguardedInput.some((i) => i.message.includes("imeComposing = false"))).toBe(true);
  });

  test("no-raw-sqlite-open catches non-readonly Database opens outside src/searchIndex.ts", () => {
    const issues = lintFile("src/catalog.ts", "const db = new Database(this.stateFile);\n");
    expect(issues.map((i) => i.rule)).toEqual(["no-raw-sqlite-open"]);
    expect(issues[0]!.message).toContain("readonly: true");

    expect(lintFile("src/catalog.ts", "const db = new Database(this.stateFile, { readonly: true });\n")).toEqual([]);
  });

  test("no-raw-head-lines-generator catches raw readHeadLines calls", () => {
    const issues = lintFile("src/catalog.ts", "const first = readHeadLines(path, 1).next().value;\n");
    expect(issues.map((i) => i.rule)).toEqual(["no-raw-head-lines-generator"]);
    expect(issues[0]!.message).toContain("withHeadLines()");
  });

  test("supports validated lint-allow exceptions with reason, expiry, and approver", () => {
    const suppressed = lintFile(
      "src/cli.ts",
      "// lint-allow(no-raw-homedir): temporary migration shim (expires 2026-12-31, approved: wangshi)\nconst h = process.env.HOME;\n",
    );
    expect(suppressed).toEqual([]);

    const invalidSuppress = lintFile(
      "src/cli.ts",
      "// lint-allow(no-raw-homedir): no expiry\nconst h = process.env.HOME;\n",
    );
    expect(invalidSuppress.map((i) => i.rule)).toEqual(["no-raw-homedir"]);
  });
});
