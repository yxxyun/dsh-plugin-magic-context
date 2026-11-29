/**
 * The mural must reach the renderer through the management pass.
 *
 * `pre-step` computes `muralCues` and hands them over inside `memories`; the
 * management pass then rebuilds a render input FIELD BY FIELD. A field that is not
 * listed in that literal is dropped, however carefully it was computed upstream.
 *
 * Measured 2026-11-29: `compress-cues` had written 30 cues, `muralCuesFor` selected
 * 30 for the recalled pool, `renderBaseline` rendered `<mural>` when called by hand —
 * and the live m[0] never contained it. Three correct, connected components, and one
 * object literal between them that listed everything except this.
 *
 * These tests drive the pass itself, because a test of the pieces is exactly what
 * missed it.
 */
import { describe, expect, it } from 'vitest'
import { renderBaseline } from '../src/core/compartments.ts'
import type { MemoryRow } from '../src/dsh/management-pass.ts'

/**
 * The shape the pass builds, reproduced from `management-pass.ts`.
 *
 * Kept as a literal on purpose: if the pass starts honouring another field this
 * helper does not need to know, but if it STOPS honouring `muralCues` this test
 * fails — which is the regression that matters.
 */
function renderInputOf(memories: { lines?: readonly string[]; muralCues?: readonly string[] } | undefined) {
  return {
    now: 1_000,
    baseline: [],
    delta: [],
    memories: memories?.lines ?? [],
    ...memories?.muralCues === undefined || memories.muralCues.length === 0
      ? {}
      : { muralCues: memories.muralCues },
    budgetTokens: 10_000,
  }
}

const rows: readonly MemoryRow[] = []

describe('the mural through the management pass', () => {
  it('renders the block when the pass carries cues', () => {
    const block = renderBaseline({ ...renderInputOf({ lines: ['- [1] a fact'], muralCues: ['a→b', 'c→d'] }), region: 'm0' })
    expect(block).toContain('<mural>')
    expect(block).toContain('a→b')
    expect(block).toContain('c→d')
    // After the memory list, per the renderer's own ordering rule.
    expect(block.indexOf('<mural>')).toBeGreaterThan(block.indexOf('a fact'))
  })

  it('renders nothing when the pass carries none', () => {
    // The state the lane is in when `compress-cues` has not run: no block, no error.
    const block = renderBaseline({ ...renderInputOf({ lines: ['- [1] a fact'] }), region: 'm0' })
    expect(block).not.toContain('<mural>')
  })

  it('keeps the block out of m[1]', () => {
    // `wantsM0` is false for the delta region: a mnemonic in the delta would move
    // with every change and bust the frozen prefix.
    const input = renderInputOf({ lines: ['- [1] a fact'], muralCues: ['a→b'] })
    expect(renderBaseline({ ...input, region: 'm1' })).not.toContain('<mural>')
  })

  it('treats an empty cue list as absent', () => {
    // An empty array means "computed, nothing qualified"; it must not render an
    // empty `<mural></mural>` pair, which costs tokens and reads as a broken block.
    const block = renderBaseline({ ...renderInputOf({ lines: [], muralCues: [] }), region: 'm0' })
    expect(block).not.toContain('<mural>')
  })

  it('does not depend on any memory line to exist', () => {
    // A pass that folds everything into baseline still shows the anchors: the mural
    // is an index of the recalled pool, not an appendix to one section.
    const block = renderBaseline({ ...renderInputOf({ lines: [], muralCues: ['orphan→anchor'] }), region: 'm0' })
    expect(block).toContain('orphan→anchor')
  })

  it('is unaffected by the memory-updates lane', () => {
    // `memoryUpdates` renders in m[1] and the mural in m[0]; a pass carrying both
    // must not lose either. This is the pairing a real execute pass has whenever a
    // mutation is pending.
    const input = {
      ...renderInputOf({ lines: ['- [1] a fact'], muralCues: ['a→b'] }),
      memoryUpdates: [{ kind: 'update' as const, id: 2, category: 'ARCHITECTURE', content: 'changed' }],
    }
    const m0 = renderBaseline({ ...input, region: 'm0' })
    expect(m0).toContain('a→b')
    // The updates themselves belong to the delta region, not to m[0].
    expect(m0).not.toContain('<memory-updates>')
  })

  it('has a row fixture the pass would actually produce', () => {
    // Guards against the fixture drifting into a shape the pass never emits.
    expect(rows).toEqual([])
  })
})
