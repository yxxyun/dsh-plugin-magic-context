/**
 * The `files` field on a verified verdict: the only path by which a wrong
 * mapping heals.
 *
 * `map-memories` resolves paths from text with a regex, so a file that moved
 * leaves the map pointing at a path that no longer exists. The gate then finds no
 * change at that path, and the memory is re-verified forever without ever being
 * corrected. Upstream requires the field for this reason (verify-prompt.ts:51):
 * "record what you actually verified against".
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureOwnCorpusStore } from '../src/core/corpus-store.ts'
import { openMemoryWriter } from '../src/core/memory-write.ts'
import { parseVerdicts, runVerifyTick } from '../src/core/verify-memories.ts'

const ID = 'git:verdict-files'
const ROUTE = { provider: 'p', model: 'm' }
const silentJournal = () => ({ info() {}, warn() {}, error() {} }) as never

describe('parseVerdicts files', () => {
  it('reads a comma-separated string, which is the shape the prompt shows', () => {
    const parsed = parseVerdicts('{"verdicts":[{"id":1,"verdict":"verified","files":"src/a.ts,src/b.ts"}]}')
    expect(parsed[0]?.files).toEqual(['src/a.ts', 'src/b.ts'])
  })

  it('reads an array, which is what a JSON answer naturally carries', () => {
    const parsed = parseVerdicts('{"verdicts":[{"id":1,"verdict":"verified","files":["a.ts","b.ts"]}]}')
    expect(parsed[0]?.files).toEqual(['a.ts', 'b.ts'])
  })

  it('deduplicates and trims', () => {
    const parsed = parseVerdicts('{"verdicts":[{"id":1,"verdict":"verified","files":" a.ts , a.ts ,b.ts "}]}')
    expect(parsed[0]?.files).toEqual(['a.ts', 'b.ts'])
  })

  it('leaves the field absent when the model did not report one', () => {
    const parsed = parseVerdicts('{"verdicts":[{"id":1,"verdict":"verified"}]}')
    // Absent means "no correction offered", not "the backing set is empty" — an
    // empty mapping would mark the memory file-independent and retire it.
    expect(parsed[0]?.files).toBeUndefined()
  })

  it('treats an empty string as absent for the same reason', () => {
    const parsed = parseVerdicts('{"verdicts":[{"id":1,"verdict":"verified","files":""}]}')
    expect(parsed[0]?.files).toBeUndefined()
  })
})

describe('a verified verdict rewrites the mapping', () => {
  function harness() {
    const dir = mkdtempSync(join(tmpdir(), 'mc-vfiles-'))
    const root = join(dir, 'p')
    mkdirSync(join(root, 'src'), { recursive: true })
    writeFileSync(join(root, 'src/a.ts'), 'export const x = 1\n')
    const dbPath = join(dir, 'memories.db')
    ensureOwnCorpusStore(dbPath)
    const writer = openMemoryWriter({ dbPath, logger: { info() {}, warn() {}, error() {}, debug() {} } as never, now: () => 1_000 })
    return {
      root,
      writer,
      done: () => {
        try { writer.close() } catch { /* closed */ }
        rmSync(dir, { recursive: true, force: true })
      },
    }
  }

  it('records the set the model reported instead of the mapped one', async () => {
    const h = harness()
    try {
      const seeded = h.writer.writeMemory({ identity: ID, category: 'ARCHITECTURE', content: 'a.ts declares x', sessionId: 's' })
      const id = (seeded as { id: number }).id
      // The mapper guessed `a.ts` at the root; the real file is `src/a.ts`.
      h.writer.recordMemoryMapping({ identity: ID, memoryId: id, files: ['a.ts'], now: 1_000 })

      const llm = {
        stream() {
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: '{"verdicts":[{"id":' + String(id) + ',"verdict":"verified","files":"src/a.ts"}]}' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
      await runVerifyTick({
        writer: h.writer, identity: ID, projectRoot: h.root,
        llm: llm as never, route: ROUTE, sessionId: 's', journal: silentJournal(),
        now: () => 2_000,
      })
      // The mapping now points at a path the gate can find — which is the whole
      // point: without this the memory is re-verified forever.
      expect(h.writer.memoryFileMappings(ID, [id]).get(id)).toEqual(['src/a.ts'])
    } finally { h.done() }
  })

  it('keeps the existing mapping when the model reports no files', async () => {
    const h = harness()
    try {
      const seeded = h.writer.writeMemory({ identity: ID, category: 'ARCHITECTURE', content: 'a fact', sessionId: 's' })
      const id = (seeded as { id: number }).id
      h.writer.recordMemoryMapping({ identity: ID, memoryId: id, files: ['src/a.ts'], now: 1_000 })

      const llm = {
        stream() {
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: '{"verdicts":[{"id":' + String(id) + ',"verdict":"verified"}]}' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
      await runVerifyTick({
        writer: h.writer, identity: ID, projectRoot: h.root,
        llm: llm as never, route: ROUTE, sessionId: 's', journal: silentJournal(),
        now: () => 2_000,
      })
      // A verdict that says nothing about files must not ERASE what the mapper
      // found: an empty set would mark the row file-independent and retire it.
      expect(h.writer.memoryFileMappings(ID, [id]).get(id)).toEqual(['src/a.ts'])
    } finally { h.done() }
  })
})
