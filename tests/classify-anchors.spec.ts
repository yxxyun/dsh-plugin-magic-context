/**
 * Calibration anchors: what "importance 75" means in THIS project.
 *
 * The band guidance is abstract ("70-100 load-bearing rules"), so the model answers
 * "is this load-bearing?" against a generic notion of importance. A deployment
 * project's 75 is not a plugin repository's 75. Upstream adds concrete scored rows
 * for exactly this reason (classify-prompt.ts:31).
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureOwnCorpusStore } from '../src/core/corpus-store.ts'
import { openMemoryWriter } from '../src/core/memory-write.ts'
import { runClassifyTick } from '../src/core/classify-memories.ts'

const ID = 'git:anchors'
const ROUTE = { provider: 'p', model: 'm' }
const silentJournal = () => ({ info() {}, warn() {}, error() {} }) as never

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'mc-anchors-'))
  const dbPath = join(dir, 'memories.db')
  ensureOwnCorpusStore(dbPath)
  const writer = openMemoryWriter({ dbPath, logger: { info() {}, warn() {}, error() {}, debug() {} } as never, now: () => 1_000 })
  return {
    writer,
    done: () => {
      try { writer.close() } catch { /* closed */ }
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

function seed(writer: ReturnType<typeof openMemoryWriter>, content: string, importance: number): number {
  const result = writer.writeMemory({ identity: ID, category: 'CONSTRAINTS', content, importance, sessionId: 's' })
  return (result as { id: number }).id
}

function capturing(says: string) {
  const seen: string[] = []
  return {
    seen,
    llm: {
      stream(options: { messages: ReadonlyArray<{ content: ReadonlyArray<{ text?: string }> }> }) {
        seen.push(options.messages.flatMap(message => message.content.map(block => block.text ?? '')).join('\n'))
        return (async function* () {
          yield { type: 'text-delta', index: 0, text: says }
        })()
      },
    },
  }
}

describe('classify calibration anchors', () => {
  it('shows scored rows as calibration and labels them as such', async () => {
    const h = harness()
    try {
      seed(h.writer, 'a load-bearing rule that scores high', 88)
      seed(h.writer, 'an ordinary fact', 45)
      const cap = capturing('{"scores":[]}')
      await runClassifyTick({
        writer: h.writer, identity: ID, llm: cap.llm as never, route: ROUTE,
        sessionId: 's', journal: silentJournal(), now: () => 2_000, staleAfterMs: 0,
        anchorPool: [
          { id: 9001, content: 'a load-bearing rule that scores high', importance: 88 },
          { id: 9002, content: 'an ordinary fact', importance: 45 },
        ],
      })
      const prompt = cap.seen[0] ?? ''
      expect(prompt).toContain('Calibration')
      expect(prompt).toContain('in THIS project')
      expect(prompt).toContain('[88]')
      expect(prompt).toContain('[45]')
      // The instruction has to say what to DO with them, or they read as more rows
      // to score.
      expect(prompt).toContain('not the general description above')
    } finally { h.done() }
  })

  it('never shows an anchor that is also in the batch being scored', async () => {
    const h = harness()
    try {
      const id = seed(h.writer, 'the row under test', 70)
      const cap = capturing('{"scores":[]}')
      await runClassifyTick({
        writer: h.writer, identity: ID, llm: cap.llm as never, route: ROUTE,
        sessionId: 's', journal: silentJournal(), now: () => 2_000, staleAfterMs: 0,
        // The caller passes the whole scored pool, which necessarily includes the
        // row being re-scored.
        anchorPool: [{ id, content: 'the row under test', importance: 70 }],
      })
      const prompt = cap.seen[0] ?? ''
      // Showing the model its own previous score for a row it is asked to judge
      // anchors the answer to that number and makes re-scoring pointless.
      expect(prompt).not.toContain('[70] the row under test')
    } finally { h.done() }
  })

  it('says nothing about calibration when the project has no scored rows', async () => {
    const h = harness()
    try {
      seed(h.writer, 'first row ever', 50)
      const cap = capturing('{"scores":[]}')
      await runClassifyTick({
        writer: h.writer, identity: ID, llm: cap.llm as never, route: ROUTE,
        sessionId: 's', journal: silentJournal(), now: () => 2_000, staleAfterMs: 0,
      })
      const prompt = cap.seen[0] ?? ''
      // An empty calibration section is worse than none: it invites the model to
      // invent what the distribution looks like.
      expect(prompt).not.toContain('Calibration')
    } finally { h.done() }
  })

  it('ignores anchors with no score yet', async () => {
    const h = harness()
    try {
      seed(h.writer, 'row', 50)
      const cap = capturing('{"scores":[]}')
      await runClassifyTick({
        writer: h.writer, identity: ID, llm: cap.llm as never, route: ROUTE,
        sessionId: 's', journal: silentJournal(), now: () => 2_000, staleAfterMs: 0,
        anchorPool: [{ id: 9001, content: 'unscored row', importance: 0 }],
      })
      // A zero is "not scored", not "the lowest score": it would teach the model
      // that the band exists here.
      expect(cap.seen[0] ?? '').not.toContain('unscored row')
    } finally { h.done() }
  })
})
