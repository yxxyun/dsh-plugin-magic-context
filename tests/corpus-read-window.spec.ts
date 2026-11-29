/**
 * No lane may cap its read of the corpus with a constant.
 *
 * The same defect appeared THREE times, and each instance was invisible in the same way:
 * the lane reported success about the rows it read, and said nothing about the rows it did
 * not.
 *
 *   - `map-memories` read 400 of 913 rows (43.8% coverage) and reported
 *     "every row is already mapped", because the window held exactly zero unmapped ones;
 *   - `compress-cues` read the same 400, so 513 rows could never get an anchor;
 *   - `verify` read 200, so 713 rows never reached the change gate at all — and the
 *     gate is the whole point of the incremental lane.
 *
 * The reader is order-stable (`category ASC, updated_at DESC, id ASC`) and none of those
 * columns change when a row is mapped, cued or verified, so a fixed window can never
 * advance past its own edge. Repeating the task does not help; only removing the cap does.
 *
 * This file reads the sources because the failure mode is structural: every piece works,
 * and the corpus is simply half-visible.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const coreDir = join(root, 'src/core')

/** Every call that reads the memory corpus through the writer. */
function listMemoriesCalls(): Array<{ file: string; line: number; text: string }> {
  const out: Array<{ file: string; line: number; text: string }> = []
  for (const entry of readdirSync(coreDir)) {
    if (!entry.endsWith('.ts') || entry.includes('.spec.')) continue
    const text = readFileSync(join(coreDir, entry), 'utf8')
    text.split('\n').forEach((line, index) => {
      if (line.includes('listMemories(') && !line.includes('listMemories: (')) {
        out.push({ file: entry, line: index + 1, text: line.trim() })
      }
    })
  }
  return out
}

describe('reading the corpus', () => {
  it('never passes a numeric literal as the limit', () => {
    // `limit: 400` in two lanes and `SCAN = 200` in a third was the whole defect. A
    // caller that genuinely needs a bound passes a named option and reports when it binds
    // (`poolLimit` / `scanLimit`), so the truncation is visible instead of silent.
    const offenders = listMemoriesCalls()
      .filter(call => /limit:\s*\d/.test(call.text))
      .map(call => `${call.file}:${String(call.line)} ${call.text}`)
    expect(offenders).toEqual([])
  })

  it('still finds the calls, so an empty result means "clean" and not "grep broke"', () => {
    // Without this, renaming the reader would make the assertion above vacuous — the
    // failure mode of every source-level guard.
    const calls = listMemoriesCalls()
    expect(calls.length).toBeGreaterThanOrEqual(3)
  })

  it('leaves the lanes that must see everything uncapped', () => {
    // These three decide *coverage* — whether a row is ever considered at all — so a
    // ceiling is not a performance choice, it is a correctness one.
    for (const lane of ['map-memories.ts', 'compress-cues.ts', 'verify-memories.ts']) {
      const text = readFileSync(join(coreDir, lane), 'utf8')
      const calls = text.split('\n').filter(line => line.includes('listMemories('))
      for (const call of calls) {
        // Either no `limit` at all, or a caller-supplied option.
        const capped = /limit:\s*[^}]*\d/.test(call) && !/limit:\s*(deps\.|scanLimit|poolLimit)/.test(call)
        expect(capped, `${lane}: ${call.trim()}`).toBe(false)
      }
    }
  })

  it('reports truncation when a caller does supply a ceiling', () => {
    // A bound that is invisible reads as completeness. Both options that accept one must
    // have a flag beside them.
    expect(readFileSync(join(coreDir, 'map-memories.ts'), 'utf8')).toContain('truncated')
    expect(readFileSync(join(coreDir, 'verify-memories.ts'), 'utf8')).toContain('scanLimit')
  })

  it('records the queue depth the way upstream does', () => {
    // Upstream's `remaining`/`complete` is what makes "mapped 0" distinguishable from
    // "done". Without it the summary answers a question nobody asked.
    const text = readFileSync(join(coreDir, 'map-memories.ts'), 'utf8')
    expect(text).toContain('remaining')
    expect(text).toContain('still unmapped')
  })
})
