# 调度饥饿：curate 为什么 21 分钟没被轮到（2026-12-04）

## 现象

按用户要求把 curate 的 `next_due_at` 提前到 01:28:39，此后 5 次 tick（01:29、01:33、01:39、
01:47）都没有跑它；直到把其他到期任务全部推开，curate 才在 01:49:43 运行。

同一时间窗，`index-commits` 有 12 行从 **00:43** 就到期，直到 **01:47:34** 才跑。

## 根因

`listDueDreamTasks`（`src/core/stores.ts`）的排序只有到期时间：

```sql
SELECT * FROM dream_schedule
 WHERE enabled = 1 AND next_due_at IS NOT NULL AND next_due_at <= ?
 ORDER BY next_due_at ASC, task ASC
```

两个因素叠加：

1. **短周期任务天生排在前面**。`compress-cues` 每小时、`backfill-vectors` 每 30 分钟 × 12 个
   项目 = 12 行，`index-commits` 每 2 小时 × 12 行。任何一行到期时间早于 curate，就排在它
   前面。
2. **重试会立刻重新到期**。`computeNextDue` 对 `skipped + retryInMs` 返回
   `min(cronNext, now + retry)`，所以一个「跳过（无 llm 路由）」的 compress-cues 几分钟后就
   再次到期，继续占据表头。

一次 tick 若没能清空整张表，下一次仍从同一条开始——表头任务永远先跑，表尾任务永远轮不到。

上游不存在这个问题：`planDueTasks`（`dreamer/task-scheduler.ts:267`）按**单个项目**遍历
canonical 任务列表，项目之间没有共享的全局排序。这张表跨全部项目，公平性必须在存储层编码。

## 修复

`listDueDreamTasks` 改为**按任务交错（round-robin）**：

1. SQL 仍按到期时间取值（保证同一任务内部有序）；
2. JS 按 `task` 分槽（lane）；
3. 每轮从每个 lane 取一行，直到取满 `limit` 或没有更多。

效果：任一任务最多被其他任务各挡一轮，即等待上限为 `任务数 - 1` 个位置，与该任务有多少行、
邻居有多少行无关。

实测（2026-12-04 08:03 的真实表，14 行到期）：

| 位置 | 旧排序 | 新排序 |
|---|---|---|
| 1 | compress-cues | compress-cues |
| 2 | compress-cues | backfill-vectors |
| 3 | backfill-vectors | compress-cues |
| … | backfill-vectors ×12 | … |

旧排序下 `backfill-vectors` 的 12 行连成一片，其他任务若此刻到期只能排在它们之后；新排序下
两个任务逐行交替。

## 可观测性

每个 tick 增加一行总览：

```
dream: tick handled 14 row(s)   {"tasks":{"compress-cues":2,"backfill-vectors":12},"skipped":0}
```

依据：排查这次问题花了一小时，主要原因是 journal 只记录了「哪个任务跑了」。一次 tick 清空整张
表、还是只跑了表头，两种情况下的逐任务日志完全一样。

## 测试

`tests/dream-schedule-fairness.spec.ts`（6 条）：

- 单行任务不会被 12 行的批量任务挤到第 13 位；
- 同一任务内部保持到期顺序；
- 轮次由等待最久的任务开启；
- `limit` 仍然生效，且截断的是尾部；
- 未到期的任务不出现；
- 相同到期时间下顺序稳定。

门禁：199 文件 / 1 952 用例全绿，`tsc --noEmit` 与 `npm run build` 干净；重挂后 boot 08:02:22
晚于 lib 构建 08:01:50，已在运行。

## 未做

- **curate 的 cron 仍是每周六 03:37**。这次只修了公平性，没有改周期。按当前积压（239 个
  候选对 ÷ 6 对/次 = 40 次），每周一次要 9 个月清完，而日增 150–300 行。要提高频率或
  `curateMaxPairs`，是另一个决定。
- **多进程环境**：当时有 6 个 DSH 进程在跑 tick，靠 `dream:memory:<project>` 的 lease 串行。
  这不影响公平性修复，但会让"为什么没跑"更难观察（多个进程各跑各的，日志交错）。
- **`index-commits` 从 00:43 到 01:47 一直到期却不跑**，直接原因被本轮修复覆盖（它现在会和
  其他任务交替），但它为什么能在表头待一小时而一次都不执行，没有单独定位——若再次出现，新的
  总览行会显示出来。
