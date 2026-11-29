/**
 * `compress-cues`: what a cue is allowed to be, and what must reject it.
 *
 * The failure modes here are quiet. An over-budget cue looks like a cue. A cue
 * stored against text that has since been edited looks current. A truncated
 * manifest yields cues that are fragments. All three produce a mural that reads
 * fine and recalls nothing, which is why each gets its own case.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureOwnCorpusStore } from '../src/core/corpus-store.ts'
import { openMemoryWriter } from '../src/core/memory-write.ts'
import {
  CUE_BUDGET_HIGH,
  CUE_BUDGET_LOW,
  cueBudgetFor,
  cueContentHash,
  parseCuesManifest,
  runCompressCuesTick,
} from '../src/core/compress-cues.ts'

const silent = () => ({ info() {}, warn() {}, error() {}, debug() {} })
const ID = 'git:cues'
const ROUTE = { provider: 'p', model: 'm' }

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'mc-cues-'))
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

function seed(writer: ReturnType<typeof openMemoryWriter>, content: string, importance = 50): number {
  const result = writer.writeMemory({ identity: ID, category: 'CONSTRAINTS', content, importance, sessionId: 's' })
  return (result as { id: number }).id
}

function llm(says: string) {
  return {
    stream() {
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: says }
      })()
    },
  }
}

describe('cueBudgetFor', () => {
  it('gives load-bearing rules more room', () => {
    expect(cueBudgetFor(70)).toBe(CUE_BUDGET_HIGH)
    expect(cueBudgetFor(69)).toBe(CUE_BUDGET_LOW)
  })
})

describe('parseCuesManifest', () => {
  it('returns null on a missing root so a truncated reply applies nothing', () => {
    // A reply cut by the token cap ends mid-<cue>. Applying the prefix would give
    // the last memories a cue that is actually a fragment.
    expect(parseCuesManifest('<cues>\n<cue id="1">a → b</cue>')).toBeNull()
    expect(parseCuesManifest('no manifest here')).toBeNull()
  })

  it('unescapes XML entities and ignores duplicate ids', () => {
    const parsed = parseCuesManifest('<cues><cue id="1">a &lt; b &amp; c</cue><cue id="1">dup</cue></cues>')
    expect(parsed).toEqual([{ id: 1, cue: 'a < b & c' }])
  })
})

describe('runCompressCuesTick', () => {
  it('writes a cue with the hash of the content it compressed', async () => {
    const h = harness()
    try {
      const id = seed(h.writer, 'director.py:707 gates the aspect ratio')
      const out = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: ROUTE,
        llm: llm(`<cues><cue id="${String(id)}">director.py:707 aspect ← 16/9</cue></cues>`),
        now: () => 2_000,
      })
      expect(out.written).toBe(1)
      const state = h.writer.muralCueState(ID, [id]).get(id)
      expect(state?.cue).toBe('director.py:707 aspect ← 16/9')
      expect(state?.hash).toBe(cueContentHash('director.py:707 gates the aspect ratio'))
    } finally { h.done() }
  })

  it('rejects an over-budget cue instead of truncating it', async () => {
    const h = harness()
    try {
      const id = seed(h.writer, 'a rule', 50)
      const overlong = 'x'.repeat(CUE_BUDGET_LOW + 1)
      const out = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: ROUTE,
        llm: llm(`<cues><cue id="${String(id)}">${overlong}</cue></cues>`),
        now: () => 2_000,
      })
      // Cutting it to fit would remove exactly the tail that made it recallable.
      expect(out.written).toBe(0)
      expect(out.rejected).toBe(1)
      expect(h.writer.muralCueState(ID, [id]).get(id)?.cue).toBeNull()
    } finally { h.done() }
  })

  it('re-compresses after the content is edited', async () => {
    const h = harness()
    try {
      const id = seed(h.writer, 'first version of the rule')
      await runCompressCuesTick({
        writer: h.writer, identity: ID, route: ROUTE,
        llm: llm(`<cues><cue id="${String(id)}">v1</cue></cues>`),
        now: () => 2_000,
      })
      h.writer.updateMemory({ identity: ID, id, content: 'second version of the rule' })
      const out = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: ROUTE,
        llm: llm(`<cues><cue id="${String(id)}">v2</cue></cues>`),
        now: () => 3_000,
      })
      // The stored hash no longer matches, so the row came due again.
      expect(out.scanned).toBe(1)
      expect(h.writer.muralCueState(ID, [id]).get(id)?.cue).toBe('v2')
    } finally { h.done() }
  })

  it('does not re-compress a cue that is already current', async () => {
    const h = harness()
    try {
      const id = seed(h.writer, 'stable content')
      await runCompressCuesTick({
        writer: h.writer, identity: ID, route: ROUTE,
        llm: llm(`<cues><cue id="${String(id)}">stable → anchor</cue></cues>`),
        now: () => 2_000,
      })
      const second = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: ROUTE,
        llm: llm('<cues></cues>'),
        now: () => 3_000,
      })
      expect(second.scanned).toBe(0)
      expect(second.written).toBe(0)
    } finally { h.done() }
  })

  it('drops a cue for an id that was not in the pool', async () => {
    const h = harness()
    try {
      const id = seed(h.writer, 'only row')
      const out = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: ROUTE,
        llm: llm(`<cues><cue id="${String(id)}">ok</cue><cue id="999999">ghost</cue></cues>`),
        now: () => 2_000,
      })
      // A model must not reach rows it was not shown; the ghost id is ignored
      // rather than written against whatever memory happens to have it.
      expect(out.written).toBe(1)
    } finally { h.done() }
  })

  it('stops retrying a row whose cue keeps failing validation', async () => {
    const h = harness()
    try {
      const id = seed(h.writer, 'a rule that resists compression', 50)
      const overlong = 'y'.repeat(CUE_BUDGET_LOW + 5)
      for (let i = 0; i < 3; i += 1) {
        await runCompressCuesTick({
          writer: h.writer, identity: ID, route: ROUTE,
          llm: llm(`<cues><cue id="${String(id)}">${overlong}</cue></cues>`),
          now: () => 2_000 + i,
        })
      }
      // The same prompt over the same text gives the same unusable answer, so the
      // row is latched out rather than burning a call every run.
      const last = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: ROUTE,
        llm: llm('<cues></cues>'),
        now: () => 9_000,
      })
      expect(last.scanned).toBe(0)
    } finally { h.done() }
  })

  it('cues the rows recall will surface first', async () => {
    // The mural can only show a cue for a row recall actually returns, and recall's pool
    // has no ORDER BY — rowid order, ascending id. `listMemories` orders by category, so
    // the two lanes used to walk disjoint parts of the corpus: measured 2026-11-30 01:08,
    // a project with 35 cues reported `muralCandidates: 0` for its 40 recalled rows.
    const h = harness()
    try {
      // Insert with categories that sort the OTHER way, so a category-ordered batch would
      // pick the newest ids and this test would fail for the right reason.
      // Insert in DESCENDING category order: the alphabetically-first category
      // (ARCHITECTURE) then holds the LOWEST ids. A category-ordered batch would therefore
      // pick the highest ids and this test would fail — which is the whole point.
      for (const category of ['WORKFLOW', 'CONSTRAINTS', 'ARCHITECTURE'] as const) {
        for (let n = 0; n < 3; n += 1) {
          h.writer.writeMemory({
            identity: ID, category, importance: 95,
            content: `fact ${String(n)} in ${category}`, sessionId: 's',
          })
        }
      }
      // Ask the writer for its own ids rather than trusting the insert's return value.
      const ids = h.writer.listMemories(ID, { now: 2_000 }).map(row => row.id).sort((left, right) => left - right)
      const asked: number[][] = []
      const llm = {
        stream(input: { messages: ReadonlyArray<{ content: ReadonlyArray<{ text?: string }> }> }) {
          const text = input.messages.map(message => message.content.map(part => part.text ?? '').join('')).join('\n')
          asked.push([...text.matchAll(/\[([0-9]+)\]/g)].map(match => Number(match[1])))
          return (async function* () {
            yield { type: 'text-delta', text: '<cues></cues>' }
          })()
        },
      }
      await runCompressCuesTick({
        writer: h.writer, identity: ID, route: ROUTE,
        llm: llm as never, now: () => 2_000, batchSize: 3,
      })
      // The three lowest ids, whatever their categories.
      expect(asked[0]).toEqual(ids.slice(0, 3).sort((left, right) => left - right))
    } finally { h.done() }
  })
})
