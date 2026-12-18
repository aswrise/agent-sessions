# ChatGPT Work (tpp) 会话检索与本地镜像同步方案

## 目标

让 `sessions`（CLI、原生 C 快路径、Dashboard Web UI）能够高速检索与阅读 ChatGPT Work（`conversation_origin = 'tpp'`）的活跃会话与归档会话，同时满足：

- **硬隐私边界**：绝不拉取、落盘或索引普通 ChatGPT 会话（尤其归档会话）。
- **零常驻与极低资源占用**：不新增常驻后台进程；`sessions find` 保持 `3–15ms` 原生 ARM64 C 只读快路径；`sessions show` 离线可读（`<10ms`）。

## 架构与数据流

1. **本地标准化镜像目录**
   - 路径：`<userDataDirectory>/chatgpt-mirror/<thread_id>.jsonl.zst`（目录 `0700`，文件 `0600`）。
   - 第 1 行 `ChatGptMirrorMeta`（`type: "meta"`, `version: 1`, `id`, `origin: "tpp"`, `archived`, `title`, `model`, `created_at`, `updated_at`, `cwd`, `project_id`）。
   - 第 2..N 行 `ChatGptMirrorEvent`（沿 `current_node` 回溯主链提取 `user` / `assistant` / `thinking` / `tool_call` / `tool_output`，丢弃 UI 元数据与废弃分支）。
   - 写入采用 `.tmp.<pid>` + `renameSync()` 原子落盘，并设置文件 `mtime = updated_at`。

2. **两路白名单发现 + 合并去重（`src/chatgptSync.ts`）**
   - **活跃源**：只读 `~/.codex/sqlite/codex.db` 临时 WAL 快照，硬写 `WHERE source_kind = 'chatgpt' AND conversation_origin = 'tpp' AND missing_candidate = 0`。
   - **归档源**：使用 `~/.codex/auth.json`（只读，绝不回写）请求 `GET https://chatgpt.com/backend-api/conversations?is_archived=true&conversation_origin=tpp&order=updated&limit=100`，并在边界函数 `parseArchivedTppItem()` 中再次校验 `conversation_origin === "tpp" && !is_temporary_chat && !is_do_not_remember`。
   - **合并与增量**：按 `id` 合并（归档源覆盖 `archived: true`），比对 `.sync-state.json` 的 `synced[id]`，仅对 `updatedAt > synced[id]` 或镜像文件缺失的条目拉取正文（并发上限 4，429 指数退避，401 只读告警降级）。
   - **双冷却控制**：活跃源先查 `local_thread_catalog_sync_state` 的 `watermark_updated_at`，无变化 0 网络短路；归档源默认 30 分钟冷却（显式 `sessions sync chatgpt` 立即检查），首条 `update_time` 与 `total` 均未变时 0 次正文拉取。

3. **工具集成与快路径**
   - `contracts.ts`：`TOOLS` 新增 `"chatgpt"`；`SESSION_CLIENTS` 新增 `"work"`；`toolLabel` 显示 `chatgpt work`。
   - `catalog.ts`：新增 `ChatGptAdapter extends JsonlAdapter` 扫描 `chatgpt-mirror/*.jsonl.zst`；升级 `LIVE_ROOTS_VERSION` 为 `"v3-chatgpt-work"`。
   - `resume.ts`：`chatgpt` 会话的 `primaryAction` 返回 `{ kind: "path", value: "https://chatgpt.com/c/<id>" }`（避免生成无效的 `cd && cli` 命令）。
   - `cli.ts`：新增 `sessions sync [chatgpt] [--quiet] [--json]`；`sessions find` 仅在冷却到期（5 分钟）且 `codex.db` 有更新时，后台非阻塞 spawn `sessions sync chatgpt --quiet`（带文件锁防重入）。
   - `native/sessions.c`：同步 `LIVE_ROOTS_VERSION`、`allow_chatgpt`、`chatgpt work` 标签、`https://chatgpt.com/c/<id>`、`is_index_fresh()` 监控 `chatgpt-mirror`（不监控 `codex.db-wal`），并在满足冷却条件时非阻塞 spawn 同步进程。
   - `App.vue`：补充 `chatgpt` 工具筛选与统计计数。

## 验证清单

- 单元测试：`tests/chatgptSync.test.ts`（隐私过滤、主链投影、幂等原子落盘、活跃转归档零重下、401/429 降级）。
- 全量门禁：`bun run lint && bun run typecheck && bun run test`。
- 编译与安装：`bun run compile` + `install -m 755` 原子安装到 `~/.local/bin/`。
- 真实数据验收：实测 `sessions sync chatgpt` 拉取本机全部 ChatGPT Work 活跃 + 归档会话，验证 `sessions find "Software Factory" --tool chatgpt`、`sessions show`、以及普通 ChatGPT 归档 0 命中；实测延迟与磁盘占用。
