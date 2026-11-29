/**
 * The cue prompt's load-bearing lines.
 *
 * Prompt text had no test protection in this repo — deleting guidance left the
 * suite green (#2297) — and the budget sentence is exactly the kind of line that
 * disappears in a refactor while the code keeps compiling.
 *
 * Measured 2026-11-29: our prompt said only that the budget was "shown beside each
 * memory", while upstream states the numbers in the rule itself
 * (`compress-cues-prompt.ts:47`). The model overran all thirty cues in one run and
 * then produced no manifest at all in the next.
 */
import { describe, expect, it } from 'vitest'
import {
  CUE_BUDGET_HIGH,
  CUE_BUDGET_LOW,
  COMPRESS_CUES_PROMPT_HEAD,
  cueBudgetFor,
} from '../src/core/compress-cues.ts'

describe('the budget rule', () => {
  it('gives load-bearing rules more room', () => {
    // Two tiers, one threshold: 70 is where a memory is treated as load-bearing.
    expect(cueBudgetFor(70)).toBe(CUE_BUDGET_HIGH)
    expect(cueBudgetFor(69)).toBe(CUE_BUDGET_LOW)
    expect(cueBudgetFor(100)).toBe(CUE_BUDGET_HIGH)
    expect(CUE_BUDGET_HIGH).toBeGreaterThan(CUE_BUDGET_LOW)
  })

  it('states both numbers in the prompt, not only on each pool line', () => {
    // A rule the model has to infer from a per-line annotation is a rule it can
    // miss; upstream spells the numbers out and so must this.
    expect(COMPRESS_CUES_PROMPT_HEAD).toContain(String(CUE_BUDGET_HIGH))
    expect(COMPRESS_CUES_PROMPT_HEAD).toContain(String(CUE_BUDGET_LOW))
    expect(COMPRESS_CUES_PROMPT_HEAD).toContain('importance >= 70')
  })
})

describe('the output contract', () => {
  it('forbids a Markdown fence, which the parser cannot read through', () => {
    // A fenced manifest is the single most likely way to get "no complete <cues>
    // manifest" from a model that answered correctly.
    expect(COMPRESS_CUES_PROMPT_HEAD).toContain('Do not wrap it in a Markdown fence')
  })

  it('requires the root to be closed', () => {
    expect(COMPRESS_CUES_PROMPT_HEAD).toContain('Close the root')
  })

  it('requires exactly one cue per memory', () => {
    expect(COMPRESS_CUES_PROMPT_HEAD).toContain('exactly one <cue> per memory')
  })
})

describe('what a cue must preserve', () => {
  it('demands verbatim identifiers', () => {
    // The anchor IS the identifier: a paraphrased path recalls nothing.
    expect(COMPRESS_CUES_PROMPT_HEAD).toContain('VERBATIM')
    expect(COMPRESS_CUES_PROMPT_HEAD).toContain('never abbreviate')
  })

  it('bans the source id, which would leak the row into the prompt', () => {
    expect(COMPRESS_CUES_PROMPT_HEAD).toContain('Never put a source memory id')
  })

  it('requires XML escaping, or the manifest breaks on the first ampersand', () => {
    expect(COMPRESS_CUES_PROMPT_HEAD).toContain('XML-escape')
  })

  it('keeps the prohibition grammar that carries the polarity', () => {
    // ⊘thing (mechanism) is how a negative fact survives compression without
    // turning into an ambiguous fragment.
    expect(COMPRESS_CUES_PROMPT_HEAD).toContain('⊘')
    expect(COMPRESS_CUES_PROMPT_HEAD).toContain('parenthesised mechanism')
  })

  it('forbids inventing facts', () => {
    expect(COMPRESS_CUES_PROMPT_HEAD).toContain('Do not invent facts')
  })
})
