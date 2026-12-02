/**
 * The mural must see cues for rows from DOMAIN PEERS, not just this project.
 *
 * `muralCueState(identity, ids)` scoped its lookup with `WHERE project_path = ?`, and the
 * injection path asks it about a recall set that mixes the own project with every domain
 * member (`memory-bridge`'s `peersFor`). Every peer row therefore answered `cue: null`.
 *
 * Measured 2026-12-02: corpus coverage 84.5% (2 103 / 2 488) with 2 103/2 103 hashes
 * matching, while `muralCandidates` stayed at 14 of 40 for eight hours — the 14 were this
 * project's rows and the ~26 peer rows in the same recall set were invisible.
 *
 * `memories.id` is unique in the single table and every caller has already chosen its rows,
 * so the identity clause bought nothing and cost the cross-project case.
 *
 * Asserted on the source rather than through a live writer: `openMemoryWriter` refuses a
 * handle whose schema probe fails (`no such column: normalized_hash`), so a hand-built
 * table cannot exercise the real object — and rebuilding the full schema here would test
 * the migrations, not this clause.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'

const source = readFileSync(new URL('../src/core/memory-write.ts', import.meta.url), 'utf8')

describe('muralCueState lookup scope', () => {
  it('looks cues up by id only, never by project_path', () => {
    // The query as shipped. A `project_path` clause here re-breaks every domain peer.
    const query = /SELECT id, mural_cue, mural_cue_hash[\s\S]{0,240}?FROM memories WHERE id IN/.exec(source)
    expect(query).not.toBeNull()
  })

  it('does not reintroduce the identity filter on the cue query', () => {
    // Narrow to the cue query: other methods legitimately scope by project (the
    // `metadata_json` lookups), so a whole-file substring check would be a false alarm.
    const cueQuery = /SELECT id, mural_cue, mural_cue_hash[\s\S]{0,240}?FROM memories[^`'"]*/.exec(source)
    expect(cueQuery).not.toBeNull()
    expect(cueQuery?.[0] ?? '').not.toContain('project_path')
  })
})
