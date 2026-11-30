# 上游对齐状态（mc-upstream a1ca346 ↔ dsh-plugin-magic-context）

这份表的用途是**可核查**：每一行要么指向本仓库的一个 commit，要么写明为什么不做。
不写"大概一致"。

上游 `packages/plugin/src/hooks/magic-context/` 共 211 个模块、82,729 行（不含测试）。
本地按功能而非文件对应，所以对照表按**行为**组织。

## 已对齐（每项有 commit 与测试）

| 行为 | 上游位置 | 本地 | commit |
|---|---|---|---|
| 触发链顺序（tail_size → meaningfulness → proactive floor → redundancy） | `compartment-trigger.ts` | `management-pass.ts` | 本轮前 |
| trigger 预算与 chunk 预算分离 | `derive-budgets.ts:49,74` | `historian.ts` `historianTriggerBudget`/`historianChunkTokens` | 本轮前 |
| 保护边界按 token 推导（非固定节点数） | `protected-tail-boundary.ts:266` | `core/protected-tail.ts` | e03b5d4 |
| 失败原因结构化分类 | — | `historian-failure.ts` | 本轮前 |
| 连续失败 N 次向用户报 | — | `session-notice.ts` | cd8b18b |
| importance 的 0 分语义 | `compartment-parser.ts:335` | `compartments.ts` | 0d2c7dc |
| tier 衰减曲线（含 budget pressure） | `decay-curve.ts` | `core/decay-curve.ts` | ba46b3a |
| baseline 渲染格式戳 | `inject-compartments.ts:1816` | `management-pass.ts` `BASELINE_RENDER_EPOCH` | 92e0bbc |
| 新近窗口内的小结果不删 | `apply-operations.ts:132` | `drop-landing.ts` | ad75bb8 |
| `/ctx-flush` | `execute-flush.ts:10` | `dsh/flush-command.ts` | 0c4b3d0 |
| `/ctx-dream` 手动触发 | `command-handler.ts:370` | `dsh/dream-command.ts` | 206c3e0 |
| `/ctx-embed` 状态与回填 | `command-handler.ts` isEmbed | `dsh/embed-command.ts` | cff248b |
| 记忆预算：证据优先 + 严格前缀 | `inject-compartments.ts:333-364` | `core/memory-budget.ts` | 13b1739 |
| m[0] 边界用 compartment 序号 | `inject-compartments.ts:972` | `stores.ts` schema v17 | ada4226 |
| m[0] 段序（memory 在 history 之后） | `inject-compartments.ts:2408-2442` | `core/compartments.ts` | aa91a95 |
| baseline 锚点跳过占位符 | `inject-compartments.ts:835` | `management-pass.ts` | 2dc2648 |
| 记忆行带 `#id` + 渲染顺序 id 稳定 | `inject-compartments.ts:2327,1286` | `memory-bridge.ts` | e9a6f5f |
| 记忆按 category 分组、`<project-memory>` | `inject-compartments.ts:2332` | `compartments.ts` | 0ddda08 |
| historian 侧 `<project-memory>`（无 id） | `inject-compartments.ts:301` | `memory-bridge.ts` + `historian.ts` | 56cddb2 |
| 预算按来源保底 | `inject-compartments.ts:2063` | `core/memory-budget.ts` | bc426c8 |

## 平台差异（不移植，附理由）

| 上游机制 | 为什么不做 |
|---|---|
| `lkg-slot.ts` + `lkg-replay.ts`（2,009 行） | 请求快照重放，用于「provider 拒绝后回到上一个好请求」。DSH 的 session 层自带 `repair.ts` 修 tool-pairing，不存在 OpenCode 那种 frozen replay 形态 |
| `rust-mode-*.ts` + `module-*.ts`（约 12,000 行） | Rust 模块桥（`mc-module`）。DSH 没有这个模块，功能由本地 TypeScript 直接实现 |
| `selectHiddenMessagesAtCompactionSeam` | OpenCode 原生压实**裁掉前缀**留下的接缝孤儿。本地压实是**替换**（`[compacted §C<n>§]` 占位节点），后续消息上下文由摘要提供，不存在孤儿 |
| `session_meta` 表的四列 drain 记账 | 本地用 `drain_state` 表（schema v15） |
| TUI 通知 / dashboard 推送 | DSH 有自己的 GUI 与 dashboard 实现 |
| `command-handler` 的 `throwSentinel` | OpenCode 的命令协议；DSH 的 `commands.register` 返回结果对象 |

### 目标点名的七项（逐条附本地依据）

对齐口径要求这些机制**不移植**、且理由写在注册表里。以下每一行都能在本地代码或
上游源码里找到对应位置，而不是「因为 DSH 不一样」。

| # | 上游机制 | 不移植的理由 | 本地依据 | 上游位置 |
|---|---|---|---|---|
| 1 | OpenCode 的 part/branch 模型 | DSH 的会话面是**节点替换**，不能往历史中间插一条消息。`compartment` 的 m[0]/m[1] 因此是两个锚点上的两块冻结文本，而不是同一分支上的两段 part | `src/dsh/management-pass.ts`（「the host's surface can only replace a node in place, not insert a message before the history」）；`compartments.ts` 的 `region: 'm0' \| 'm1'` | `transform.rs` 的 part/branch 组装 |
| 2 | OpenCode 2 的 id-less `system` 行（instruction-supersession） | 该机制存在的**唯一**前提是「指令更新以无 id 的 `system` 行存进 `session_message`」。DSH 没有这种行，也就没有需要按 store identity 退休的指令 | 本地无 `session_message` 表；指令走 developer/system 消息 | `instruction-supersession`，依赖 `hostInstructionRow` |
| 3 | Pi 的 provider 抽象 | DSH 自带 `@deepseek-ai/dsh-llm` 的 provider/seam；再包一层是对同一件事的第二次抽象 | `src/core/tool-loop.ts` 直接消费 `llm.stream({provider, model, messages, maxTokens, signal})` | `pi-*` |
| 4 | priced-pass-sizing | 上游按 OpenCode 的「计费 pass」预算排布压缩时机；DSH 有真实 usage 上报与压力百分比，直接用压力而不是模拟计费 | `journal` 的 `pass` 行记 `pressure` / `estSurfaceTokens` / `usage` | `priced-pass-sizing` |
| 5 | hidden-child 子会话 | **2026-11-30 推翻此前的判断。** 原结论是「dream 调用不进会话面，没有需要隔离的会话」，据此手写了请求装配，结果六条契约逐轮修正后二次请求仍被 provider 拒绝（`finish=error`）。现改为**使用宿主 `agentLoop.createAgent` 的子会话**（`src/dsh/host-turn.ts`）：请求形状归宿主所有，它无法与自己不一致。代价是子会话会落盘，需在渲染层隐藏 | `agentLoop.createAgent` 实测可用；子会话落盘于 `~/.dsh/sessions/_no-cwd/dream-turn-*`（实测 5467 字节） | `hidden-child-*` |
| 6 | local-wire-reading | 上游在 provider 不报 usage 时读本地 wire 推算 token；DSH 的 provider 报 usage，无需旁路读取 | `pass` 行的 `usage` 实测非空：`{"input":484,"cacheRead":350720,"cacheWrite":0}`；`estWireTokens` 恒等于 `estSurfaceTokens`，是估算而非读 wire | `local-wire-reading` |
| 7 | `workspace` 表 | 共享语义一致（引用式共享：记忆留在原 `project_path`，按成员身份过滤），只是载体不同 —— 本地是 `domain_members` | `src/core/memory-bridge.ts` 的 `peersFor` 读 `domain_members` 成员的 `shareable = 1`，对应上游 `FOREIGN_VISIBLE_SQL` | `mc-store/src/lib.rs:79` 的 `workspace_members` |

**第 5 与第 6 条是同一条链的两端**：因为 dream 调用不写会话面（5），所以不需要隐藏子会话；
因为 provider 报 usage（6），所以不需要读 wire。两条都是「上游为一个 DSH 不存在的问题付的代价」。

## 未逐行核对（诚实标注）

这些模块本地**有**对应实现，但我没有逐行比过：

| 上游模块 | 本地 | 备注 |
|---|---|---|
| `transform-postprocess-phase.ts`（5,307） | `management-pass.ts` + `pre-step.ts` | 变换后处理；本地流程不同（DSH 的 surface 模型），逐行无意义，需按行为抽查 |
| `read-session-raw.ts` / `read-session-chunk.ts`（3,967） | `core/session-history.ts` | 会话读取与分块；上游为 Rust 侧准备数据结构 |
| `tail-hygiene-walk.ts`（1,451） | `management-pass.ts` 的 drop 段 | 尾部卫生；本地已对齐其小结果保护部分 |
| `tag-messages.ts`（1,401） | `seams.ts` + `tool-bridge.ts` | 打标；DSH 的 tag 由 `ctx_reduce` 分配，机制不同 |
| `compartment-runner-*.ts`（2,855） | `historian.ts` | 上游拆成 incremental / historian / host-runner 三个文件 |
| `auto-search-worker-client.ts`（976） | `memory-search.ts` + 工具面 | 上游是 worker 进程 |
| `system-prompt-hash.ts`（882） | `core/...` → `pre-step.ts` 的 `observeSystemPrompt` | **已实现**（f79ae2e 判定 + 7a74899 观察点）。曾长期不工作：观察点写在 `systemPrompt.context` 的回调里，而那个回调的参数是 `AssembleContext` 不是 `PromptAssembly`，`renderPrompt` 拿到它就抛错、被空 catch 吞掉。真机 `baseline_state.system_hash` 每行都是 null 才暴露出来 |

## 紧急 fail-closed 全链（已接线）

| 环节 | 上游位置 | 本地 | commit |
|---|---|---|---|
| 判定 | `transform-postprocess-phase.ts:1901` | `core/emergency-fail-closed.ts`（10 条测试） | f726f39 |
| provider 证明的 limit | `providerProvenLimitTokens`（:1915） | `core/provider-limit.ts`（10 条）→ `meta: proven.limit.<p>\|<m>` | 33818a5 |
| arm 状态 | `needsEmergencyRecovery` + `emergencyRecoveryOrigin`（storage-meta-persisted.ts:2138） | `drain_state.overflow_armed_at/origin`（schema v19） | 29d0f74 |
| pre-step 消费 | 同上 | `{ kind: 'reject' }` + 会话内说明 | 2895e72 |
| join 测试 | — | `tests/fail-closed-join.spec.ts`（6 条） | 2895e72 |

**能力边界**：本地没有 trusted 的 wire 测量（chars/4 是估算），所以只走「armed +
provider_overflow + 本轮没折 → 拒绝」这一条。disarm 需要可信测量，代码路径在、暂时
不会触发——这是诚实的能力边界，不是逻辑缺失。

## 教训：同一概念有两份实现，而正在用的那份是错的

这个项目在 2026-11-18 一天之内踩了三次**同一形状**的错误。写下来，因为它们是同一类，
不是三个巧合。

| # | 概念 | 两份实现 | 结果 |
|---|---|---|---|
| 1 | 保护尾巴有多大 | `emergency.ts` 的 `min(64k, max(8k, ctx×5%))` vs `protected-tail.ts` 的完整推导 | 低压力保护不足、高压力不收缩 |
| 2 | 请求有多大 | `surfaceTokens`（只看 text）vs `surfaceWireTokens`（全部 block） | 低估 2.4 倍，紧急回收的「装不装得下」判据反了 |
| 3 | 渲染格式变没变 | `renderEpoch` vs `maxCompartmentId` vs `systemHash` | 第三个从未被写入（参数类型错），分支一直是死的 |

三者的共同点：**正确的那份先写好了，错的那份因为更早存在、更简单、更适合调用点，就被一直用着**。

### 这次怎么发现的

都不是靠读代码，是靠**把本地数字和外部事实对上**：

- 保护窗口：`emergency-drop.spec.ts` 的用例标题写着 `clamp(5% × window, 8k, 64k)`——
  这个字面值和 `protected-tail.ts` 里的公式不一致，标题本身就是证据
- 请求大小：`scripts/wire-pairing-probe.mjs` 把 pass 与 usage 两条时间线并排，一眼看到
  `cache_read=411k` 而估算是 175k
- system hash：`baseline_state.system_hash` 每一行都是 null。**一个本该有值的字段一直是
  null，比任何断言失败都响**

### 可复用的判据

1. **同一个量如果能在两处算出来，先问哪一处被调用**。`scripts/unwired-modules.mjs` 查的是
   文件级；函数级要靠 `grep` 调用点。
2. **字段长期为 null / 为 0 是一个断言**。没人写的字段和没人读的字段一样值得追。
3. **测试用例的标题里如果有具体数字，那个数字就是契约**。公式一变，标题会先露馅。
4. **本地数字必须和外部事实对一次账**（provider 的 usage、DB 的实际行数）。只跟自己比，
   错的那份永远自洽。

## 一个贯穿全局的口径问题（2026-11-18 发现并修复）

`seams.ts:301` 的 `text` 视图按设计排除 tool-call 的 arguments 与 reasoning 块：

    /** Concatenated text blocks (tool-call arguments excluded — they are not text). */
    readonly text: string

`surfaceTokens` 就建在这个视图上。所以它不是「请求要花多少 token」，而是「surface 上有
多少文本」。实测缺口 2.4 倍（估算 175k，账单 415k）——工具调用密集的会话里，被排除的
部分就是大头。

**受影响的是所有拿它当「请求大小」用的决策点**：

| 位置 | 原先 | 现在 |
|---|---|---|
| force band 的 #731 guard（`management-pass.ts`） | `surfaceTokens` | `surfaceWireTokens` |
| overflow 后的紧急回收（`index.ts`） | `surfaceTokens` | `surfaceWireTokens` |
| pass 的精度样本（`pre-step.ts`） | `surfaceTokens` + system | wire + system |
| 回收量统计（journal 的 before/after） | `surfaceTokens` | **保留**——衡量的是文本减少，口径本就对 |

前两处是决策：`reclaimForEmergency` 用估算判断「即使全删也装不下」。乐观 2.4 倍的输入
会让它答「装得下」，于是执行一次根本不够的删除。这正是 #731 guard 要防的事，而它的
输入曾经是错的。

**保留 text 口径的地方**：渲染、tier 选择、保留窗口内的内容判断——它们关心的是文本
本身，不是账单。

## 自创部分已清理（2026-11-18）

审计方法：对 `src/core/*.ts` 与 `src/dsh/*.ts` 逐个查「有没有别的文件 import 它」，再对
每个导出查调用点。工具是 `scripts/unwired-modules.mjs`，可复跑。

### 删掉了什么（-954 行）

| 文件 | 行数 | 理由 |
|---|---|---|
| `src/core/memory-chunk.ts` | 226 | 分块函数，只有测试和 backfill 脚本引用 |
| `src/core/chunk-store.ts` | ~155 | `memory_chunks` 的读写；4 个 chunk 专属导出**零生产引用** |
| `src/core/corpus-store.ts` 的 `ADAPTER_ADDITIONS_DDL` + `ensureAdapterTables` | 47 | 唯一的用途就是建那张没人读的表 |
| `src/dsh/memory-lane.ts` 的建表调用 | 8 | 同上 |
| `scripts/backfill-chunks.mjs` | — | 手动回填脚本 |
| `tests/chunk-store.spec.ts` + `tests/memory-chunk.spec.ts` | 363 | 对应两个被删模块 |

**为什么判定是自创**：上游 `grep chunkMemory` 在 `mc-upstream` 里零命中。它的 chunk 是
**compartment 级**（`chunk-embedding-writer.ts` 对摘要分块），memory 级分块不存在。

### 保住了什么

`cosineScore` 有 **8 处生产引用**（`curate-memories` / `git-commit-search` /
`primer-cluster` / `primer-search`），它只是恰好住在 `chunk-store.ts` 里。已迁到
`src/core/vector-math.ts`，四个 import 跟着改。

这也说明为什么删除前必须逐个查调用点：删模块会带走活着的邻居。

### 用户数据库里的残留（未动）

`memories.db` 里 `memory_chunks` 表**仍然存在，221 行数据**。代码已不再建、不再读、不再写。
没有 DROP，因为删除数据是不可逆的，而这张表的存在不影响任何行为。

要彻底清理时：

```sql
DROP TABLE memory_chunks;
DROP INDEX IF EXISTS idx_memory_chunks_model;
```

先确认不需要这些向量再做——它们对应的记忆内容本身还在 `memories` 表里。

## 已接线（但通过 CLI 而非运行路径）

| 模块 | 行数 | 接在哪 |
|---|---|---|
| `core/domain-reconcile.ts` | 668 | `scripts/domain-reconcile.mjs`（SQL 与 IO 在脚本侧，判定是纯函数） |

这是合理的形态：域复核对齐是一次性的运维动作，不需要进 pre-step。

## 已知缺口

### 第二层判据的实测（可复现）

`scripts/gate-window-probe.mjs` 直接驱动 `gateMemories`，用真实 `memories.db`
与真实 git 工作区做前后对照，不依赖两小时调度：

```
池 636 行，其中 147 行有文件映射
目标记忆 id=917  文件=src/core/maintenance.ts
改动前: gate=incremental  inScope=116  目标 917 不在池中
改动后: gate=incremental  inScope=118  目标 917 在池中
```

改动只是往文件末尾追加一行注释，**记忆文本不变** —— 正是判据描述的条件。
`inScope` 从 116 涨到 118：目标行与另一条引用同文件的记忆一起回到池中。

跑法：`node scripts/gate-window-probe.mjs`（`PROBE_PROJECT` / `PROBE_REPO` 可覆盖）。
脚本结束时把文件写回原内容，`git status` 保持干净。

### `tool-loop` 上游是 7 条，本地覆盖 5 条

`task-registry.ts` 里 `requiresTools: true` 共 **7** 条（`grep -c` 实测），
此前本文与项目记忆都写成「5 条」，且列表漏了 `map-memories` 与 `verify-broad` —— **记错了**。

| 任务 | 上游 `toolLoopPurpose` | 本地 transport | 接线 |
|---|---|---|---|
| `map-memories` | 只读文件工具，定位每条记忆描述的代码 | **tool-loop** | `locate` 接缝（`locate` → `runToolLoop`） |
| `verify` | 只读文件工具，按代码复核 | **tool-loop** | `verify.tools` → `{ tools }` |
| `verify-broad` | 同上 | **tool-loop** | 共用 `verify` 的 handler |
| `maintain-docs` | 只读文件工具，调查文档修正 | **tool-loop** | 2026-11-30 接线 |
| `curate` | **`ctx_memory` 工具**，应用 merge/archive | `host-evidence` | 见下方差异说明 |
| `retrospective` | 搜索工具，调查过去会话的摩擦点 | `host-evidence` | 需要检索接口，独立一步 |
| `refresh-primers` | 只读调查工具，回答常驻问题 | **tool-loop** | 2026-11-30 接线 |

**`maintain-docs` 的在线状态**：接线完成（`df8a5d7`），但本仓库没有
`ARCHITECTURE.md` / `STRUCTURE.md`，所以每轮仍报 `no-docs` —— 与上游一致，
因为上游硬编码的正是这两个名字。

`docFiles` 接缝此前**声明了但没人赋值**（`index.ts` 从未传入），
注释里"可覆盖"的说法是假的。已接进配置（`d26b63e`）：
`dreamer.docFiles: ["ALIGNMENT.md"]` 即可让这条车道真的读到文档并走工具循环。
**未在本机启用**：profile 配置里含既有策略，不宜为验证而改动；
在线证据因此仍是 `no-docs` 这一条，工具路径本身只有单元测试覆盖。

### 每条车道的证据等级（不把"接线完成"当成"跑通了"）

| 车道 | 在线证据 | 备注 |
|---|---|---|
| `verify` / `verify-broad` | **有**：7 步 13 次调用 → 3753 字符判决 → 8 verified，回退 0 次 | 工具机制的唯一在线证明 |
| `map-memories` | **有**：`asked locate about 1`，正例 `1 kept` 并落库 | 首个模型产出的映射 |
| `maintain-docs` | 仅有 `no-docs`（车道在跑，工具路径未被触发） | handler 级测试 + 变异验证 |
| `refresh-primers` | 仅有 `no-primers`（primers 表为 0） | 3 条接线测试 |
| `curate` | `dry run: 0 merge, 0 archive, 3 keep` | 按设计不同类 |

`verify` 与另外三条共用**同一段接线**（`deps.verify.tools()` → `runToolLoop`），
所以工具机制在线上已被证明；后两条缺的是**本机没有候选**
（没有那两个文档名、没有 primer 簇），不是接线可疑。
要补这两条的在线证据，需配 `dreamer.docFiles` 或攒出一个 primer 簇 —— 都是环境决定。

**7 条里唯一还没碰的是 `retrospective`**：它的工具需求是检索接口，是独立一步。

**覆盖 5 / 7。** `curate` 的上游需求与其余六条不同类，理由记在
`dream-registry.ts` 的 `curate` 条目里：它要的是会改状态的 `ctx_memory`，
本适配器用「模型返 JSON、宿主应用」达到同样终态，且 `curateDryRun` 默认 true
（未 opt-in 前不写任何东西）。给模型一个可写工具会增加一条本宿主没有审批路径的
写入通道，而语料最终状态不变。

判据是代码而不是措辞：`tools` 目前有**两处**交接点
（`verify` 的 handler，以及 `buildLocateByReading` / `maintain-docs` 共用的
`deps.verify.tools()`）；`map-memories` 走的是 `locate` 接缝而不是直接拿工具集。

**2026-11-30 07:30 的判断「先别接」已被推翻**：当时工具轮次还不能收尾
（`finish=error`），接更多车道只会复制同一个失败。08:19 打通后按同一类
（只读文件工具）接上了 `maintain-docs`，并给 `map-memories` 加了 `locate`。

**使能条件已于 2026-11-30 08:19 打通。** 工具轮次现在能收尾：

```
08:18:04  step 0  2 calls, 70 chars
08:18:13  step 1  3 calls
08:18:21  step 2  2 calls
…
08:19:27  step 6  0 calls, 3753 text chars   ← 模型停止调用并作答
08:19:27  verify: 8 verified, 0 rewritten, 0 archived, 8 skipped
回退粘贴证据次数：0
```

7 步、13 次工具调用，判决由工具读到的证据直接支撑，**没有一次回退**。
打通它需要三处修正，每一处都是独立缺陷：

1. **assistant 消息缺 `source`** —— `dsh-opencode-go/lib/index.js:1573` 无条件读
   `message.source.replayState`，缺了就在请求构造阶段抛 TypeError，
   表现成一条只说 `finish=error` 的空步骤；
2. **没有数字预算** —— 模型 8 步 16 次调用还在成对读文件，从不收口；
   给 `BUDGET: at most 16 tool calls … STOP CALLING TOOLS` 后才终止；
3. **输出预算 16384 不够** —— 推理吃光整份额度，`finish max-tokens`、0 判决；
   与 `compress-cues` 同一面墙，统一到 32000。

### `map-memories`：locate 已接线并实测运行，判断质量未达标

上游这条车道声明 `requiresTools: true`，理由是「needs read-only file tools to
**locate** the code each memory describes」。本地原本是**纯机械提取**（正则找路径再解析），
不调模型 —— 一条写着「增量门控按 git 变更决定哪些记忆进池」的记忆**不含路径**，
于是被记为 `file-independent`。那是「磁盘上没有任何东西能反驳它」的断言，
门控从此不再看它（实测 636 行里 489 行如此）。

已加 `locate` 接缝：核心保持无模型、可测；handler 用与 `verify` 同一套工具循环；
返回的每个路径仍过 `resolvePath`（防模型编造不存在的文件）。

**实测（2026-11-30 09:33:50）**：

```
map-memories: mapped 1 (1 file-independent), asked locate about 1 path-less row(s), resolved 0
map-memories locate: 23 chars, 0 entr(ies), 0 kept, 0 rejected, 13 tool call(s) over 9 step(s)
原文: {"files": {"2320": []}}
```

**机制通了，判断没通**：模型调查了 13 次、走了 9 步，最后仍返回空数组 ——
而这条记忆描述的 `src/core/verify-gate.ts` 是能搜到的。

过程中被修掉的两个真缺陷，都值得记住：

1. **locate 缺数字预算**（`a13838d`）—— 首版 0 字符、`truncated` 无从得知，
   摘要只说 `resolved 0`，看起来像模型的判断。补上预算 + `truncated` 标记后
   才看见「是我们的上限结束了运行」。
2. **「邀请」不是「任务」**（`3090422`）—— 首版写「Use the read-only tools…」，
   模型 23 字符秒回、零工具调用。改成 `PROCEDURE — … do not skip step 1` 后
   才变成 13 次调用。这与 `VERIFY_TOOL_INSTRUCTION` 记录的
   「92 text deltas / ZERO tool calls」是同一课。

**打通了（2026-11-30 10:20:50）**：

```
map-memories locate: 47 chars, 1 entr(ies), 1 kept, 0 rejected,
        12 tool call(s) over 7 step(s), file list 1201 path(s)
原文: {"files": {"2320": ["scripts/score-diff.mjs"]}}
2320 映射行: [{"file_path":"scripts/score-diff.mjs","mapping_origin":"mapper"}]
```

对照同一批的前一轮（10:10:57，清单还没进 prompt）：

```
locate: 23 chars, 0 entr(ies), 0 kept, listSize undefined
原文: {"files": {"2320": []}}
```

**前者 0 kept、后者 1 kept 并落库。** 差别就是文件清单有没有交给模型。
`2320` 的文本里不含任何路径，所以这个映射只能来自 locate —— 是本车道第一个正例。

打通它一共修掉五个缺陷，每一个都单独可复用：

1. **`locate` 缺数字预算** —— 首版 0 字符，且 `truncated` 无从得知
2. **「邀请」不是「任务」** —— "Use the read-only tools…" 得到 23 字符、零调用；
   `PROCEDURE … do not skip step 1` 才得到 12 次调用
3. **空数组的逃生口是我自己写的** —— 必须写明它的语义后果
   （"nothing on disk can ever contradict the memory"），而不只是"允许"
4. **工具不在仓库里运行** —— 模型按
   `cwd: …\deepseek-harness\default-workspace` 找，于是指向 `skills/story*`
5. **清单必须排序** —— `openRepoFileIndexes` 并了每个已知项目的树，
   全局字母序切 1200 条会把本仓库的 `src/` 挤到截断线以外；
   按批次文本给路径打分后，`listSize 1201` 且目标在列

**仍未达标**：选中的文件语义不对（记忆描述的是增量门控，它选了
`scripts/score-diff.mjs`）。机制已通，判断质量待调 —— 这是下一步，
不再是接线问题。

**其余待办**：`maintain-docs` 接线；`no-docs` / `no-primers` 的排查。

0. **精度样本重新积累中**。`estWireTokens` 从 2026-11-18 13:06 才开始写（此前同一个
   key 被赋予过三种含义，详见教训一节）。旧 key 下的真实读数已经很好：

   ```
   12:36:09  1.34     12:58:22  1.34
   12:40:52  1.35     13:00:39  1.18
   12:50:36  1.37     13:02:48  1.30
   12:53:15  1.35     13:03:55  1.30
   12:56:03  1.58     13:04:20  1.30
   ```

   median 1.30，p10 1.18 / p90 1.58，spread 1.34 —— 已在 `trusted` 门槛（≤1.35）
   以内。缺的只是样本数（10 对 → 30 对）。**这是时间问题，不是代码问题。**

1. **`freezeReasoningOnBustingPass`**（`transform-postprocess-phase.ts:590`）：缓存必然
   失效的那一轮把 assistant 的 reasoning 块剥掉。thinking 文本通常很大，缓存既然已废，
   剥掉是纯收益。**未做**：本地 `replaceSurfaceRange` 是真的替换（原内容只能靠
   `sourceEventSeqs` 追溯），不可逆；上游只是记 id、渲染时跳过。做之前要先实测
   thinking 在本地会话里的 token 占比，否则是拿不可逆换未知收益。

2. **`transform-postprocess-phase` 剩余部分**（5,307 行）：已按**导出函数**逐项分类
   （见下），未做逐行比对——两边架构不同，逐行没有意义。

### `transform-postprocess-phase` 逐项分类

| 导出 | 判定 |
|---|---|
| `evaluateEmergencyFailClosed` | **已移植**（f726f39 + 2895e72） |
| `freezeReasoningOnBustingPass` / `ProactiveThinkingStrip` | **待实测**：见缺口 1 |
| `servesThinkingBlock` / `firstServedDivergenceIndex` / `ThinkingBindingRecoveryApplication` | **平台差异**：OpenCode 的 thinking 块跨轮连续性协商。DSH 的 session 自己持有 reasoning 块，不做「服务/不服务」的逐轮判断 |
| `PendingCompactionMarker` / `reconcileMarkerRepresentation` / `clearPendingCompactionMarkerAfterSuccessfulDrain` / `CompactionMarkerStrategy` | **平台差异**：这些解决的是「transform 阶段注入可能失败、要重试直到成功」。DSH 用 `replaceSurfaceRange` 做持久原子替换，没有「待注入」这个中间态 |
| `isSyntheticHeadMessage` | **平台差异**：识别 OpenCode 的 synthetic head message。DSH 的合成节点靠 `source.kind`（`magic-context` / `compact-checkpoint`）区分，不需要形状嗅探 |
| `resetDegradedCacheCount` | **平台差异**：OpenCode 侧对「缓存能力降级」的计数。DSH 没有这个概念 |
| `rustMode*`（约 12 个） | **平台差异**：Rust 模块桥 |
| `FinalizeMessageRepresentationOptions` / `ConfirmedAbortClient` / `PostTransformPhaseResult` | 数据结构，随各自的行为一起处置 |

## 结论

**结构性的对齐工作已完成。** 从第 1 轮到第 37 轮：

- 20 项行为逐条对齐上游，每项有 commit 与测试
- 6 项判定为真正的平台差异，各有不移植的技术理由
- 3 次「同一概念两份实现」的缺陷被发现并修掉（保护窗口、请求大小、渲染格式戳）
- 1 条自创且无人读的链（`memory_chunks`）被审计出来并记录，处置待定

剩下的三项都不需要再写代码：一项在攒数据，两项需要外部判断（不可逆操作的收益、
逐行核对的意义）。

