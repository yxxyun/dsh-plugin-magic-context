/**
 * The memory→files mapping: what it records, and what it must never lose.
 *
 * The distinction these cases protect is "mapped as file-independent" versus
 * "never mapped". Both look like an empty file list, and collapsing them makes
 * the mapper re-ask about a row forever — which is the failure upstream's
 * sentinel exists to prevent.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureOwnCorpusStore } from '../src/core/corpus-store.ts'
import { openMemoryWriter } from '../src/core/memory-write.ts'

const silent = () => ({ info() {}, warn() {}, error() {}, debug() {} })

function corpus(): { path: string; writer: ReturnType<typeof openMemoryWriter>; done: () => void } {
  const dir = mkdtempSync(join(tmpdir(), 'mc-map-'))
  const path = join(dir, 'memories.db')
  ensureOwnCorpusStore(path)
  const writer = openMemoryWriter({ dbPath: path, logger: silent(), now: () => 1_000 })
  // Close before removing: on Windows a live SQLite handle makes the directory
  // un-removable (EPERM), and the failure surfaces as every test in the file.
  return {
    path,
    writer,
    done: () => {
      try { writer.close() } catch { /* already closed */ }
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

/** Insert a memory and return its id. */
function seed(writer: ReturnType<typeof openMemoryWriter>, identity: string, content: string): number {
  const result = writer.writeMemory({ identity, category: 'ARCHITECTURE', content, sessionId: 's' })
  expect(result.ok).toBe(true)
  return (result as { id: number }).id
}

const ID = 'git:map-test'

describe('memory_verifications mapping', () => {
  it('records files as mapped-but-unverified, then promotes them on verification', () => {
    const { writer, done } = corpus()
    try {
      const id = seed(writer, ID, 'director.py:12 sets the ratio')
      expect(writer.recordMemoryMapping({ identity: ID, memoryId: id, files: ['director.py'], now: 1_000 })).toBe(1)
      expect(writer.memoryFileMappings(ID, [id]).get(id)).toEqual(['director.py'])
      // Mapped is not verified: the mapper records WHICH files, nobody has read
      // them yet. A verify pass is what turns that into a verdict.
      expect(writer.recordMemoryVerification({ identity: ID, memoryId: id, now: 2_000 })).toBe(1)
    } finally { done() }
  })

  it('distinguishes "mapped as file-independent" from "never mapped"', () => {
    const { writer, done } = corpus()
    try {
      const independent = seed(writer, ID, 'Always reply in Simplified Chinese.')
      const unmapped = seed(writer, ID, 'Something nobody has looked at yet.')
      writer.recordMemoryMapping({ identity: ID, memoryId: independent, files: [], now: 1_000 })

      // Both read as "no files"...
      expect(writer.memoryFileMappings(ID, [independent, unmapped]).get(independent)).toEqual([])
      expect(writer.memoryFileMappings(ID, [unmapped]).has(unmapped)).toBe(false)
      // ...but only one is still in the mapper's queue. Collapsing these two
      // makes the mapper ask about the same file-independent row forever.
      expect(writer.unmappedMemoryIds(ID, [independent, unmapped])).toEqual([unmapped])
    } finally { done() }
  })

  it('replaces a mapping instead of accumulating stale files', () => {
    const { writer, done } = corpus()
    try {
      const id = seed(writer, ID, 'was in a.ts, moved to b.ts')
      writer.recordMemoryMapping({ identity: ID, memoryId: id, files: ['a.ts', 'old/c.ts'], now: 1_000 })
      writer.recordMemoryMapping({ identity: ID, memoryId: id, files: ['b.ts'], now: 2_000 })
      expect(writer.memoryFileMappings(ID, [id]).get(id)).toEqual(['b.ts'])
    } finally { done() }
  })

  it('answers the incremental question: which memories cite a changed file', () => {
    const { writer, done } = corpus()
    try {
      const citesA = seed(writer, ID, 'a.ts holds the rule')
      const citesB = seed(writer, ID, 'b.ts holds another rule')
      const independent = seed(writer, ID, 'a process rule with no file')
      writer.recordMemoryMapping({ identity: ID, memoryId: citesA, files: ['src/a.ts'], now: 1_000 })
      writer.recordMemoryMapping({ identity: ID, memoryId: citesB, files: ['src/b.ts'], now: 1_000 })
      writer.recordMemoryMapping({ identity: ID, memoryId: independent, files: [], now: 1_000 })

      expect(writer.memoriesTouchedBy(ID, ['src/a.ts'])).toEqual([citesA])
      expect(writer.memoriesTouchedBy(ID, ['src/b.ts', 'src/c.ts'])).toEqual([citesB])
      expect(writer.memoriesTouchedBy(ID, [])).toEqual([])
    } finally { done() }
  })

  it('keeps memory ids distinct when two memories share a file', () => {
    const { writer, done } = corpus()
    try {
      const first = seed(writer, ID, 'one claim about lib/x.ts')
      const second = seed(writer, ID, 'another claim about lib/x.ts')
      writer.recordMemoryMapping({ identity: ID, memoryId: first, files: ['lib/x.ts'], now: 1_000 })
      writer.recordMemoryMapping({ identity: ID, memoryId: second, files: ['lib/x.ts'], now: 1_000 })
      // A file that backs two memories must return both — returning one would
      // silently skip half the pool on every incremental pass.
      expect(writer.memoriesTouchedBy(ID, ['lib/x.ts']).sort()).toEqual([first, second].sort())
    } finally { done() }
  })

  it('can forget every mapping so a better resolver can redo the work', () => {
    const { writer, done } = corpus()
    try {
      const id = seed(writer, ID, 'wrote stores.ts, meaning src/core/stores.ts')
      writer.recordMemoryMapping({ identity: ID, memoryId: id, files: ['stores.ts'], now: 1_000 })
      expect(writer.memoryFileMappings(ID, [id]).get(id)).toEqual(['stores.ts'])

      // The mapper is idempotent — it only considers rows with NO mapping row —
      // which also means a mapping written by an earlier, worse resolver is never
      // revisited. Measured 2026-11-29: 145 of 390 rows in one project held bare
      // filenames written before the resolver existed.
      expect(writer.clearMemoryMappings(ID)).toBe(1)
      expect(writer.memoryFileMappings(ID, [id]).has(id)).toBe(false)
      // And the row is back in the mapper's queue.
      expect(writer.unmappedMemoryIds(ID, [id])).toEqual([id])

      writer.recordMemoryMapping({ identity: ID, memoryId: id, files: ['src/core/stores.ts'], now: 2_000 })
      expect(writer.memoryFileMappings(ID, [id]).get(id)).toEqual(['src/core/stores.ts'])
    } finally { done() }
  })

  it('leaves other projects alone when clearing', () => {
    const { writer, done } = corpus()
    try {
      const mine = seed(writer, ID, 'mine')
      const other = writer.writeMemory({
        identity: 'git:other', category: 'CONSTRAINTS', content: 'theirs', sessionId: 's',
      }) as { id: number }
      writer.recordMemoryMapping({ identity: ID, memoryId: mine, files: ['a.ts'], now: 1_000 })
      writer.recordMemoryMapping({ identity: 'git:other', memoryId: other.id, files: ['b.ts'], now: 1_000 })

      writer.clearMemoryMappings(ID)
      // A whole-project reset must not reach across projects: another project's
      // mappings are the product of ITS resolver and its own file tree.
      expect(writer.memoryFileMappings('git:other', [other.id]).get(other.id)).toEqual(['b.ts'])
    } finally { done() }
  })
})
