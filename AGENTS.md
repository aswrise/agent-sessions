## Agent skills

### Issue tracker

GitHub Issues；外部 PR 不作为需求入口。见 `docs/agents/issue-tracker.md`。

### Triage labels

使用默认五状态标签。见 `docs/agents/triage-labels.md`。

### Domain docs

Single-context：根目录 `CONTEXT.md`，架构决策放 `docs/adr/`。见 `docs/agents/domain.md`。

### Plans and TODOs

计划写入仓库内 `plans/`，待办写入仓库内 `todos/`。不要把本项目的计划或待办写到仓库外；需要跨电脑继续的文档必须 commit 并 push。

## Invariants & Enforcement

Run `bun run lint && bun run typecheck && bun run test` before pushing (same checks run in `.github/workflows/ci-release.yml`).

| Rule / Invariant | Enforcement |
|---|---|
| Never call raw `readHeadLines()` generators (unclosed `.next()` leaks file descriptors); use `withHeadLines()` / `headLine()` | Architecture (`withHeadLines` in `src/catalog.ts`) + Lint `no-raw-head-lines-generator` |
| Every column persisted in SQLite `sessions` is diffed by one source of truth in `applyScopeSync()` | Architecture (`storedSessionValues` / `storedSessionEqual` in `src/searchIndex.ts`) + Property 1 (`tests/invariants.property.test.ts`) |
| Resolve user home via `homeDirectory()` in `src/paths.ts` (handles Snap `SNAP_REAL_HOME`) | Lint `no-raw-homedir` + Property 5 (`tests/invariants.property.test.ts`) |
| Contentless FTS5 tables used with `bm25()` must use `detail=full` (never `detail=column`); `bm25()` must never target `detail=none` | Lint `no-fts5-contentless-detail-column` + Property 2 (`tests/invariants.property.test.ts`) |
| Compile all FTS5 `MATCH` queries via `compileTerm()` in `src/tokenizer.ts` and bind with `MATCH ?` | Lint `no-unquoted-fts5-match` + Property 2 (`tests/invariants.property.test.ts`) |
| Never read or hash `import.meta.path` / `process.execPath` for cache invalidation; bump `INDEX_CODE_VERSION` | Lint `no-hash-import-meta-path` |
| HTTP `/api/search` must use a bounded default page limit with `offset` pagination (never `Number.MAX_SAFE_INTEGER`) | Lint `no-unbounded-search-limit` + Property 2 (`tests/invariants.property.test.ts`) |
| Every `<input>` with `@keydown` / `@keydown.enter` in `src/App.vue` must bind `@compositionstart`/`@compositionend`, check `isImeEvent()`, and reset IME flags in `finishEdit()` | Lint `no-unguarded-ime-keydown` + IME sequence property test (`tests/App.vitest.ts`) |
| Source session files, archives, and upstream SQLite DBs remain read-only except explicit `rename()` and temp WAL snapshots | Architecture (`openTempWalSnapshot` / `openAgyRenameDb`) + Lint `no-raw-sqlite-open` + Property 4 (`tests/invariants.property.test.ts`) |
| Incremental sync (overlapping live/archive roots, `.jsonl.zst`, subagents, warm no-op, `upstreamUpdate`, `cwdMappings`, `chmod 000`) must converge identically to a fresh `coldBuild` | Property 1 (`tests/invariants.property.test.ts`) + `tests/recall.test.ts` |
| Ubiquitous (`df > N/2`) terms rank Tier-1 hits above newer Tier-3 noise; `offset`/`limit` and filters match full unpaginated results | Property 2 (`tests/invariants.property.test.ts`) |
| Excerpt windows stay `<= 24` events, preserve at least one window per matched term, and `clip()` keeps a span for every matched term | Property 3 (`tests/invariants.property.test.ts`) |
| `/api/file-preview` allows only linked local `file://` / relative files and blocks unlinked, traversal, remote, and `cross-site` requests | Property 4 (`tests/invariants.property.test.ts`) |
