/**
 * The mural chain, end to end, on a real corpus.
 *
 * Three separate pieces had to exist before this could pass, and each was missing
 * at some point during the alignment work:
 *   1. `compress-cues` writing `memories.mural_cue` (it ran 0 times for months);
 *   2. somebody passing `muralCues` into `renderBaseline` (nothing did);
 *   3. the hash still matching the content the cue was compressed from.
 *
 * Measured 2026-11-29: after the write, `node -e` over the live corpus recalled 40
 * rows, 30 of them carried a cue whose hash matched, and `renderBaseline` produced a
 * `<mural>` block listing them. This file makes that chain a test instead of a
 * one-off script.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createHash } from 'node:crypto'
import { ensureOwnCorpusStore } from '../src/core/corpus-store.ts'
import { openMemoryWriter } from '../src/core/memory-write.ts'
import { cueContentHash, runCompressCuesTick } from '../src/core/compress-cues.ts'
import { renderBaseline } from '../src/core/compartments.ts'

const ID = 'git:mural-chain'

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'mc-chain-'))
  const dbPath = join(dir, 'memories.db')
  ensureOwnCorpusStore(dbPath)
  const writer = openMemoryWriter({ dbPath, logger: { info() {}, warn() {}, error() {}, debug() {} } as never, now: () => 1_000 })
  return { writer, done: () => { try { writer.close() } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }) } }
}

/**
 * The RENDERER's rule, which is not just "read the cue".
 *
 * `muralCuesFor` compares `cueContentHash(content)` against the stored hash before
 * rendering, because a cue describes the text it was compressed FROM. A helper that
 * skipped the comparison would pass on a stale cue and hide exactly the failure this
 * file exists to catch.
 */
function cuesFor(
  writer: ReturnType<typeof harness>['writer'],
  ids: readonly number[],
  contents: ReadonlyMap<number, string>,
): string[] {
  const state = writer.muralCueState(ID, ids)
  const out: string[] = []
  for (const id of ids) {
    const entry = state.get(id)
    if (entry === undefined || entry.cue === null || entry.hash === null) continue
    const content = contents.get(id)
    if (content === undefined) continue
    if (cueContentHash(content) !== entry.hash) continue
    out.push(entry.cue)
  }
  return out
}

describe('compress-cues → muralCues → <mural>', () => {
  it('carries a cue from the model answer into the rendered m[0] block', async () => {
    const h = harness()
    try {
      const seeds: number[] = []
      for (let i = 0; i < 3; i += 1) {
        const written = h.writer.writeMemory({
          identity: ID, category: 'ARCHITECTURE', importance: 90,
          content: `component number ${String(i)} owns the scheduler`, sessionId: 's',
        })
        seeds.push((written as { id: number }).id)
      }
      const manifest = seeds.map(id => `<cue id="${String(id)}">c${String(id)}→sched</cue>`).join('')

      const outcome = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: { async *stream() { yield { type: 'text-delta', text: `<cues>${manifest}</cues>` } } },
      })
      expect(outcome.written).toBe(3)

      const contents = new Map(seeds.map((id, index) => [id, `component number ${String(index)} owns the scheduler`]))
      const cues = cuesFor(h.writer, seeds, contents)
      expect(cues).toHaveLength(3)

      const block = renderBaseline({
        now: Date.now(), baseline: [], delta: [], memories: ['- [1] a fact'],
        budgetTokens: 10_000, muralCues: cues, region: 'm0',
      })
      expect(block).toContain('<mural>')
      expect(block).toContain('c' + String(seeds[0]) + '→sched')
      // The block is the LAST thing in m[0]: a mnemonic separated from the memory
      // list it summarises is read as a separate instruction.
      expect(block.indexOf('<mural>')).toBeGreaterThan(block.indexOf('a fact'))
    } finally { h.done() }
  })

  it('drops the cue once the memory it describes changes', async () => {
    const h = harness()
    try {
      const written = h.writer.writeMemory({
        identity: ID, category: 'ARCHITECTURE', importance: 90,
        content: 'the scheduler tick is five minutes', sessionId: 's',
      })
      const id = (written as { id: number }).id
      await runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: { async *stream() { yield { type: 'text-delta', text: `<cues><cue id="${String(id)}">tick=5m</cue></cues>` } } },
      })
      expect(cuesFor(h.writer, [id], new Map([[id, 'the scheduler tick is five minutes']]))).toHaveLength(1)

      // An edit clears the cue outright (`memory-write.ts:748`), which is stronger
      // than hash comparison: a mnemonic for a fact that changed is short enough to
      // be believed without checking.
      h.writer.updateMemory({ identity: ID, id, content: 'the scheduler tick is thirty seconds' })
      expect(cuesFor(h.writer, [id], new Map([[id, 'the scheduler tick is thirty seconds']]))).toHaveLength(0)
      // And the producer's hash rule agrees, so a cue written by an in-flight run
      // could not survive the edit either.
      const state = h.writer.muralCueState(ID, [id])
      expect(state.get(id)?.hash).not.toBe(cueContentHash('the scheduler tick is thirty seconds'))
    } finally { h.done() }
  })

  it('renders nothing when every cue is stale', async () => {
    const h = harness()
    try {
      const written = h.writer.writeMemory({
        identity: ID, category: 'ARCHITECTURE', importance: 90, content: 'a fact', sessionId: 's',
      })
      const id = (written as { id: number }).id
      // A cue whose stored hash describes different text — the state an edit landing
      // between runs leaves behind.
      h.writer.setMuralCue({ identity: ID, memoryId: id, cue: 'stale anchor', contentHash: createHash('sha256').update('old text').digest('hex'), now: 2_000 })
      expect(cuesFor(h.writer, [id], new Map([[id, 'a fact']]))).toHaveLength(0)
      const block = renderBaseline({
        now: Date.now(), baseline: [], delta: [], memories: [], budgetTokens: 10_000, region: 'm0',
      })
      expect(block).not.toContain('<mural>')
    } finally { h.done() }
  })
})
