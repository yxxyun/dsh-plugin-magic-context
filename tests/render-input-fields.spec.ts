/**
 * Source-level guard: the render input must carry every renderer input.
 *
 * The defect this prevents is structural, not logical. `management-pass` rebuilds the
 * renderer's input FIELD BY FIELD, so a field it forgets to list is dropped — even
 * when it was computed, typed and passed in. Measured 2026-11-29: `muralCues` was
 * added to `memories`, threaded through from `pre-step`, rendered correctly when
 * called by hand, and never reached m[0], because it was missing from that literal.
 * Nothing failed; the block simply did not appear.
 *
 * A test of the pieces cannot catch that class of bug, because every piece passes.
 * These read the two sources and compare the field sets.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'

const root = join(import.meta.dirname, '..')
const compartments = readFileSync(join(root, 'src/core/compartments.ts'), 'utf8')
const managementPass = readFileSync(join(root, 'src/dsh/management-pass.ts'), 'utf8')

/** Field names the renderer's input type declares, at the TOP level only. */
function rendererFields(): Set<string> {
  const start = compartments.indexOf('export function renderBaseline(input: {')
  expect(start).toBeGreaterThan(0)
  const end = compartments.indexOf('\n}):', start)
  expect(end).toBeGreaterThan(start)
  const body = compartments.slice(start, end)
  const out = new Set<string>()
  // Top level = two-space indent. The nested shapes (`memoryGroups`, `forcedMemoryLines`)
  // declare their own fields on continuation lines at four spaces, and counting those
  // would make this guard fail for a reason unrelated to what it checks. Indent is more
  // reliable than brace counting here because a declaration line can carry its own
  // balanced braces (`readonly memoryGroups?: readonly { … }[]`).
  for (const line of body.split('\n')) {
    const match = /^ {2}readonly (\w+)\??:/.exec(line)
    if (match?.[1] !== undefined) out.add(match[1])
  }
  return out
}

/** Field names the pass's render literal supplies. */
function passedFields(): Set<string> {
  const start = managementPass.indexOf('const renderInput = {')
  expect(start).toBeGreaterThan(0)
  const end = managementPass.indexOf('} as const', start)
  expect(end).toBeGreaterThan(start)
  const body = managementPass.slice(start, end)
  const out = new Set<string>()
  // Three spellings reach the literal:
  //   shorthand            `now,`
  //   explicit value       `memories: memories?.lines ?? [],`
  //   conditional spread   `...(forcedMemoryLines.length > 0 ? { forcedMemoryLines } : {})`
  // The third is why this grep looks for `{ name` as well as `name:` — a spread whose
  // payload uses shorthand would otherwise read as "not passed" and the guard would
  // report a field the pass does supply.
  for (const match of body.matchAll(/(?:^|[\s{,])([a-zA-Z][a-zA-Z0-9]*)\s*[:,]/gm)) out.add(match[1] as string)
  for (const match of body.matchAll(/\{\s+([a-zA-Z][a-zA-Z0-9]*)\s*[,}]/g)) out.add(match[1] as string)
  return out
}

/**
 * Fields the pass is EXPECTED not to list, each with its reason.
 *
 * `region` is overridden at the two call sites (`region: 'm0'` / `region: 'm1'`), and
 * `forcedMemoryLines` is a conditionally-built local. Anything else appearing here
 * means a renderer input was silently dropped.
 */
const EXEMPT = new Set(['region'])

describe('the render input covers the renderer', () => {
  it('passes every field the renderer declares', () => {
    const missing = [...rendererFields()].filter(field => !passedFields().has(field) && !EXEMPT.has(field))
    // Empty means the literal is complete. A non-empty list is the exact shape of
    // the 2026-11-29 defect, whatever the field name happens to be.
    expect(missing).toEqual([])
  })

  it('carries muralCues specifically', () => {
    // Named separately from the sweep: this is the field that was actually lost, and
    // a named assertion explains the failure better than "missing: [muralCues]".
    expect(rendererFields().has('muralCues')).toBe(true)
    expect(passedFields().has('muralCues')).toBe(true)
  })

  it('still treats the mural as m[0]-only', () => {
    // The renderer's own rule (`wantsM0`); asserted here because the pass now feeds it
    // and a future change to either side must not move a mnemonic into the delta.
    expect(compartments).toContain("const wantsM0 = region !== 'm1'")
    expect(compartments).toContain('if (wantsM0 && muralCues.length > 0)')
  })

  it('keeps the mural after the memory block', () => {
    // Upstream's order (renderM0, inject-compartments.ts:2408-2442): anchors follow the
    // list they index. Asserted on the source because the sections array is built
    // imperatively.
    const muralAt = compartments.indexOf("sections.push(['<mural>'")
    const memoriesAt = compartments.indexOf('<project-memories>')
    expect(muralAt).toBeGreaterThan(0)
    expect(memoriesAt).toBeGreaterThan(0)
    expect(muralAt).toBeGreaterThan(memoriesAt)
  })
})
