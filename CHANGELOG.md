# 更新日志 / Changelog

本文件记录本仓库面向公众的版本变更，格式遵循 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/)，
版本号遵循 [Semantic Versioning](https://semver.org/lang/zh-CN/)。

这是一个 **DeepSeek Harness（DSH）适配器**仓库，不是 magic-context 本体：它把
[magic-context](https://github.com/cortexkit/magic-context)（MIT，Copyright (c) 2025 Ufuk Altinok）
的上下文管理与记忆能力移植到 DSH 的插件 / surface 体系上。代码出处、被 vendored 的第三方文件与
钉住的上游 revision 见 [NOTICE](NOTICE)；上游自身的变更历史请见上游仓库。

## [Unreleased]

## [0.12.1] - 2026-12-27

**兼容 DSH 0.4.0-rc.1：迁移请求结束事件与 Agent 创建 API，同时保留 DSH 0.3 宿主路径。**

### Changed

- **`agent/request-error` → `agent/request-finish`**：0.4 对每次请求尝试都派发 `request-finish`，不再派发 `request-error`。新增监听只处理 `reason.kind` 为 `error` / `aborted` 的失败尝试，从 `reason.failure` 读取失败码与消息、从 `config.provider` 读取供应商；成功、`stop`、`tool-calls`、`max-tokens` 直接 `next()`，不会误重发。旧 `agent/request-error` 监听保留给 0.3 宿主。
- **`ctx.agentLoop.createAgent` → `ctx.agents.create`**：host-turn 改用调用方拥有的 `AgentHandle`，模型路由作为 `agentOptions` 在创建时传入；`inject` 增加 `agents`。不再调用 0.4 已移除的 `applyConfiguredRoute`。
- **host-turn 实际执行路径对齐 0.4**：等待 `agent.whenIdle()`（旧 `activityDone` 仅作 0.3 回退），prompt 使用带 `id` / `source` 的合法 `UserMessage`，读回优先调用 `session.snapshotEvents()`。
- **版本声明与测试基线**：`engines.dsh` 放宽为 `^0.3.0-rc.4 || ^0.4.0-rc.1`；devDependencies 与 lockfile 升级到 DSH `0.4.0-rc.1`、Cordis `4.3.0`、Schemastery `3.21.0`；包版本升至 `0.12.1`。测试中的 Agent 创建全部迁移到 `ctx.agents.create`。

### Verification

- DSH `0.4.0-rc.1` 隔离环境：`npm run typecheck`、`npm run build`、`npm run check:i18n` 通过；`npm test` 208 个文件 / 2,050 个用例全通过。
- DSH `0.3.0-rc.5` 隔离环境：`npm run typecheck` 通过；`npm test` 208 个文件 / 2,050 个用例全通过。
- 新增 `request-finish` 集成用例走真实 AgentLoop + MockAdapter 错误 `finish`：宿主同一 step 只重发一次，重发请求携带 `[dropped §1§]` 占位并保留受保护的新结果；该用例在 0.4 走新事件、在 0.3 走旧事件均通过。
- 新增真实 host-turn 集成用例：在真实 `AgentRegistry` / `AgentLoop` 上验证 `ctx.agents.create`、`agentOptions` 路由、`whenIdle()` 等待、`snapshotEvents()` 读取及 `event.data.message.content` 文本提取，两套宿主均返回模型文本。

## [0.12.0] - 2026-12-22

**面板不再被右侧边栏裁切；m[1] 有了自己的节点，soft refresh 不再重写缓存前缀。**

`m[0]`/`m[1]` 的「两个锚点」在这台机器上从未成立：`deltaTarget` 找最后一个普通 user
节点，而 surface 只有一个，`deltaTarget.seq === target.seq`，于是每次 delta 变化都重写携带
冻结前缀的那个节点。生产库 7 天（2026-12-04..11）的证据：`HARD rebuild` 100 行、
`soft refresh` 84 行、**`delta refresh (m[1])` 0 行**；其中 65 次 soft refresh 发生在
provider 缓存仍然活着时（距上次响应 < 5 分钟，下一步 input > 50k），下一步 input 合计
**14,189,560 tok**，而同样条件下的 HARD 只有 3 次、613,334 tok。

### Fixed

- **展开面板 portal 到 `document.body`**（`src/client/index.js`）。DSH 的 `.composerSeat` 在活跃
  对话阶段带 `will-change: transform`，成为 fixed 后代的包含块；面板按视口计算 `right`/`bottom`
  却渲染在输入框停靠栏内，右侧边栏打开后对话列变窄，面板被推离原位并被裁剪。宿主样式注释明确
  要求 composer 内的 fixed 浮层都 portal 到 body，官方统计胶囊也如此。缺少 `react-dom` 时回退
  为内联渲染。
- **m[1] 改为尾部追加的 notice 节点**。`baseline_state.delta_node_seq`（v22 新列）记住
  它的 seq；`magicContextSource` 的 `form: 'notice'` 让宿主渲染成折叠的通知行而不是用户
  气泡，同时仍是 model-visible 的 user-role 消息。delta 变化只替换这一条，`m[0]` 一个字节
  都不动。上游正是两条独立的合成消息（`transform.rs:16974-16999`）。
- **append 必须带 `surfaceOp: 'append'`**。不带时 `Session.append` 只记录事件、不上
  surface，模型看不到 —— phase2 的集成测试正是这样抓到它的：发布后的 compartment 没有
  出现在下一个请求里。
- **`pending_drops` 改为删除**。`markDropLanded` / `retireDrop` 原先只写
  `landed_event_seq`，没有任何 DELETE，表在 2026-12-11 长到 3,345 行（最早 11-09），而
  真正落地过的 tag 只有 84 个。上游在提交事务里直接
  `DELETE FROM pending_agent_drops`（`mc-store/src/lib.rs:11106`）。新增
  `prunePendingDrops(before)` 挂在 prune-journal 上清理旧残留：首次执行删掉 2,989 行。
  `queueDrop` 的 upsert 随之简化 —— 行不存在就是纯 INSERT。
- **`dream-tool-host` 的「按位置匹配」按结果分级**：宿主回显了全部 call id 时记 info，
  只有部分回显才记 warn。实测 7 天 2,245 条全是 `echoed N of N`，把真正该看的 1,744 条
  warn 埋掉了。

**`ctx_memory` 收敛后的三处文案与一处默认值。** 跟进 `d53fbd1`（BREAKING：删除 `list` /
`search`，检索改走 `ctx_search`）与 `f6d78b8`（`get` 按 id 读回可见记忆）。

### Fixed

- **desk section 不再教模型去调已删除的能力**。`buildDeskSection()` 里两处仍写着
  「stay fully retrievable via `ctx_memory` search」与「`ctx_memory` (action: search)
  searches the archive」。这段每次会话注入，而 `action` 的 schema 枚举已不含 `search`，
  模型照着做会直接被宿主校验拒绝。改为 `ctx_search`（`sources: ["memory"]`），并补一句
  `ctx_memory (action: get)` 按 id 读回、没有文本检索。
- **`ctx_memory` 不再有默认 action**。原来是 `: 'list'`，而 `list` 分支已随该提交删除 —
  — 不传 action 的调用会得到 `Unknown action "list"`，一个指向「曾经合法」的词的消息。
  现在省略即拒绝，并列出七个可接受值。
- README 的工具表与 `search-hint.ts` 的注释同步（前者写 `Reads: list / search / get`，
  后者称向量检索仍挂在 `ctx_memory` 上，都与事实相反）。

## 调度

**调度：到期任务的取用改为按任务轮转，短周期任务不再饿死长周期任务。** 依据 2026-12-04
00:43–01:49 的实测（`curate` 到期 21 分钟没被轮到，`index-commits` 12 行从 00:43 到期直到
01:47 才跑）。

### Fixed

- **`listDueDreamTasks` 改为按任务交错**。原来 `ORDER BY next_due_at ASC`：短周期任务
  （`compress-cues` 每小时、`backfill-vectors` 每 30 分钟×12 个项目）的到期行总是排在前面，
  而一次 tick 若跑不完，下次仍从同一条开始。现在每个任务先出一行、再出第二行，任一任务最多
  被其他任务各挡一轮（`任务数 - 1`），同一任务内部仍按到期时间。上游没有这个问题，因为它
  一次只规划**一个项目**的 canonical 任务表（`planDueTasks`，`task-scheduler.ts:267`）；
  这张表跨全部项目，公平性只能在这里表达。
- **每个 tick 记一行总览** `dream: tick handled N row(s)`，带各任务的条数与跳过数。以前只有
  「某任务跑了」的行，饥饿时两种情况看起来一模一样——一次 tick 清空了整张表，还是只跑了表头。

## 记忆池

**按上游口径修正「什么算一条记忆、按什么排序」。** 依据 2026-12-03 对生产库的只读
审计（2 189 行、单日新增 218 行、召回覆盖率 1.4 %）。

### Fixed

- **`<facts>` 的兜底不再生产标签垃圾**。`compartments.ts` 的 catch-all 会把标签剥不干净的
  行原样收下；`/<[^>]*>/` 剥不掉**未闭合**的 `<CONFIG_VALUES`，于是「<CONFIG_VALUES」
  「</ARCHITECTURE>」这类碎片成了记忆（实测 8 条，importance 1–50）。上游没有这个兜底：
  `paired_elements` 跳过没有闭合的标签，未知 category 整块丢弃并计入 `dropped_facts`
  （`historian_validate.rs:380-408`）。现在兜底仍保留（模型不写分类时的容错），但只收
  「像话的行」：纯标记、裸类别名、过短的碎片一律不收。
- **historian 晋升的 `importance` 写 NULL，不再兜底成 50**。上游 `to_store_fact` 设
  `importance: None`，选择比较器把它当 `i32::MIN` 排在最后（`m0_compose.rs:175-181`）。
  写 50 让 **1 518 行**（占 active 的 69.5 %）共享同一个分数，排序只能落到「内容短的先」
  和 id 上。
- **记忆排序换成上游 `memory_selection_order`**：permanent → importance 降序（NULL 最后）
  → **最近被再次观察/验证的优先（`max(last_seen_at, verified_at)`）** → id。此前是
  utility tier → seenCount → **内容长度** → id，上游没有后两个键。第三层是让上千行可用的
  关键：没人再碰过的行自然下沉，不需要人工编辑。
- **historian 的 category 定义与上游 taxonomy 对齐**。此前 CONFIG_VALUES 写着
  「exact keys, ports, paths, **versions**」，而上游明确排除：「stable configuration
  keys/values and conventions. **Not transient measurements (test counts, sizes,
  versions)**」（`task-prompts.ts:30-39`）。`Installed HEAD = <sha>`、`Gate result: 1684
  tests passed`、`Backup taken …` 正是照着旧措辞被晋升的。现在逐类给出「不是什么」，
  并加一条可判定标准：一个月后还成立才算 fact。
- **curate 的判定口径补上上游三阶段与 KEEP 规则**。此前只处理「相似对」，不判断改写质量、
  不识别一次性测量。现在 prompt 携带：合并时改现在时并去掉会话局部信息与 commit hash、
  archive 必须有同类别存活者、以及覆盖 archive 的 KEEP 清单（must/never/always、解释
  WHY、外部系统限制、带上下文的 path、被召回用过的行）。archive 的硬约束
  （`missing-active-same-category-successor`）原本已在 `curate-safety.ts` 里。
- **curate 补上 category 轮转**。上游一次只跑一个类别，断点存在任务状态里
  （`curate-category-rotation.ts`）；五个类别的候选塞进一次调用要么溢出、要么被截断，
  而截断的批次会静默丢掉尾部。现在 `selectCurateCategoryTurn` 按 `CURATE_CATEGORIES` 顺序
  取第一个有候选的类别并推进游标（存主库 `meta`，键 `curate.cursor.<identity>`），
  每次调用的批次因此天然同类别——那正是接受闸本来要事后拒绝的情形。

**缓存命中：把「本不该重写前缀」的四条路堵掉。** 依据 2026-11-26 的实测审计
（`docs/reports/cache-audit-2026-11-26.md`）：4 天 4451 步、156 次 baseline 重建中
31 次有害，合计 1,203 万 token 的重复读取，全部落在这四条路上。

### Fixed

- **m[0] 与 m[1] 拆成两块两锚**（上游 `transform.rs:16974-16999` 的两条 frozen unit）。
  此前两段渲染进同一个 `<magic-context>` 块、挂在**第一条** user 节点上，于是任何 delta
  变化（compartment 落地、记忆晋升、画像新增）都会重写承载前缀的那个节点，整段缓存
  重算——18 次 `soft / m[0] 未变` 重建里 15 次有害，587 万 token 为「本来正确的字节」付费。
  现在 m[0] 落首节点、m[1] 落尾节点（其后的内容本来就每步重写），新增
  `<magic-context-delta>` 标记，`BASELINE_RENDER_EPOCH` 6 → 7 让旧块折一次。
- **记忆池 digest 改用渲染行**（上游 `m0_compose.rs:70` 的 `rendered_memory_ids`）。
  此前哈希 `id:updatedAt`，而 verify / classify / promote 改的 `verification_status`、
  `classified_at`、`seen_count`、`scope` 都不进 prompt——469 行 active 记忆的
  `updated_at` 被移动过，6 次 `memories-digest` 重建重读 234 万 token 换来零内容变化。
- **ttl-fold 补上后半条件**（上游 `transform.rs:3776-3779`）：`idle_ttl_fired` 之外还要求
  「上次 fold 之后真的来过一次响应」。此前同一段空闲里会连折两次，后一次重写前一次刚
  写过的前缀（实测 17:10:24 + 17:12:52、00:12:29 + 00:14:21）。回放本库省 89.7 万。
- **historian 补 chunked-content floor**（上游 `historian_chunk.rs:916,1364`）：正文不足
  1000 token 不开 run，force band 绕过，窗口 ≤1000 时不适用。此前判据只看节点数，
  12 个节点 471 token 也能成 compartment —— §C73 就是这样用 471 token 换了 35.6 万的重读。
- **跳过原因不再被丢弃**：historian 触发链算出的 `skip` 原本落在
  `// TEMP journal disabled for bisect` 上，审计时无法回答「这一 pass 为什么没摘要」。
  现在每次跳过写一行 `historian` journal，`data.phase` 即阶段。

**后台任务不再为一次重启付一天的代价。** `skipped` 原本和 `ok` 一样按 cron 推下一个槽位，
于是「此刻还拿不到路由 / 根目录」这种**环境性**跳过，会把任务直接推过一整天。

### Fixed

- **环境性跳过改为短重试**：`DreamTaskResult` 新增 `retryInMs`，`computeNextDue` 对
  `skipped + retryInMs` 取 `min(下个 cron, now + retry)`，永不越过 cron。只有
  「路由未知 / 根目录未注册」这两类跳过带它（配置关闭的跳过仍按整周期，不会每 5 分钟刷运行记录）。
  实测 2026-11-17：`verify` / `index-commits` 因一次重挂而跳过，各自被推到 11-18。
- **根目录持久化**：`dreamRoots`（identity → 目录）此前只由 pre-step 填，进程一重启就空，
  而 identity 是哈希、无法反推路径，`index-commits` / `verify` 便只能 `skipped: no project root`。
  现在 `registerDreamProject` 把 `dream.root.<identity>` 写进 meta，挂载时按
  `listDreamProjects()` 回暖，重启后无需等对话即可读文件。
  `tests/dream-scheduler.spec.ts` 新增 5 条用例。

**缓存前缀不再被一次空转的 execute 重写；historian 信封解析补齐上游语义。** 两件都不是新特性，
是把上游写进文件头和 golden 里的既有约定补回来。

### Fixed

- **baseline 用冻结时钟渲染**：`refreshBaseline` 的 SOFT 路径取 `previous.frozenAt`，只有 HARD 才推进它。
  此前 `renderBaseline({ now: Date.now() })` 让 `compartmentHeader` 的 `§Cn§ [… 12m ago]` 每分钟变一次、
  `selectTier` 还会按墙钟换档，于是 `baselineBlockOf(target.text) === block` 这个「字节相同就不动」的保护
  永远不成立——**每一次 execute pass 都重写挂在第一个 user 节点上的 baseline**，后面整段 prompt 全按未命中重算。
  上游口径见 `crates/mc-module/src/m0_compose.rs:1-9`：「same inputs → same bytes … the expiry cutoff is
  frozen at the HARD by the caller, never read here from a live clock」。回归用例
  `tests/baseline-clock-freeze.spec.ts`（删掉那一行即两条全红）。
- **实测代价**（2026-11-09 11:57 → 11-10 17:03，1726 步）：43 条 baseline 记录里 35 条是软刷新，而同一会话
  只发布了 10 个 compartment；`published=[] 且 tokensDelta=0` 的 8 连发 execute 各烧掉 27–30 万 token；
  一次空转 pass 之后的下一步 `cacheRead=32,768`、prompt=303k（只有系统提示存活）。
- **向量 lane 冷启动：空库不再把自己永久锁死。** 语义检索此前从未在这个 profile 上跑起来过，
  原因是判定链自锁：`vectorBackfill` 要求 shared-space parity 已证（`vector-backfill.ts:104`），
  parity 又要求库里已有一条同空间向量（`memory-lane.ts` 的 `dominantEmbeddingModel() === undefined`
  → `gate-closed`），而全新 corpus 的 `memory_embeddings` 本来就是空的。于是它不报错、不重试，
  只每 30 分钟记一条 `backfill-parity-unproven`——从装机到被发现，`memory_embeddings` 一直 0 行,
  模型资产也从未下载，`ctx_memory` 的语义半边静默退化成 FTS 字面匹配。
  修法只开一扇窄门：库里**一条向量都没有**时由第一个写入者决定空间（`coldStartModelId`），
  且该判断**不进 memo**，下一次调用即重新测量——一旦有行，立刻回到「必须复现库里的空间」的严格
  parity 证明（实测 `bootstrap-space` 后 61 秒即 `parity-pass, parity: 1`）。有真实空间时
  `coldStartModelId(MODEL_A, own)` 仍返回 `MODEL_A`，不会被调用方身份覆盖。
  `tests/vector-lane.spec.ts` 新增 4 条用例钉住。
- **historian 信封解析对齐上游 8 例 golden（7 例逐字一致，1 例仅空白）**：切信封当晚有 4 个用例读错 ——
  XML 实体不解码（`&lt;` 原样入库）、`<p1>` 正文里被引用的 `</p1>` 截断段落、正文里被引用的
  `</compartment>` 砍断整块（顺带把 1 条事实虚增成 15 条）、乱序 compartment 取错锚点。四种都是静默错误：
  不抛异常，只把摘要写坏。修法照上游语义 —— 实体只解一次、正文里的 close 只在最外层算、事件只认
  `<events>` 的顶层子元素、多个 compartment 取 `start` 最小者；legacy 裸 `<NAMING>` 块也认。
  `tests/historian-envelope.spec.ts` 新增 5 条用例钉住，删掉任一规则即红。

## [0.11.1] - 2026-11-07

**设置卡片目录自检。** 修复卡片把有效路由钉误标为 `(not in catalog)`：移除或改名 provider
后打开设置卡片，不会再拿过期目录比对配置值。

### Fixed

- 设置卡片不再把有效路由钉误标为 `(not in catalog)`：卡片挂载时若模型目录缓存已超过 60 秒
  就先重读一次宿主目录（`ensureFresh`）。此前目录只在 `llm/models-updated` /
  `connection/reset` 事件到达时刷新，卡片若错过事件（例如在移除/改名 provider 之后才打开），
  就会拿旧目录比对配置值，把实际存在的 `zth-anthropic/deepseek-flash` 标成不在目录中。
  事件驱动的即时刷新语义不变，只是补上了「打开时自检」这一层。自检阈值提为命名常量
  `MODEL_CATALOG_MAX_AGE_MS`（60 秒），便于按部署节奏调整。

## [0.11.0] - 2026-11-06

**设置卡片路由钉与门面重排。** 两类后台生成路由（维护 verify 与生成 historian）可以在设置
卡片里从宿主模型目录直接钉住或清空；画像评审的「无事可做」跳过改为每天一条 journal 心跳；
README 双语门面按「30 秒可装 → 5 分钟可感」重排并配实拍截图。

### Changed

- README 门面吸引力重排（双语同步）：npm registry 一行安装前置（源码构建降为开发子节）、
  新增「快速上手」（含 `ctx_reduce` → `[dropped §N§]` → `ctx_expand` 真实参数示例）、英文版
  补痛点引子与状态行、移除首段指向 DSH 的失效链接记号（DSH 无公开仓库页）、新增 npm version
  badge、能力表机制列短语化（镜像链/水位/内部日期细节下沉）、修正「`memory: {}` 才启用记忆
  车道」的过时说法（0.9.0 起默认开启，退路为 `memory.enabled: false`）、去除硬编码版本号与
  用例数；「界面与遥测」一节插入设置卡片与遥测胶囊面板实拍截图（`docs/img/`，README 用
  raw.githubusercontent 绝对 URL 引用，npm 页面可渲染且不增包体积）。
- 画像评审 pass 的「无事可做」跳过不再静默：`no-candidates` / `too-few` / `too-few-sessions`
  现在各打一条 info journal 心跳行，并同时写 24h 节流戳（`profile_last_review_at`）——每天恰好
  一条评审记录，journal 里的安静不再可能被误读为「车道死了」，也顺带消除了 `too-few-sessions`
  在池长期单会话时每 30 分钟重复打日志的隐患。失败类跳过（`llm-off` / `llm-failed` /
  `invalid-output`）语义不变：不写戳、下个 tick 重试。
- README 拆分为双语：`README.md` 默认英文完整版，`README.zh-CN.md` 中文完整版，顶部互链；
  门面重写为记忆优先的叙事（项目记忆/本地向量/共享域在前，上下文管理在后），版本与测试数据
  同步刷新（0.10.1 / 上游 v0.49.30 / 宿主 0.2.2-rc.1 / 782 用例）。

### Added

- 设置卡片新增**两档生成路由钉**（维护 / 生成两类，均成对生效）：
  - `maintenance.verifyProvider` / `verifyModel` — 元数据类后台（verify/评分/自动归档分类/画像审阅）；
  - `historian.provider` / `model` — 生成类后台（historian 带外摘要 + `/compact` 摘要，此前只能跟随会话路由）。

  两组都从宿主已配置的模型目录（客户端 `remote.session.modelCatalog()`）下拉选择，带「Auto = 跟随
  会话路由」与一键清空；宿主不提供该 RPC 的 shell 退回纯文本输入（值仍可手填）。切换 provider 时自动
  清掉不属于它的旧 model 草稿；保存按「成对钉住 / 成对清空」写回，语义与 host 的 pin 判定一致
  （`maintenance-wiring.ts`、`liveRoute`：两者都非空才钉住）。`historian.{provider,model}` 现已由
  Config schema 声明，并在 pre-step、compaction engine、`/ctx-recomp` 三条路径上**实时读取**（改配置
  下一次调用即生效）；空值 = 保持原有「跟随会话」行为。

## [0.10.1] - 2026-11-05

**发布链路切换。** 本版本没有运行时代码变更，内容是把 npm 发布认证从一次性 token 切换到
npm Trusted Publishing（OIDC）：仓库不再保存任何 npm 凭据，发布由 GitHub Actions 的 OIDC
身份授权，provenance 签名保持不变（本版本即 trusted publisher 的首次验证发布）。

### Changed

- `.github/workflows/release.yml`：移除 `NODE_AUTH_TOKEN` 与 `NPM_TOKEN` secret 依赖，发布改由
  OIDC 授权；npmjs.com 的 trusted publisher 绑定到本仓库的 `release.yml`

## [0.10.0] - 2026-11-05

**首个 npm 制品版本。** 自 0.9.0 起的累积变更；从本版本开始，推送 `v*` tag 会由 GitHub Actions
跑完整门禁并自动发布到 npm 注册表（带 provenance 签名，可在 npm 页面验证来源）。

### Added

- 上游跟进：紧急回收（emergency）的 fit 护栏——估算出的表面用量装不下时保留原结果、不再重试
  （对齐上游 #731）
- 上游跟进：historian 无进展闸——会话历史没有更新时自动档等待下一个更新节点，`forcedRange`
  手动路径放行（对齐上游 #802）
- 上游跟进：`userObservations` 产出开关——画像收集器未装备时向 prompt 注入明确的 disabled
  说明，避免模型空转
- 发布流水线：`.github/workflows/release.yml`（tag 推送 → 版本 / 分支 / 重复发布三道护栏 →
  完整门禁 → `npm publish --provenance`）

### Changed

- **展示层命名统一**：全局域（原 machine）、工作域（原 org）的界面文案、路由选项、分类提示与
  `ctx_memory` 工具描述统一为新名称；内部 token（kind 值、`dir:global:*` 身份、`suggested_domain`
  列、classifier 词表）保持不变，历史记忆与 journal 零迁移
- 依赖：`vitest` 4.1.12、`@types/node` 24.19.2 及传递依赖刷新；CI 的 actions 升到 v7，
  dependabot 对 `@deepseek-ai/*` 宿主包与主版本升级改为人工处理

### Fixed

- reduce-guidance：nudge 记录的 turn 曾是硬编码 0，使同档位的粘性抑制间隔在 ≥5 轮会话里恒满足、
  热会话会在每个 system prompt 组装时重发提醒；改为记录真实用户轮数

## [0.9.0] - 2026-10-20

**首个公开发布。** 这是本适配器第一次以独立开源仓库的形式发布：此前它作为 magic-context 仓库的
`packages/dsh-plugin` 存在，于 2026-10-08 抽出为独立仓库。本条目只描述公开发布时仓库里已有的能力，
不追溯更早的仓库内部历史。

### Added

- 以 DSH bundle 形态安装的 Magic Context 插件，包含：
  - 可逆上下文回收：工具结果打 `§N§` 标签，`ctx_reduce` 只入队、在 execute 带内落地为
    `[dropped §N§]`，`ctx_expand` 恢复原文；
  - 压力调度：持久 usage → 压力评估 → execute / defer 决策，含 `CONTEXT_WINDOW_EXCEEDED` 紧急回收；
  - historian 带外摘要：一次性 LLM 调用重放真前缀，产出四层摘要与 facts / events，只写 store
    不动线缆，execute 带内发布为 `[compacted §C<n>§]`；
  - `m[0]`/`m[1]` 记忆基线：冻结基线 + 增量车道（`<new-memories>` / `<memory-updates>` /
    `<user-profile>`），内容未变则零变更；
  - 插件自有项目记忆库（`memories.db`，基于内建 `node:sqlite`），含 `ctx_memory` 检索与读写维护；
  - 本地向量检索车道：`vendor/` 内的 onnxruntime-web WASM 后端 + 钉死 revision / sha256 的
    MiniLM 下载，失败 fail-open 降级 FTS；
  - 机器 / 组织全局域与用户画像：入队可自动化，发布永远经人审批；
  - 30 分钟维护 tick（TTL 归档、LLM verify、向量回填、全域候选入队）；
  - 可接管的 `ctx.compaction` 压缩接缝（首装默认 `registerCompactionEngine: false`）；
  - GUI 集成：插件页设置卡片、`shell.overlay` 遥测徽标与胶囊面板、`session-notice` 会话流提示。
- 界面文案中英双语，`npm run check:i18n` 校验两侧字典一致。
- 公开的本地闸门：`npm run typecheck`、`npm test`、`npm run build`、`npm run check:i18n`，
  以及一次跑完的 `npm run gate`。
- 开源仓库配套文档：`README.md`、`docs/`、`CONTRIBUTING.md`、`SECURITY.md`、
  `CODE_OF_CONDUCT.md`、`NOTICE`、本 CHANGELOG，以及 GitHub issue / PR 模板与 CI 工作流。

### Notes

- 上游基线 **magic-context v0.46.0**（commit `651c105a9`，MIT）；本仓库新增部分 © 2026 wukai，
  整体以 MIT 发布，见 [LICENSE](LICENSE)。
- 运行环境：Node.js **>= 22.19**（依赖内建 `node:sqlite`，不引入原生模块）。已在 DSH
  **0.2.1-rc.1** 上用 Node 24.15 验证；CI 覆盖 Node 22.x 与 24.x。
- 插件数据目录沿用上游命名空间（`~/.local/share/cortexkit/magic-context-dsh-poc/`）以保持出处
  连续，自 2026-10-13 起与上游 MC 数据库分家，插件自有 `memories.db` 无共享兼容义务。

[Unreleased]: https://github.com/yxxyun/dsh-plugin-magic-context/compare/v0.12.0...HEAD
[0.12.0]: https://github.com/yxxyun/dsh-plugin-magic-context/compare/v0.11.1...v0.12.0
[0.10.1]: https://github.com/yxxyun/dsh-plugin-magic-context/compare/v0.10.0...v0.10.1
[0.10.0]: https://github.com/yxxyun/dsh-plugin-magic-context/compare/v0.9.0...v0.10.0
[0.9.0]: https://github.com/yxxyun/dsh-plugin-magic-context/releases/tag/v0.9.0
