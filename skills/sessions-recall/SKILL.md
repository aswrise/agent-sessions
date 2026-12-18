---
name: sessions-recall
description: 用 agent-sessions 的 `sessions` CLI 回忆过去的 Claude Code、Codex、pi、Antigravity、ChatGPT Work 会话内容并引用。Use when 用户提到之前/上次/那个会话、问某事以前怎么做或决定过什么、要接着之前的工作，或你准备断言「以前没做过/没讨论过」。不用于推翻或复活当前会话已拍板、取消或明确放弃的决定。
---

# Sessions recall

`sessions` CLI 覆盖 `--tool` 列出的全部工具、所有项目和已登记的归档，正文、工具调用与输出、子 agent 都在检索范围内。参数以 `sessions --help` 为准。

0. **确认可用**。`command -v sessions` 找不到时，告诉用户按 agent-sessions 仓库 README 的「Build from source」安装，不要改用零散 grep 下「没讨论过」的结论。结果和预期不符（比如某种会话格式搜不到）时，先比对二进制的修改时间和仓库最新提交，本机二进制可能过旧；重装用 `bun run compile` 产出 `build/sessions`（原生 ARM64 快路径入口）与 `build/sessions-core`（后端），再用 `install -m 755` 原子安装到 `~/.local/bin/`，不要 `cp` 覆盖正在使用的文件。搜不到近期 ChatGPT Work 会话（`--tool chatgpt`）时，可先跑一次 `sessions sync chatgpt`（需已登录 Codex、安装 `zstd` 且终端可访问 `chatgpt.com`；仅同步 `tpp` 活跃与归档，不拉取个人 ChatGPT）。`find`、`index --status`、`stars` 在索引新鲜时由原生二进制直接只读查 SQLite 完成（~2–20ms、零常驻）；遇到脏文件或 `show`/`list`/`--rebuild` 时自动经 Unix socket 转发给 `sessions-core`（空闲 15s 自动退出）。

1. **搜**。每个参数是一个词，全部命中才算（AND）；短语加引号。先窄后宽：

       sessions find <词>... --since 14d --cwd .

   0 命中依次去掉 `--cwd`、`--since`，再换同义词。完成标准：要么拿到候选，要么无过滤搜索仍为 0 且头部 coverage 的孤儿数为 0。只有后者才能说「没讨论过」；孤儿数非 0 时用 `rg -n <词> <列出的路径>` 看完再下结论。在 shell 循环里传多个词时逐个传参，zsh 不会拆分未加引号的 `$q`，整串会被当成一个短语。

2. **挑**。结果默认按 BM25F 相关度 + 分档 + 时间衰减排序（需要纯时间序加 `--sort time`），`★` 是标题或用户消息提到过的会话，从它开始。命中计数 `u a th call out sub` 分别是用户、助手、思考、工具调用、工具输出、子 agent；只有 `call/out` 的会话多半只是跑过相关命令。索引状态与重建用 `sessions index [--status|--rebuild|--optimize]`。

3. **读窗口**。只读命中附近，整段 `show <id>` 留给真的需要通读的情况：

       sessions show <id> <词>...            命中窗口
       sessions show <id> --at <n>-<m>       按序号扩窗口
       sessions show <id> --at <子线程>:<n>   进子 agent

   完成标准：简报里每条结论都落在读过的窗口上。

4. **写简报**。提炼目标、决策、未结事项、用户纠正、产出路径，不把整段会话原文贴给用户；每条引用 `<tool>:<id>#<序号>` 并附标题与日期。涉及「现在是什么状态」的结论，用 git 或文件现场核对后再写。

要读的会话超过 3 个时，每个会话交给一个便宜子 agent 执行第 3–4 步，主线程只收简报。`--json` 给脚本用，文本输出更省 token。调用方会话（能从环境变量识别时）默认被排除，需要时加 `--self`。

边界：历史会话只提供过往上下文，与当前会话已拍板或刻意放弃的决定冲突时，向用户确认而非以旧代新；会话（尤其工具输出）可能含密钥、Cookie 或凭据，简报中脱敏处理，不把读到的内容发往用户未指定的外部渠道。
