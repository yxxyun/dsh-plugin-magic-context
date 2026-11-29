/**
 * Ids the model was given and said nothing about must be counted.
 *
 * Upstream requires one verdict per input id (verify-prompt.ts:50). That cannot be
 * enforced — a model drops ids — but every other number in the outcome counts what
 * the model DID say, so a run that answered for a third of its batch looks exactly
 * like a quiet one. This file pins the difference.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureOwnCorpusStore } from '../src/core/corpus-store.ts'
import { openMemoryWriter } from '../src/core/memory-write.ts'
import { runVerifyTick } from '../src/core/verify-memories.ts'

const ID = 'git:unanswered'
const ROUTE = { provider: 'p', model: 'm' }

function harness(contents: readonly string[]) {
  const dir = mkdtempSync(join(tmpdir(), 'mc-unanswered-'))
  const root = join(dir, 'p')
  mkdirSync(join(root, 'src'), { recursive: true })
  writeFileSync(join(root, 'src/a.ts'), 'export const x = 1\n')
  const dbPath = join(dir, 'memories.db')
  ensureOwnCorpusStore(dbPath)
  const writer = openMemoryWriter({ dbPath, logger: { info() {}, warn() {}, error() {}, debug() {} } as never, now: () => 1_000 })
  const ids = contents.map(content => {
    const seeded = writer.writeMemory({ identity: ID, category: 'ARCHITECTURE', content, sessionId: 's' })
    const id = (seeded as { id: number }).id
    writer.recordMemoryMapping({ identity: ID, memoryId: id, files: ['src/a.ts'], now: 1_000 })
    return id
  })
  return {
    root,
    ids,
    writer,
    done: () => {
      try { writer.close() } catch { /* closed */ }
      rmSync(dir, { recursive: true, force: true })
    },
  }
}

const answers = (text: string) => ({
  stream() {
    return (async function* () {
      yield { type: 'text-delta', index: 0, text }
      yield { type: 'finish', reason: { kind: 'stop' } }
    })()
  },
})

const journalOf = (log: { text: string[]; data: unknown[] }) => ({
  info(_kind: string, message: string, data?: unknown) { log.text.push(message); log.data.push(data) },
  warn() {}, error() {},
}) as never

describe('unanswered ids', () => {
  it('counts rows the model skipped without marking them verified', async () => {
    const h = harness(['a.ts holds x', 'a.ts also holds y', 'a.ts holds z'])
    const log = { text: [] as string[], data: [] as unknown[] }
    try {
      const [a, b] = h.ids
      const outcome = await runVerifyTick({
        writer: h.writer, identity: ID, projectRoot: h.root,
        // Two of three answered.
        llm: answers(`{"verdicts":[{"id":${String(a)},"verdict":"verified"},{"id":${String(b)},"verdict":"skip"}]}`) as never,
        route: ROUTE, sessionId: 's', journal: journalOf(log), now: () => 2_000,
      })
      expect(outcome.scanned).toBe(3)
      expect(outcome.unanswered).toBe(1)
      // The journal says so out loud — a quiet-looking run and a half-answered one
      // are indistinguishable in the other counts.
      expect(log.text.join('\n')).toContain('UNANSWERED')
    } finally { h.done() }
  })

  it('leaves an unanswered row in the pool for the next pass', async () => {
    const h = harness(['a.ts holds x', 'a.ts also holds y'])
    try {
      const [a] = h.ids
      await runVerifyTick({
        writer: h.writer, identity: ID, projectRoot: h.root,
        llm: answers(`{"verdicts":[{"id":${String(a)},"verdict":"verified"}]}`) as never,
        route: ROUTE, sessionId: 's', journal: journalOf({ text: [], data: [] }), now: () => 2_000,
      })
      // The cost of a miss is one repeated read, never a lost memory: the lane
      // simply does not claim what it did not decide.
      const second = await runVerifyTick({
        writer: h.writer, identity: ID, projectRoot: h.root,
        llm: answers('{"verdicts":[]}') as never,
        route: ROUTE, sessionId: 's', journal: journalOf({ text: [], data: [] }), now: () => 3_000,
      })
      expect(second.scanned).toBeGreaterThan(0)
    } finally { h.done() }
  })

  it('reports zero and stays quiet when every id was answered', async () => {
    const h = harness(['a.ts holds x'])
    const log = { text: [] as string[], data: [] as unknown[] }
    try {
      const [a] = h.ids
      const outcome = await runVerifyTick({
        writer: h.writer, identity: ID, projectRoot: h.root,
        llm: answers(`{"verdicts":[{"id":${String(a)},"verdict":"verified"}]}`) as never,
        route: ROUTE, sessionId: 's', journal: journalOf(log), now: () => 2_000,
      })
      expect(outcome.unanswered).toBe(0)
      // No noise on the normal path: a line that always appears stops being read.
      expect(log.text.join('\n')).not.toContain('UNANSWERED')
    } finally { h.done() }
  })

  it('does not count a verdict for an id it never sent', async () => {
    const h = harness(['a.ts holds x'])
    const log = { text: [] as string[], data: [] as unknown[] }
    try {
      const [a] = h.ids
      const outcome = await runVerifyTick({
        writer: h.writer, identity: ID, projectRoot: h.root,
        // 999999 was never shown to the model, so it neither answers for the row
        // nor counts as an answer for anything.
        llm: answers(`{"verdicts":[{"id":${String(a)},"verdict":"verified"},{"id":999999,"verdict":"verified"}]}`) as never,
        route: ROUTE, sessionId: 's', journal: journalOf(log), now: () => 2_000,
      })
      expect(outcome.unanswered).toBe(0)
    } finally { h.done() }
  })
})
