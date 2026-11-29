/**
 * An answer of zero characters is not a parse failure.
 *
 * Measured 2026-11-29 19:06 on the live corpus: `compress-cues` reported
 * `parse-failed` with `answerChars: 0`, `hasOpenTag: false`, `hasFence: false` — the
 * model produced no text at all. The lane had a 4,000-token output budget, and the
 * only accumulated event was `text-delta`; `reasoning-delta` spent the budget without
 * ever contributing a character.
 *
 * Every earlier run of this lane looked the same in the journal (30 cues rejected,
 * then no manifest, then nothing), so the three causes — over budget, malformed
 * manifest, empty answer — were indistinguishable. This file pins the distinctions.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { ensureOwnCorpusStore } from '../src/core/corpus-store.ts'
import { openMemoryWriter } from '../src/core/memory-write.ts'
import { runCompressCuesTick } from '../src/core/compress-cues.ts'

const ID = 'git:empty-answer'

function harness() {
  const dir = mkdtempSync(join(tmpdir(), 'mc-empty-'))
  const dbPath = join(dir, 'memories.db')
  ensureOwnCorpusStore(dbPath)
  const writer = openMemoryWriter({ dbPath, logger: { info() {}, warn() {}, error() {}, debug() {} } as never, now: () => 1_000 })
  writer.writeMemory({ identity: ID, category: 'ARCHITECTURE', importance: 90, content: 'the scheduler tick is five minutes', sessionId: 's' })
  return { writer, done: () => { try { writer.close() } catch { /* closed */ } rmSync(dir, { recursive: true, force: true }) } }
}

/** A stream double that records what it was asked for. */
function streamOf(events: ReadonlyArray<{ type: string; text?: string }>, seen?: { maxTokens?: number }) {
  return {
    async *stream(options: { maxTokens?: number }) {
      if (seen !== undefined) seen.maxTokens = options.maxTokens
      for (const event of events) yield event
    },
  }
}

describe('an empty answer', () => {
  it('is reported as empty-answer, not as a parse failure', async () => {
    const h = harness()
    try {
      const outcome = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        // Reasoning only: exactly the shape that burned the whole budget.
        llm: streamOf([
          { type: 'block-start' },
          { type: 'reasoning-delta', text: 'thinking about cue grammar '.repeat(200) },
          { type: 'block-end' },
        ]) as never,
      })
      // A malformed manifest and an absent one call for different fixes; the lane used
      // to report both as `parse-failed`.
      expect(outcome.reason).toBe('empty-answer')
      expect(outcome.written).toBe(0)
    } finally { h.done() }
  })

  it('still reports a malformed manifest as parse-failed', async () => {
    const h = harness()
    try {
      const outcome = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: streamOf([{ type: 'text-delta', text: 'I will now compress the memories into cues.' }]) as never,
      })
      expect(outcome.reason).toBe('parse-failed')
    } finally { h.done() }
  })

  it('asks for a budget large enough to survive reasoning', async () => {
    const h = harness()
    try {
      const seen: { maxTokens?: number } = {}
      await runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: streamOf([{ type: 'text-delta', text: '<cues></cues>' }], seen) as never,
      })
      // 4,000 was the number that produced the empty answer. The assertion is a floor,
      // not an exact value: raising it further is fine, returning to 4,000 is not.
      expect(seen.maxTokens).toBeGreaterThanOrEqual(16_000)
    } finally { h.done() }
  })

  it('does not treat reasoning text as an answer', async () => {
    const h = harness()
    try {
      const outcome = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: streamOf([
          // A manifest hidden inside reasoning must NOT be picked up: reasoning is not
          // the answer, and accepting it would ship text the model did not commit to.
          { type: 'reasoning-delta', text: '<cues><cue id="1">a→b</cue></cues>' },
        ]) as never,
      })
      expect(outcome.written).toBe(0)
      expect(outcome.reason).toBe('empty-answer')
    } finally { h.done() }
  })

  it('names a stream that ended on the length limit as length-capped', async () => {
    const h = harness()
    try {
      const outcome = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        // Measured 2026-11-29 19:41: 31 443 reasoning characters, zero answer text,
        // stream ended by the output limit. Upstream calls this `length-capped` and
        // points at the token setting; inferring it from a character count is worse.
        llm: {
          async *stream() {
            yield { type: 'reasoning-delta', text: 'r'.repeat(31_443) }
            yield { type: 'finish', reason: { kind: 'length' } }
          },
        } as never,
      })
      expect(outcome.reason).toBe('length-capped')
    } finally { h.done() }
  })

  it('recognises the routed provider’s spelling of the same condition', async () => {
    const h = harness()
    try {
      const outcome = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        // Measured 2026-11-29 20:35 on `workbuddy/deepseek-v4.1-flash`: the stream ends
        // with `max-tokens`, not `length`. Checking only `length` reported a genuine
        // budget exhaustion as `empty-answer`, which points at the prompt instead.
        llm: {
          async *stream() {
            yield { type: 'reasoning-delta', text: 'r'.repeat(81_311) }
            yield { type: 'finish', reason: { kind: 'max-tokens' } }
          },
        } as never,
      })
      expect(outcome.reason).toBe('length-capped')
    } finally { h.done() }
  })

  it('does not call a plain stop a length cap', async () => {
    const h = harness()
    try {
      const outcome = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: {
          async *stream() {
            yield { type: 'reasoning-delta', text: 'short thought' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        } as never,
      })
      // A model that stopped on its own is a prompt problem, not a budget problem.
      expect(outcome.reason).toBe('empty-answer')
    } finally { h.done() }
  })

  it('keeps a text answer out of the length-capped bucket', async () => {
    const h = harness()
    try {
      const outcome = await runCompressCuesTick({
        writer: h.writer, identity: ID, route: { provider: 'p', model: 'm' }, now: () => 2_000,
        llm: {
          async *stream() {
            // Truncated mid-manifest: there IS text, so the remedy is the prompt or a
            // larger budget, and `parse-failed` is the honest label.
            yield { type: 'text-delta', text: '<cues><cue id="1">a→' }
            yield { type: 'finish', reason: { kind: 'length' } }
          },
        } as never,
      })
      expect(outcome.reason).toBe('parse-failed')
    } finally { h.done() }
  })
})
