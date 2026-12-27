# dsh-plugin-magic-context — Magic Context 的 DeepSeek Harness 适配插件

[![CI](https://github.com/yxxyun/dsh-plugin-magic-context/actions/workflows/ci.yml/badge.svg)](https://github.com/yxxyun/dsh-plugin-magic-context/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D22.19-brightgreen.svg)](package.json)
[![DeepSeek Harness](https://img.shields.io/badge/DSH-0.4.0--rc.1-blue.svg)](package.json)

> [English](README.md) | **简体中文**

把 [Magic Context](https://github.com/cortexkit/magic-context) 接进 **DeepSeek Harness（DSH）**：
跨会话沉淀的项目记忆、把旧对话折成四层摘要的带外 historian、可逆的上下文回收，以及不见缓存前缀的
m[0]/m[1] 基线。

本仓库是 **yxxyun 的独立线**（`github.com/yxxyun/dsh-plugin-magic-context`），2026-12-15 已脱离
原 fork 网络。对齐账本跟进到 Magic Context **v0.49.141**，宿主基线 **DSH 0.4.0-rc.1**（兼容
0.3.0-rc.4+）。本提交状态：adapter **0.12.1**、自有 store **schema v23**、**208 个测试文件 / 2,055 个用例**。

> **本线请从插件市场索引或本地 checkout 安装，不要从 npm registry 安装。** npm 上的同名包
> `dsh-plugin-magic-context` 目前属于原作者仓库（`wk544863858/dsh-plugin-magic-context`，
> 0.11.4），不含本线改动。本线以固定提交的预构建 Git 快照分发；发布渠道、命名约束与发版步骤见
> [docs/publishing.md](docs/publishing.md)。

需要 **Node ≥ 22.19**（CI 覆盖 22.x / 24.x）以及 **DSH `^0.3.0-rc.4 || ^0.4.0-rc.1`** 宿主。

## 安装

### 推荐：从插件市场索引安装

在 DSH 中添加这个 format-1 索引源：

```text
https://yxxyun.github.io/dsh-plugin-magic-context/index.json
```

打开 **插件 → 实验性插件 → 自定义插件市场 → 发现 → 添加索引源**，粘贴该地址，然后安装 **Magic Context**。
仓库的 Pages 来源设为 **GitHub Actions** 且稳定版 tag 跑完 `Publish plugin market` 工作流后，该索引由 GitHub Pages 提供。

索引中的版本固定到 `market-packages` 分支上的完整 Git 提交，该提交的树就是解包后的预构建发行包，
因此不依赖原作者名下的 npm 包名，也无需在本地构建。

### 从本地 checkout 安装

```bash
git clone https://github.com/yxxyun/dsh-plugin-magic-context
cd dsh-plugin-magic-context
npm install
npm run build
dsh plugin --profile desktop add <本仓库路径>
```

包内带编译后的 `lib/`；开发 checkout 也可以用链接方式挂载。浏览器半侧构建产物是
`lib/client.js`（由 `src/client/index.js` 原样拷贝）。改完源码要 `npm run build` 并在 DSH 里
重载插件——Host 半边不随客户端 HMR 自动生效。

## 快速上手

插件在下一个会话加载后：

- 工具结果带上 `§N§` 标签。输入框下方的 dock 显示 **状态药丸**（`MC · …`：缓存命中率、压力、
  pass 数或错误数）；`shell.overlay` 徽标是备用席位。
- **设置 → Magic Context** 是一页两个标签：**配置**（配置表单）与 **仪表板**。插件页也保留该
  bundle 的配置卡片。
- 注册五个工具：`ctx_reduce`、`ctx_expand`、`ctx_search`、`ctx_memory`、`ctx_note`。项目记忆默认开启。

一次对话里的上下文回收（真实参数名）：

```text
你：   ctx_reduce {"drop": "4-7"}      # 四条工具输出不再值这些 token
模型： 已入队 4 项——落地为占位符，发生在下一个回收带
……稍后的对话流里……
[dropped §4§] [dropped §5§] [dropped §6§] [dropped §7§]
你：   ctx_expand {"tags": "5"}        # 等等，§5 里原来是什么？
模型： §5 的原文已原地恢复
```

回收始终是 agent 驱动的：`ctx_reduce` 只入队，下一个允许的 pass 才把它落成 `[dropped §N§]`
占位符，`ctx_expand` 从事件日志取回原文。单打一个 `§N§` 标签不等于回收。

## 它做什么

| 能力 | 机制 |
|---|---|
| **项目记忆（自有语料库）** | 插件自有 `memories.db`；身份自动推导（`git:<root-sha>` / `dir:<hash>`）；historian facts 自动提升；FTS 0.7 / 向量 0.3 混合检索；`ctx_memory` 动作：`get / write / update / archive / merge / review_global / promote` |
| **本地向量车道** | MiniLM 向量经内置 onnxruntime-web WASM 本地运行——无原生编译、无 API key；模型下载钉 revision + sha256，缓存于插件数据目录；查询侧内嵌 + 维护 tick 回填；任何失败 fail-open 降级 FTS |
| **m[0]/m[1] 记忆基线** | 冻结基线节点 + 增量车道（`<new-memories>`、`<memory-updates>`、`<user-profile>`），每条车道独立水位，内容未变不重写；溢出 cue 索引 `<mural>` 为文本，行数上限 363，并有独立的 6,000 token 预算 |
| **全局域 + 用户画像** | 机器 / 组织域：入队可自动化，发布永远是人（审批卡 / `/ctx-profile`）；画像的 render / collect / review 开关分离 |
| **可逆回收** | 工具结果打标；`ctx_reduce` 入队，execute 带落地占位符，`ctx_expand` 按标签或事件 seq 区间恢复；绝不自发回收 |
| **压力调度** | 持久 usage（含 cache 读写）→ 压力分 → execute/defer（65% threshold、85% 强制带、5 min cache TTL）；provider 请求错误走紧急回收；reduce-guidance 分级引导 |
| **historian（带外摘要）** | 重放真实前缀，返回四层 p1–p4 摘要 + facts/events，只写 store；后续 execute pass 以 `[compacted §C<n>§]` 范围替换发布；`/ctx-recomp` 原地重做已存 compartment 的摘要 |
| **Dreamer** | 15 个带调度的后台任务（`dream_schedule`，cron + 每项目 lease）：上游 12 个 canonical 任务（`map-memories`、`verify`、`verify-broad`、`curate`、`compress-cues`、`classify-memories`、`retrospective`、`maintain-docs`、`evaluate-smart-notes`、`review-user-memories`、`promote-primers`、`refresh-primers`）加 3 个 DSH 自有任务（`backfill-vectors`、`index-commits`、`prune-journal`）。上游 7 条需要工具循环的车道里 5 条走真实 tool-loop；`curate` 与 `retrospective` 走 host-evidence 路径 |
| **压缩接缝** | `registerCompactionEngine` 可接管 `ctx.compaction`；默认 **关**，宿主 `compaction-basic` 保持原位 |
| **设置 + 仪表板** | 设置页一节含配置表单与诊断仪表板（概览 / 会话 / 项目记忆 / 缓存 / 用户指令 / 日志）；插件页保留配置卡；dock 状态药丸带实时操作记录；会话 notice；中英双语界面 |

## 工具与命令

| 工具 | 作用 |
|---|---|
| `ctx_reduce` | 解析 MC 标签范围（`"3-5, 8,12-15"`）并排队回收；落地在下一个 execute 带 |
| `ctx_expand` | 恢复原文：占位符还在时用 `tags`；已折进 compartment 的用 `message=N` 或 `start`–`end` 事件 seq |
| `ctx_search` | 搜索归档；`sources`：`memory`、`message`、`git_commit`、`primer`、`note`（省略为全部）。记忆的文本检索在这里 |
| `ctx_memory` | `get` 按 id 读取；`write / update / archive / merge` 写入；`review_global` 逐条弹全局域候选审批卡；`promote` 单条项目记忆人工入池。动作枚举：`get, write, update, archive, merge, review_global, promote` |
| `ctx_note` | 会话笔记 / 待办意图：`write`、`read`、`update`、`dismiss`；可选 `surface_condition` 声明式条件，由维护 tick 检查的 smart note |

斜杠命令：

| 命令 | 作用 |
|---|---|
| `/ctx-status` | 压力 / 决策 / 回收台账 / compartments / 基线 / 策略 |
| `/ctx-recomp` `all` \| `last:<n>` \| `<startSeq>-<endSeq>` | 重跑 historian 并原地替换已存摘要 |
| `/ctx-profile` `confirm` \| `reject` \| `retire` | 处理用户画像确认队列 |
| `/ctx-dream` `<task>` | 立即跑一个后台（dreamer）任务，不等调度 |
| `/ctx-embed` `start` | 语义向量覆盖率与手动回填 tick |
| `/ctx-flush` | 立即落地已排队的 drop，不等下一个 execute 带 |
| `/ctx-wrapup` `[messages_to_keep]` | 把当前工作历史收成一个 checkpoint |

## 配置

两种改法：

- **GUI** —— 设置 → Magic Context 的表单覆盖 `src/index.ts` 的 `Config` schema（当前顶层字段见下表）。
  volatile 字段由 Host 在决策点现读，保存后在下一个决策点生效。例外：`memoryEnabled` 是
  **非 volatile**（记忆车道在挂载时打开 store，切换要 remount/重启）；`registerCompactionEngine`
  换引擎也需要重启。
- **profile 覆盖行** —— `config` 对象是**整体替换** bundle 自带的 config，不是深合并；要手写就把
  想保留的键全部写出。

bundle 自带 patch（`cordis.patch.yml`）只设 `registerCompactionEngine: false`。

### 配置参考（`Config` schema，`src/index.ts`）

| 组 | 键（默认值） | 说明 |
|---|---|---|
| 总开关 | `memoryEnabled` (true，非 volatile) · `memoryLive` (true) · `machineDomainEnabled` (true) · `historianEnabled` (true) · `sessionNotices` (true) · `searchHint` (true) · `registerCompactionEngine` (false) | `memoryLive` 是表单可保存的 use 开关；`memoryEnabled` 控制挂载时是否打开车道 |
| 维护 | `maintenance.enabled` (true) · `intervalMs` (1800000 = 30 min) · `verifyProvider` / `verifyModel` (`''` = 关 / 跟已存路由) | TTL 过期处理与可选的 LLM verify |
| historian 路由 | `historian.provider` / `historian.model` (`''` = 跟随会话路由) | 两半都非空才钉住 |
| Dreamer 调参 | `dream.classifyStaleAfterMs` (14 天) · `classifyBatchSize` (16) · `verifyBatchSize` (16) · `curateDryRun` (true) · `curateSimilarityFloor` (0.92) · `curateMaxPairs` (6) · `retrospectiveWindowMs` (7 天) · `profileReviewBatch` (12) · `profileReviewMinSessions` (1) · `verifyExtraRoots` ([]) | 调度在 `dream_schedule` 表，不在 config；`curateDryRun: false` 才允许 curate 写 |
| 观测 | `journal.enabled` (true) · `journal.level` (info) · `journal.retentionDays` (30) · `journal.mirror` (true) · `tags.retentionDays` (30) | `retentionDays` 下限 1 |
| 策略——压力 | `executeThreshold` (65) · `executeThresholdTokens` (0) · `forceThreshold` (85；实际下限 = max(85, executeThreshold+2)) · `assumedContextWindow` (256000) · `ttlMs` (300000) · `ttlRebuild` (true) · `protectedToolResults` (8) · `dropSmallResultFloor` (1024) | 阈值在下一个决策点生效 |
| 策略——historian | `historianProtectedNodes` (8) · `historianMinNodes` (3) · `historianMaxSpanTokens` (0 = 不限) · `historianTimeoutMs` (120000) · `historianMaxTokens` (8192；更低值抬到 8192) · `historianMaxTokensCeiling` (32768) · `historianAssumedWindow` (128000) · `historianMinBudgetTokens` (5000) | |
| 策略——记忆 / mural | `baselineTokens` (24000) · `memoryBudgetTokens` (8000) · `memoryLimit` (0 = 只按预算) · `muralCueLimit` (363) · `muralBudgetTokens` (6000) · `forceWaitReadyMs` (0) | mural 的 token 预算独立于项目记忆预算 |
| 内部 profile-JSON 字段 | `memory.*`（路径、域、`embedBackfill` 默认 true、`vectorBackfill` 默认 true、评分 / 全域 / 画像开关）、`dream` 额外项、`dataDir` | 留在 `src/dsh/config.ts` 的详细类型里，设置表单未全部暴露 |

## 界面与遥测

- **设置 → Magic Context**（`settings.section`，id `magic-context-dsh`）同时承载配置表单与
  **仪表板**。仪表板另有独立页面 `/mc-dashboard`（iframe 用 `?embed=1`），标签：概览、会话、
  项目记忆、缓存、用户指令、日志；只读 API：
  `/mc-dashboard/api/{overview,sessions,projects,cache,directives,trend,journal,models,session}`。
- **插件页配置卡**（`plugins.bundle.config`）只放配置表单。
- **状态药丸**（`conversation.composer.dock`，`shell.overlay` 为备用）：收起文本依次为
  `MC · —` / `…` / `N err` / 缓存命中 % / 压力 / pass 数；面板显示实时指标、pass 状态与最近操作记录。
- **遥测路由**（仅 loopback、无 token 鉴权；只输出计数与单行摘要，不含消息正文、文件路径或凭据）：
  - `GET /mc-telemetry/summary` — 一次性快照
  - `GET /mc-telemetry/events` — SSE 实时尾
- **语言**：浏览器字典 zh/en 随界面切换即时生效；模型可见的 `session-notice` 保持英文常量，
  避免同会话中途换语言造成缓存前缀抖动。

## 观测与运维

DSH Desktop 不持久化 `ctx.logger` 输出，插件写自己的 append-only journal：

- `~/.local/share/cortexkit/magic-context-dsh-poc/dsh-magic-context.db` → `journal` 表
  （列：`id, at, level, kind, session_id, summary, data`）
- `~/.local/share/cortexkit/magic-context-dsh-poc/activity.log` → 单行文本镜像，便于 `tail`/grep

**隐私**：不记录消息正文；只记计数、标签号、token 估算与原因，字符串截断、数组限量。

journal 分组包括：生命周期（`boot`、`config-drift`、`session-first-seen`）；回收与压缩（`pass`、
`drop-landed`、`compartment-published`、`baseline`、`context-pressure`、`emergency-reclaim`）；
historian（`historian` 的 start/done/failed 与用量、`baseline`）；记忆（`memory-recall`、
`profile-recall`、`memory-promote`、`vector-lane`、`search-hint`、`project-drift`）；dream 任务
（`dream-run`、`dream-<task>`）；维护；工具与引擎（`tool-call`、`engine`、`error`）。

`memory-recall` 行分别报告 `budgetTokens` + `memoryEstTokens` 与 `muralBudgetTokens` +
`muralEstTokens`，以及合计 `estTokens`。

```sh
npm test               # vitest run
npm run typecheck      # tsc --noEmit
npm run build          # tsc 构建 + 拷贝客户端到 lib/client.js
npm run gate           # 全门禁：typecheck + 套件 + build + 验收 + 记忆审计 + records
npm run doctor         # 只读健康报告
npm run phase          # 阶段门

node scripts/mc-report.mjs --days 7 [--json] [--session <id>]   # journal 复盘报告
node scripts/mc-acceptance.mjs [--hours 72 --json]              # 语料库验收
npm run check:i18n     # 界面字典检查
```

`scripts/` 专项：检索权重 A/B（`retrieval-eval`）、S(t) 排序离线 diff（`score-diff`）、稀释报告
（`report-dilution`）、域命中统计（`report-hits`）、historian 失败分类（`report-classify`）、
向量模型预检（`embedder-precheck`）、参考种子重建（`npm run build:seeds`）、面板记录校验
（`mc-records-check`）。

## 架构

```
src/
  dsh/     # 唯一允许 import @deepseek-ai/* 的目录（防腐层）：接缝、surface lens、
           # historian、dreamer handlers、dashboard、telemetry
  core/    # 宿主无关逻辑与存储：policy、stores、journal、memory、dream registry
  client/  # 浏览器半侧（设置、仪表板 iframe、状态药丸），纯 JS；构建时拷成 lib/client.js
  index.ts # 组合根：boot probe → 接缝监听 → 中性存储
```

- **两个 SQLite 库**，都在 `~/.local/share/cortexkit/magic-context-dsh-poc/`：
  - `dsh-magic-context.db` — 适配器库，**schema v23**（tags、usage、pending drops、compartments、
    baseline state、domains、dream schedule、journal 等）
  - `memories.db` — 自有语料库，**schema v96**（`MEMORY_SCHEMA_MAX_VERSION = 96`，在继承的
    v95 续号上加了 v96 一步）：项目记忆、全域行、画像、向量。与上游 `context.db` 无存储兼容义务。
- **宿主接缝**：`agent/pre-step`、`agent/request-finish`（DSH 0.4；0.3 仍用旧 `agent/request-error`）、`tools`、`commands`、`webServer`、设置槽位；
  遵循 DSH 0.3 的服务注入（工具在 `ctx.inject` 内注册）。
- **上游对齐账本**：[PARITY.md](PARITY.md) 记录与 OpenCode/Pi 的有效行为契约（aligned /
  host-imposed / intentional），基线 **v0.49.141**（§F 为本轮逐条复核）；
  [ALIGNMENT.md](ALIGNMENT.md) 保存更长的 dreamer / transport 记录。
- **工具面**：与上游一致的五件套。`ctx_memory` 的动作是 `get, write, update, archive, merge,
  review_global, promote`；不提供 `list` 与 `search`（文本检索在 `ctx_search` 的
  `sources: ["memory"]`）。

## 已知边界

- **三项功能缺口未补**（PARITY.md §C2）：mural 仍渲染为文本，未移植上游的 1092×1092 PNG（需要
  视觉可用路由和 `AttachmentStore` 图片附件）；`search-rerank` 未移植；历史对话语义检索
  （compartment chunk embedding）未移植——消息检索走宿主 FTS。
- token 估算基于字符分类 + 实测固定开销，不是按模型校准的 tokenizer；图片不参与 token 计价。
- Dreamer 工具循环为 **5 / 7** 条上游 `requiresTools` 车道（`curate`、`retrospective` 走
  host-evidence）。
- `review_global` 审批卡必须在 agent 轮内触发；headless 无审答器时明确拒绝、零状态变更。
- 压缩接管默认关闭；随发包保持宿主 `compaction-basic` 原位。
- DSH 处于 preview；本线声明 `engines.dsh: ^0.3.0-rc.4 || ^0.4.0-rc.1`，并在 DSH `0.4.0-rc.1`、`0.3.0-rc.5` 上验证。

## 贡献与文档

- [CONTRIBUTING.md](CONTRIBUTING.md) — 环境、约定、发布
- [docs/publishing.md](docs/publishing.md) — npm 状态与各插件市场提交渠道
- [SECURITY.md](SECURITY.md) — 私密漏洞报告
- [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)
- [CHANGELOG.md](CHANGELOG.md)

契约与设计文档（多数为中文）：[记忆写契约](docs/dsh-plugin-memory-write-contract.md)、
[记忆提升契约](docs/dsh-plugin-memory-promotion-contract.md)、
[记忆验收](docs/dsh-plugin-memory-acceptance.md)、
[配置界面契约](docs/dsh-plugin-config-ui-contract.md)、
[主界面遥测契约](docs/dsh-plugin-ui-telemetry-contract.md)、
[升级跟随](docs/dsh-plugin-upgrade-followup.md)、
[运维手册](docs/dsh-plugin-operations-runbook-2026-10-10.md)、
[测试设计审计](docs/dsh-plugin-test-design-audit-2026-10-07.md)、
[本地向量运行时审计](docs/local-embedding-runtime-audit-2026-10-15.md)、
[PARITY.md](PARITY.md)、[ALIGNMENT.md](ALIGNMENT.md)。

CI 在 Node 22.x 与 24.x 上执行 `npm ci` → `npm run typecheck` → `npm test` → `npm run build` →
`npm run check:i18n`。包管理只用 npm，权威锁文件是 `package-lock.json`。

## 出处与许可

- **magic-context**（MIT © 2025 Ufuk Altinok）：衍生来源。早期代码抽取自上游 tag v0.46.0
  （`651c105a9`），适配器自有提交从 `e34eda955` 重放；当前对齐目标为 **v0.49.141**（`3fce18ff2`）。
  见 [NOTICE](NOTICE)。
- **DeepSeek Harness**（MIT）：以依赖消费。本线目标 **0.4.0-rc.1**（`engines.dsh: ^0.3.0-rc.4 || ^0.4.0-rc.1`；
  devDependencies 精确钉在 0.4.0-rc.1 发布线）。
- 内嵌：`vendor/onnx/`（onnxruntime-web WASM 子集，MIT © Microsoft）、
  `tests/helpers/mock-adapter.ts`（DSH 测试树原样）。明细见 [NOTICE](NOTICE)，许可见 [LICENSE](LICENSE)。
