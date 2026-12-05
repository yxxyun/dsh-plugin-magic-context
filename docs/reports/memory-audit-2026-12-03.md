# 记忆池审计与修正（2026-12-03）

只读审计对象：`~/.local/share/cortexkit/magic-context-dsh-poc/memories.db`（schema 96）。
对照：上游 `D:\code\magic-context`（`c904949e1`，v0.49.104）。
审计脚本：`%TEMP%\mc-mem\*.mjs`（`node:sqlite`，`readOnly: true`）。

## 一、审计发现

总量 **2 189 行**（active 2 184 / archived 5），**单日新增 137–301 行**（11-23 之前是
13–75）。按项目：`git:17f8972` 1 226 行、`dir:bccf09f` 603、本项目 `git:6888e55` 159。

| 指标 | 值 |
|---|---|
| 被召回 ≥1 次 | **31 行（1.4 %）** |
| importance = 50 | **1 518 行（69.5 %）** |
| importance ≥ 70 | 345 行，其中被召回 7 行（2.0 %） |
| 有 mural cue | 107 行（4.9 %） |
| 已验证 | 902 行 |
| 重复（normalized_hash） | 4 组 8 行 |
| `curate_refusals` | 0 行（curate 从未真正运行） |

四个问题，逐个对照上游后修正。

## 二、问题 1：`<facts>` 兜底生产标签垃圾

**现象**：9 行内容的全部就是标记或类别名。

```
#978  "<CONFIG_VALUES"                         imp=2
#986  "</CONFIG_VALUES>"                        imp=1
#987  "<ARCHITECTURE"                           imp=50
#996  "</ARCHITECTURE>"                         imp=50
#1708 "<CONFIG_VALUES"                          imp=50
#1714 "</CONFIG_VALUES>"                        imp=50
#1306 "CONFIG_VALUES"                           imp=50
#1310 "ARCHITECTURE"                            imp=50
#1703 "<facts_moved_placeholder>none</facts_moved_placeholder>"  imp=50
```

**根因**：`compartments.ts` 的 catch-all——`<facts>` 里一个分类块都没解析出来时，把整块
剥标签后按行全部收进 CONSTRAINTS。`replace(/<[^>]*>/g, ' ')` 只能剥完整标签，
**未闭合的 `<CONFIG_VALUES` 原样留下**，被 `linesOf` 切成一行。

**上游**（`historian_validate.rs:380-408`）：没有兜底。
1. `paired_elements` 从每个开标签向后找**同名闭标签**，找不到就跳过（注释：「An opening
   tag with no matching close is skipped and the scan resumes just after its `<`」）；
2. category 不在 `HISTORIAN_CATEGORIES` 白名单 → 整块丢弃，计入 `dropped_fact_blocks`
   与 `dropped_facts`，`tracing::warn` 一条；
3. fact 正文必须是列表项（`^\s*\*\s*(.+)$`），裸文本进不来。

**修正**：兜底保留（模型完全不写分类时的容错仍有价值），但加了 `isProseLine` 判定：
纯标记残片、裸类别名、少于 8 字符的碎片不收。上游的三条结构约束在这里合并成一条谓词，
因为本适配器的解析器是容错型（要吃掉各种畸形输出），不能像上游那样硬拒。

## 三、问题 2：`importance` 被兜底成 50

**现象**：1 518 行（69.5 %）分数完全相同，排序无区分度。

**上游**：
- `to_store_fact` 写 `importance: None`（`historian.rs:216-227`）——historian 推来的 fact
  **没有分值**，表列本身可空（`mc_memories.importance INTEGER`，无 DEFAULT）；
- 选择比较器 `importance.unwrap_or(i32::MIN)`，NULL 排**最后**，然后按
  `max(last_seen_at, verified_at)` 降序，最后 id（`m0_compose.rs:160-188`）。

上游不给分值是诚实的：historian 的 `importance` 属性评的是**compartment**
（「这一段对继续工作有多重要」），不是单条事实。给 fact 一个 compartment 分数是偷换问题。

**修正两处**：
1. `INSERT_MEMORY` 的 `50` → `NULL`（`memory-write.ts`）；
2. `compareMemoryPriority` 换成上游三层：permanent → importance 降序（NULL 最后）→
   最近强化时间 → id。原来后两层是 utility tier 与**内容长度**，上游都没有。

`utilityTier` 保留导出（compress-cues 与面板仍按它分类），但不再进入排序——它会盖过
importance，与意图相反。

## 四、问题 3：category 定义与上游 taxonomy 相反

**现象**：单日 200+ 行里包含大量一次性数据。

```
#2183  Installed HEAD = origin/main = 8c72bba (after 3aabb63)
#2182  Backup taken 2026-11-23: backups/dsh-magic-context-20261123-0935…
#2185  Gate result at 8c72bba: 147 test files, 1684 tests passed
#2166  门禁结果：146 test files / 1667 tests passed；typecheck 干净
```

**根因**：historian prompt 的 CONFIG_VALUES 定义写着「exact keys, ports, paths,
**versions**」——把 `versions` 明确列为该类内容。

**上游**（`task-prompts.ts:30-39`）：

```
CONFIG_VALUES — stable configuration keys/values and conventions.
                Not transient measurements (test counts, sizes, versions).
```

**修正**：prompt 逐类改写，每类都写「不是什么」，并加一条可判定标准
（「一个月后还成立才算 fact」）。prompt 总长仍在上限内（< 10 000 字符，测试钉住）。

## 五、问题 4：curate 从未运行，且只做 pair 合并

**现象**：`curate_refusals` 0 行；`dream-registry.ts` 里 curate 默认关闭且
`curateDryRun` 默认 `true`。prompt 是「每个 item 是一对相似记忆，判断是不是同一条」。

**上游**（`task-prompts.ts:115-139`）：三阶段整池卫生，**按 category 轮转**。

```
Phase A — Consolidate duplicates
Phase B — Improve wording（drop session-local context and commit hashes）
Phase C — Archive only into a surviving project memory
KEEP, overriding an archive: must/never/always · explains WHY ·
  EXTERNAL-system limit · path/config WITH context · retrieval_count>0
```

**修正**：prompt 补齐 Phase B/C 的判定口径与 KEEP 覆盖清单，加两段「一次性测量不是 fact」
（test counts / versions / SHAs / backup paths），并**补上 category 轮转**。

### category 轮转（本轮补齐）

上游一次只跑一个 category（`buildCuratePrompt`：「This run covers the whole of the
`<category>` category (the other categories run in later windows)」），断点存在任务状态里
（`curate-category-rotation.ts`：`{curate: {cursor, activeCategory}}`）。

理由不是正确性而是预算：五个 category 的候选放进一次调用，要么溢出，要么被截断，而**被
截断的批次会静默丢掉尾部**——没被看到的 pair，其重复就永远留在池子里。轮转还让每次调用的
批次天然同类别，这正是接受闸本来要事后拒绝的情形。

实现：
- `selectCurateCategoryTurn(pairs, cursor)` —— 纯函数，从 cursor 起按
  `CURATE_CATEGORIES`（上游 `MEMORY_CATEGORY_ORDER`）找第一个有候选的类别，跳过空的，
  返回 `nextCursor = 该类别索引 + 1`（与上游 `categoryStartIndex` 的
  `(activeIndex + 1) % len` 一致）；
- `CurateDeps` 增加 `categoryCursor` / `onCategoryTurn`；
- 游标存主库 `meta`，键 `curate.cursor.<project identity>`，按项目各自轮转；
- `CurateOutcome` 增加 `category`，`candidates` 改为「本次类别内的候选数」（原来是全库）。

**未移植的一点**：agent 工具面。上游 curate 是一个能用 `ctx_memory_curate` 自由改整池的
agent；本宿主后台任务没有写工具，只能「模型出 JSON 判定 → 宿主应用」。判定规则可以照搬，
操作面不能。

archive 的硬约束（必须有同类别活跃存活者）**已经存在**（`curate-safety.ts`
`missing-active-same-category-successor`），与上游一致，无需改动。

## 六、验证

| 项 | 测试 | 用例 |
|---|---|---|
| 1 | `tests/historian-fact-noise.spec.ts` | 7：未闭合标签、裸类别名、裸闭标签、过短碎片、无分类prose仍保留、正常分类块、`a < b` 这类引用不被误伤 |
| 2 | `tests/memory-budget.spec.ts` + `tests/memory-promotion.spec.ts` | 排序 4 条（importance 降序 / NULL 最后 / 最近强化 / 不用长度与措辞）；写入断言 `importance` 为 `null` |
| 3+4 | `tests/memory-taxonomy-prompts.spec.ts` | 9：taxonomy 措辞、不再邀请 versions、KEEP 清单、transient 判定、现在时改写、同类别存活者、两条禁令不合并 |
| 4 | `tests/curate-category-rotation.spec.ts` | 7：按 cursor 取类别并推进、断点续跑、整轮遍历五类各一次、跳过空类别、无候选返回空、越界游标归零、批次不混类别 |

门禁：**198 文件 / 1 946 用例全绿**，`tsc --noEmit` 与 `npm run build` 干净。

## 七、存量数据

改动只影响**新写入**的行：现有 1 532 行 importance = 50 不会自动变成 NULL，9 行标签垃圾
也不会自己消失。

**上游的做法是不自动删**：Phase C 明写「Leave standalone low-value or stale entries
unchanged for a human to review」——没有存活者的「多余」判定等于删除，会被拒。所以这 9 行
留给人工确认，候选语句（**尚未执行**）：

```sql
UPDATE memories
   SET status='archived', updated_at=<now>
 WHERE id IN (978, 986, 987, 996, 1306, 1310, 1703, 1708, 1714);
```

`importantce` 的历史行不必回填：新写入的行是 NULL，排序已经把 NULL 排在最后；要提升某行
则跑一次 `classify-memories`（它本来就负责给分）。

## 八、遗留

- **curate 仍未启用**。prompt 与 gate 都就位了，但 `dream-registry.ts` 里它默认关闭且
  `curateDryRun` 默认 `true`。要不要开、要不要先跑一段时间 dry-run，是使用策略问题，
  判据得先定（比如「连续 N 次 dry-run 无拒绝再转正」）。
- **召回覆盖率 1.4 % 是结构性的**，排序修正只把它的一部分动起来。真正的腾挪要等 curate
  跑起来做合并与淘汰。
- **mural cue 覆盖 4.9 %**，compress-cues 的吞吐是另一条线，本次未涉及。
