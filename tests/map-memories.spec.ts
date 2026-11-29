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
})
