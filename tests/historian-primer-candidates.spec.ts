/**
 * `<primer_candidates>`: the historian's standing-question lane.
 *
 * Upstream asks its historian for these (historian-prompt.generated.ts:697) because
 * it is the only reader that sees a whole episode. The pre-step recorder sees one
 * message and judges its shape, so on its own it fills the pool with literal
 * question marks and misses architecture questions phrased as statements — which is
 * why every one of the 92 live candidates had a unique normalized question and none
 * of them clustered.
 */
import { describe, expect, it } from 'vitest'
import { parseHistorianEnvelope } from '../src/core/compartments.ts'
import { HISTORIAN_INSTRUCTION } from '../src/dsh/historian.ts'

const envelope = (extra: string) => `<output>
<compartments>
<compartment importance="70"><p1>did the work</p1><p2>did it</p2><p3>did</p3><p4>done</p4></compartment>
</compartments>
<facts></facts>
<events></events>
<user_observations></user_observations>
${extra}
</output>`

describe('the historian is asked for primer candidates', () => {
  it('names the block and the attribute the parser reads', () => {
    // The prompt and the parser have to agree on both, or the lane is silently
    // dead: the model emits something the parser cannot see.
    expect(HISTORIAN_INSTRUCTION).toContain('<primer_candidates>')
    expect(HISTORIAN_INSTRUCTION).toContain('at_compartment=')
    expect(HISTORIAN_INSTRUCTION).toContain('</primer>')
  })

  it('states the exclusion that keeps the pool from filling with noise', () => {
    // Without this the model emits "what did the user ask for today" and the pool
    // becomes a log of one-off questions.
    expect(HISTORIAN_INSTRUCTION).toContain('never emit')
    expect(HISTORIAN_INSTRUCTION).toContain('one-off task questions')
    // And the cap: most spans should emit nothing.
    expect(HISTORIAN_INSTRUCTION).toContain('At most ONE question')
  })
})

describe('parseHistorianEnvelope reads primer candidates', () => {
  it('reads the question from the element and the ordinal from the attribute', () => {
    const draft = parseHistorianEnvelope(envelope(
      '<primer_candidates><primer at_compartment="1">How does the lease serialise writes?</primer></primer_candidates>',
    ))
    expect(draft.primerCandidates).toEqual([
      { atCompartment: 1, question: 'How does the lease serialise writes?' },
    ])
  })

  it('accepts a bare element without the wrapper', () => {
    // A model that drops the wrapper still produced the signal the lane exists for;
    // refusing it would lose the only episode-level judgement we get.
    const draft = parseHistorianEnvelope(envelope(
      '<primer at_compartment="2">Why is the prefix cache split in two?</primer>',
    ))
    expect(draft.primerCandidates?.[0]?.question).toBe('Why is the prefix cache split in two?')
  })

  it('leaves the field absent when no candidate was emitted', () => {
    const draft = parseHistorianEnvelope(envelope(''))
    // Absent, not empty: an empty array would be indistinguishable from "the model
    // tried and produced nothing", and the journal reports the difference.
    expect(draft.primerCandidates).toBeUndefined()
  })

  it('drops an entry whose ordinal is not a positive integer', () => {
    const draft = parseHistorianEnvelope(envelope(
      '<primer_candidates>'
        + '<primer at_compartment="0">zero is not an episode</primer>'
        + '<primer at_compartment="x">not a number</primer>'
        + '<primer at_compartment="3">this one is usable</primer>'
        + '</primer_candidates>',
    ))
    // A candidate that cannot be traced back to an episode is not what the field
    // is for, so it is not stored as if it were.
    expect(draft.primerCandidates).toEqual([{ atCompartment: 3, question: 'this one is usable' }])
  })

  it('strips nested markup and collapses whitespace', () => {
    const draft = parseHistorianEnvelope(envelope(
      '<primer_candidates><primer at_compartment="1">How does <b>flush</b>\n  work?</primer></primer_candidates>',
    ))
    expect(draft.primerCandidates?.[0]?.question).toBe('How does flush work?')
  })

  it('keeps the digest intact when the primer block is malformed', () => {
    const draft = parseHistorianEnvelope(envelope(
      '<primer_candidates><primer at_compartment="unterminated">oops',
    ))
    // The digest is the expensive part; a broken optional section must not cost it.
    expect(draft.tiers.p1).toBe('did the work')
    expect(draft.primerCandidates).toBeUndefined()
  })
})
