/**
 * A dropped node must stay searchable — that is the whole point of searching history.
 *
 * `ctx_search`'s message lane excluded every seq still on the surface, "because it is already
 * in the window". That is right for a node the model can read and wrong for one whose text
 * has been replaced by a `[dropped §N§]` placeholder: the content is gone from the window, so
 * excluding it makes the search index unable to return exactly what the model needs.
 *
 * Upstream fixes the same class with `includeDroppedTailMessages: true` in
 * `tools/ctx-search/tools.ts` (v0.49.93+). This adapter can decide per node: `SurfaceNode`
 * already carries `isPlaceholder`, set when the node's text IS the reclaim placeholder.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const bridge = readFileSync(new URL('../src/dsh/tool-bridge.ts', import.meta.url), 'utf8')

describe('ctx_search live-surface exclusion', () => {
  it('skips placeholder nodes when building the excluded set', () => {
    // The loop that builds `live` must consult `isPlaceholder`. Without this line a
    // reclaimed node's hits are suppressed despite its text being unreadable.
    const loop = /for \(const node of enumerateSurfaceNodes\(session\)\) \{[\s\S]{0,160}?live\.add/.exec(bridge)
    expect(loop).not.toBeNull()
    expect(loop?.[0] ?? '').toContain('isPlaceholder')
  })
})
