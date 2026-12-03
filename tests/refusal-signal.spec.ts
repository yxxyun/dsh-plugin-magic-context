/**
 * The classifier that lets a lane react to its own failures.
 *
 * Grounded in the measurements from this adapter's own journal rather than invented:
 *
 *   batch 40 → reasoningChars 55 821, answerChars 0, finish "aborted"   (timeout)
 *   batch 30 → reasoningChars 81 311, answerChars 0, finish "max-tokens" (reasoning-exhausted)
 *   batch 20 → completes; a single run still often ends "empty-answer"   (empty)
 *
 * Those three are exactly the cases that were being handled by a human editing a constant.
 */
import { describe, expect, it } from 'vitest'
import { batchSizeForStreak, classifyModelFailure } from '../src/core/refusal-signal.ts'

describe('classifyModelFailure', () => {
  it('reports nothing when the call produced an answer', () => {
    // A truncated success is still a success: the caller counts characters.
    expect(classifyModelFailure({ finishKind: 'max-tokens', answerChars: 120 })).toBeUndefined()
  })

  it('recognises a provider size refusal from the failure message', () => {
    expect(classifyModelFailure({
      finishKind: 'error',
      failure: { message: "This model's maximum context length is 128000 tokens" },
      answerChars: 0,
    })).toBe('size-refusal')
    expect(classifyModelFailure({
      finishKind: 'error',
      failure: { message: '413 Payload Too Large' },
      answerChars: 0,
    })).toBe('size-refusal')
  })

  it('maps an aborted stream to timeout', () => {
    expect(classifyModelFailure({ finishKind: 'aborted', answerChars: 0 })).toBe('timeout')
  })

  it('separates reasoning exhaustion from a plain too-long answer', () => {
    // The measured 30-batch case: 81 311 reasoning chars, no answer.
    expect(classifyModelFailure({ finishKind: 'max-tokens', answerChars: 0, reasoningChars: 81_311 }))
      .toBe('reasoning-exhausted')
    expect(classifyModelFailure({ finishKind: 'max-tokens', answerChars: 0, reasoningChars: 0 }))
      .toBe('size-refusal')
  })

  it('treats a clean finish with no text as empty', () => {
    expect(classifyModelFailure({ finishKind: 'stop', answerChars: 0 })).toBe('empty')
  })
})

describe('batchSizeForStreak', () => {
  it('leaves a healthy lane alone', () => {
    expect(batchSizeForStreak(20, undefined)).toBe(20)
  })

  it('tolerates a single hiccup', () => {
    // Halving on every one-off would crawl; the measurement shows single empties are common.
    expect(batchSizeForStreak(20, { klass: 'empty', count: 1 })).toBe(20)
  })

  it('halves once the same class repeats', () => {
    expect(batchSizeForStreak(20, { klass: 'empty', count: 2 })).toBe(10)
    expect(batchSizeForStreak(20, { klass: 'timeout', count: 3 })).toBe(5)
  })

  it('halves immediately on a size refusal', () => {
    // The provider already said the request does not fit; waiting for a second refusal
    // just burns another call.
    expect(batchSizeForStreak(20, { klass: 'size-refusal', count: 1 })).toBe(10)
  })

  it('never drops below the floor', () => {
    expect(batchSizeForStreak(20, { klass: 'empty', count: 9 })).toBe(5)
    expect(batchSizeForStreak(6, { klass: 'empty', count: 9 })).toBe(5)
  })
})
