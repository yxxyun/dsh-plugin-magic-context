/**
 * The mural block: where cues sit in m[0], and why they are not the memory block.
 *
 * The rendering order is the assertion here. A cue placed before the memories it
 * abbreviates is read before the fact it points at, which inverts the point of an
 * anchor.
 */
import { describe, expect, it } from 'vitest'
import { renderBaseline } from '../src/core/compartments.ts'

const NOW = 1_700_000_000_000

function render(input: {
  memoryGroups?: readonly { category: string; lines: readonly string[] }[]
  muralCues?: readonly string[]
  region?: 'm0' | 'm1' | 'both'
}): string {
  return renderBaseline({
    now: NOW,
    baseline: [],
    delta: [],
    memories: [],
    budgetTokens: 8_000,
    ...input.region === undefined ? {} : { region: input.region },
    ...input.memoryGroups === undefined ? {} : { memoryGroups: input.memoryGroups },
    ...input.muralCues === undefined ? {} : { muralCues: input.muralCues },
  })
}

describe('the mural block', () => {
  it('renders after project-memory, not before', () => {
    const text = render({
      memoryGroups: [{ category: 'CONSTRAINTS', lines: ['a plain memory line'] }],
      muralCues: ['director.py:707 aspect ← 16/9'],
    })
    const memoryAt = text.indexOf('<project-memory>')
    const muralAt = text.indexOf('<mural>')
    expect(memoryAt).toBeGreaterThan(-1)
    expect(muralAt).toBeGreaterThan(-1)
    // An anchor read before the fact it abbreviates is backwards.
    expect(muralAt).toBeGreaterThan(memoryAt)
  })

  it('is its own block, not folded into the memory block', () => {
    const text = render({
      memoryGroups: [{ category: 'CONSTRAINTS', lines: ['the full memory'] }],
      muralCues: ['the cue'],
    })
    // A reader needs to know which text is the fact and which is a recall
    // anchor; mixing them makes the two indistinguishable.
    expect(text).toContain('<mural>')
    expect(text).toContain('</mural>')
    const muralBody = text.slice(text.indexOf('<mural>'), text.indexOf('</mural>'))
    expect(muralBody).not.toContain('the full memory')
  })

  it('renders nothing at all when there are no cues', () => {
    const text = render({ memoryGroups: [{ category: 'CONSTRAINTS', lines: ['a memory'] }] })
    expect(text).not.toContain('<mural>')
  })

  it('keeps cues out of m[1] — a cue is frozen baseline, not a delta', () => {
    // The mural belongs to the frozen prefix: putting it in the delta would let
    // the cue churn on every pass and move bytes the cache depends on.
    const text = render({ muralCues: ['should not appear'], region: 'm1' })
    expect(text).not.toContain('<mural>')
  })
})
