/**
 * `map-memories`: the mapping it writes, and the one thing it must not claim.
 *
 * The dangerous case here is a row that silently becomes "file-independent"
 * because the extractor found nothing. That is a decision with consequences —
 * the row never enters the incremental pool again — so it has to be visible in
 * the counts, and the line suffix in a reference has to be stripped or the
 * mapping will never match a `git diff` path.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureOwnCorpusStore } from '../src/core/corpus-store.ts'
import { openMemoryWriter } from '../src/core/memory-write.ts'
import { mappingPath, runMapMemoriesTick } from '../src/core/map-memories.ts'

const silent = () => ({ info() {}, warn() {}, error() {}, debug() {} })

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'mc-mapmem-'))
  const path = join(dir, 'memories.db')
  ensureOwnCorpusStore(path)
  const writer = openMemoryWriter({ dbPath: path, logger: silent(), now: () => 1_000 })
  return {
    writer,
    done: () => {
      try { writer.close() } catch { /* closed */ }
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const ID = 'git:map'

function seed(writer: ReturnType<typeof openMemoryWriter>, content: string): number {
  const result = writer.writeMemory({ identity: ID, category: 'ARCHITECTURE', content, sessionId: 's' })
  expect(result.ok).toBe(true)
  return (result as { id: number }).id
}

describe('mappingPath', () => {
  it('strips a line number and a line range', () => {
    expect(mappingPath('src/a.ts:12')).toBe('src/a.ts')
    expect(mappingPath('src/a.ts:12-14')).toBe('src/a.ts')
    expect(mappingPath('src/a.ts')).toBe('src/a.ts')
  })

  it('leaves a colon that is not a line suffix alone', () => {
    // Windows-style and scp-style paths must survive: stripping at the last
    // colon would leave `C` and map the row to nothing.
    expect(mappingPath('C:/a/b.ts')).toBe('C:/a/b.ts')
  })
})

describe('runMapMemoriesTick', () => {
  it('maps the paths a memory names, without the line suffix', async () => {
    const { writer, done } = harness()
    try {
      const id = seed(writer, 'director.py:12 sets the aspect ratio, see also render/x.ts')
      const result = await runMapMemoriesTick({ writer, identity: ID, now: () => 2_000 })
      expect(result.mapped).toBe(1)
      expect(result.independent).toBe(0)
      expect(writer.memoryFileMappings(ID, [id]).get(id)).toEqual(['director.py', 'render/x.ts'])
    } finally { done() }
  })

  it('records a path-free memory as independent and counts it as such', async () => {
    const { writer, done } = harness()
    try {
      seed(writer, 'Always answer in Simplified Chinese.')
      const out = await runMapMemoriesTick({ writer, identity: ID, now: () => 2_000 })
      expect(out.mapped).toBe(1)
      // Named separately from `mapped`: mapping 40 rows of which 38 are
      // independent did almost nothing for the verify pool.
      expect(out.independent).toBe(1)
      expect(out.files).toBe(0)
    } finally { done() }
  })

  it('does nothing on a second run over the same pool', async () => {
    const { writer, done } = harness()
    try {
      seed(writer, 'a.ts holds it')
      const first = await runMapMemoriesTick({ writer, identity: ID, now: () => 2_000 })
      const second = await runMapMemoriesTick({ writer, identity: ID, now: () => 3_000 })
      expect(first.mapped).toBe(1)
      // Idempotent by construction: it only considers rows with no mapping row.
      expect(second.mapped).toBe(0)
      expect(second.scanned).toBe(0)
    } finally { done() }
  })

  it('deduplicates a path mentioned twice in one memory', async () => {
    const { writer, done } = harness()
    try {
      const id = seed(writer, 'lib/x.ts does A; later lib/x.ts does B as well')
      await runMapMemoriesTick({ writer, identity: ID, now: () => 2_000 })
      expect(writer.memoryFileMappings(ID, [id]).get(id)).toEqual(['lib/x.ts'])
    } finally { done() }
  })

  it('reports an empty pool instead of writing anything', async () => {
    const { writer, done } = harness()
    try {
      const out = await runMapMemoriesTick({ writer, identity: ID, now: () => 2_000 })
      expect(out.reason).toBe('empty-pool')
      expect(out.mapped).toBe(0)
    } finally { done() }
  })

  it('reports a pool that hit its read ceiling instead of claiming the project is done', async () => {
    const { writer, done } = harness()
    try {
      for (let i = 0; i < 6; i += 1) seed(writer, `lib/f${String(i)}.ts holds part ${String(i)}`)
      // Five rows are read, six exist: the task can only speak for the five.
      const out = await runMapMemoriesTick({ writer, identity: ID, now: () => 2_000, poolLimit: 5 })
      expect(out.pool).toBe(5)
      expect(out.truncated).toBe(true)

      // And a second run does NOT reach the sixth: the read window is the same five
      // rows every time, because `listMemories` orders by category/updated_at/id and
      // mapping a row changes none of them. Repeating the task cannot widen coverage —
      // only a higher ceiling can. That is precisely why the old fixed 400 left 513
      // rows permanently invisible while every run reported success.
      const second = await runMapMemoriesTick({ writer, identity: ID, now: () => 3_000, poolLimit: 5 })
      expect(second.pool).toBe(5)
      expect(second.truncated).toBe(true)
      expect(second.scanned).toBe(0)
    } finally { done() }
  })

  it('does not report truncation when the ceiling is above the corpus', async () => {
    const { writer, done } = harness()
    try {
      for (let i = 0; i < 3; i += 1) seed(writer, `lib/g${String(i)}.ts holds part ${String(i)}`)
      const out = await runMapMemoriesTick({ writer, identity: ID, now: () => 2_000 })
      expect(out.pool).toBe(3)
      // Absent, not false: `truncated` is only present when the ceiling binds, so a
      // reader cannot mistake "asked and got no" for "never asked".
      expect(out.truncated).toBeUndefined()
    } finally { done() }
  })

  it('maps every row when the ceiling covers the corpus', async () => {
    const { writer, done } = harness()
    try {
      const ids: number[] = []
      for (let i = 0; i < 6; i += 1) ids.push(seed(writer, `lib/h${String(i)}.ts holds part ${String(i)}`))
      // The whole point of raising the ceiling: one run covers the project, instead of
      // 200 rows per tick against a 400-row window that never grows.
      const out = await runMapMemoriesTick({ writer, identity: ID, now: () => 2_000 })
      expect(out.truncated).toBeUndefined()
      expect(out.mapped).toBe(6)
      const mapped = writer.memoryFileMappings(ID, ids)
      for (const id of ids) expect(mapped.get(id)?.length).toBe(1)
    } finally { done() }
  })

  it('reports how much is left, so "mapped 0" cannot mean "done" by accident', async () => {
    const { writer, done } = harness()
    try {
      for (let i = 0; i < 6; i += 1) seed(writer, `lib/r${String(i)}.ts holds part ${String(i)}`)
      // A batch of 2 against a pool of 6: the run is legitimate and incomplete, and
      // only `remaining` says so. Upstream carries the same field for the same reason.
      const first = await runMapMemoriesTick({ writer, identity: ID, now: () => 2_000, batchSize: 2 })
      expect(first.pool).toBe(6)
      expect(first.mapped).toBe(2)
      expect(first.remaining).toBe(4)

      const second = await runMapMemoriesTick({ writer, identity: ID, now: () => 3_000, batchSize: 200 })
      expect(second.mapped).toBe(4)
      expect(second.remaining).toBe(0)
    } finally { done() }
  })

  it('reaches every row without a window, which a capped pool could not', async () => {
    const { writer, done } = harness()
    try {
      const ids: number[] = []
      for (let i = 0; i < 260; i += 1) ids.push(seed(writer, `lib/w${String(i)}.ts holds part ${String(i)}`))
      // 260 rows is above the batch size but inside one default pool read: the whole
      // PROJECT must be visible, or the tail is unreachable forever (the old 400
      // window was the same defect at a larger scale).
      const out = await runMapMemoriesTick({ writer, identity: ID, now: () => 2_000 })
      expect(out.pool).toBe(260)
      // The batch cap bounds work per run, not coverage — and `remaining` is what says
      // the run was partial instead of finished.
      expect(out.mapped).toBe(200)
      expect(out.remaining).toBe(60)
      expect(out.truncated).toBeUndefined()

      // The second run picks up exactly where the first stopped: same window, so the
      // 60 rows the first could not fit are still there to be found.
      const next = await runMapMemoriesTick({ writer, identity: ID, now: () => 3_000 })
      expect(next.mapped).toBe(60)
      expect(next.remaining).toBe(0)
    } finally { done() }
  })

  it('asks the model only about rows whose text names no path', async () => {
    // Upstream's mapper declares `requiresTools: true` — "needs read-only file tools to
    // locate the code each memory describes". Extraction alone records such a row as
    // file-independent, which tells the gate nothing on disk can contradict it, and it is
    // then never re-visited (measured 2026-11-30: 489 of 636 rows in one project).
    const { writer, done } = harness()
    try {
      const cites = seed(writer, 'src/core/stores.ts holds the journal')
      const silentRow = seed(writer, 'the scheduler retries a failed dream twice')
      const asked: number[][] = []
      await runMapMemoriesTick({
        writer, identity: ID, now: () => 2_000,
        locate: async (rows) => {
          asked.push(rows.map(row => row.id))
          return new Map([[silentRow, ['src/core/scheduler.ts']]])
        },
      })
      // The row that already cites a path is not worth a model call.
      expect(asked[0]).toEqual([silentRow])
      expect(writer.memoryFileMappings(ID, [cites]).get(cites)).toEqual(['src/core/stores.ts'])
      // And the finding is stored as a real mapping.
      expect(writer.memoryFileMappings(ID, [silentRow]).get(silentRow)).toEqual(['src/core/scheduler.ts'])
    } finally { done() }
  })

  it('keeps the mechanical mappings when the lookup throws', async () => {
    // A failed model call must not cost the rows extraction already resolved; the
    // path-less rows simply stay unmapped for the next tick.
    const { writer, done } = harness()
    try {
      const id = seed(writer, 'src/core/stores.ts holds the journal')
      const outcome = await runMapMemoriesTick({
        writer, identity: ID, now: () => 2_000,
        locate: async () => { throw new Error('llm unavailable') },
      })
      expect(writer.memoryFileMappings(ID, [id]).get(id)).toEqual(['src/core/stores.ts'])
      expect(outcome.mapped).toBe(1)
    } finally { done() }
  })
})
