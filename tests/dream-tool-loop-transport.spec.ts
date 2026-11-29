/**
 * Which lanes may actually read a file.
 *
 * The registry's `transport` field is what says whether a lane can call tools, and it had
 * no `tool-loop` value at all — so "aligned with upstream's tool-loop" was a claim the
 * type system could not check. Upstream declares it on five tasks; two of them are wired
 * here, and this file pins which, so the difference is a fact rather than an impression.
 *
 * The criterion is not the prompt: `dream-handlers.ts` must hand the lane a `ToolLoopTools`.
 */
import { describe, expect, it } from 'vitest'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { CANONICAL_DREAM_TASKS, DREAM_TASK_CAPABILITIES } from '../src/core/dream-registry.ts'

const root = join(import.meta.dirname, '..')
const handlers = readFileSync(join(root, 'src/dsh/dream-handlers.ts'), 'utf8')
const verifyLane = readFileSync(join(root, 'src/core/verify-memories.ts'), 'utf8')

describe('the tool-loop transport', () => {
  it('exists as a value, so the registry can say it at all', () => {
    const declared = CANONICAL_DREAM_TASKS.filter(
      task => DREAM_TASK_CAPABILITIES[task].transport === 'tool-loop',
    )
    expect(declared).toEqual(['verify', 'verify-broad'])
  })

  it('matches the lanes a tool set is actually handed to', () => {
    // One wiring point: `dream-handlers.ts` spreads the tool set in from `verify.tools`,
    // which both the incremental and the broad lane use. A lane claiming `tool-loop`
    // without this wiring would be describing a prompt, not a capability.
    const spread = handlers.split('\n').filter(line => line.includes('verify.tools === undefined'))
    expect(spread).toHaveLength(1)
    // And the set is actually handed over, not merely checked.
    expect(handlers).toContain('{ tools }')
  })

  it('keeps host evidence as the fallback rather than a replacement', () => {
    // A loop that answers nothing must not leave the lane empty: the pasted-evidence path
    // is still there, and the journal says which one produced the verdict.
    // The message lives in the lane, not the handler table.
    expect(verifyLane).toContain('falling back to pasted evidence')
  })

  it('does not claim tool-loop for the lanes that only get an llm', () => {
    // These three are the known gap recorded in ALIGNMENT.md. Asserting the exact set
    // means converting one of them later fails here first, instead of quietly leaving the
    // document wrong.
    const others = CANONICAL_DREAM_TASKS.filter(task => task !== 'verify' && task !== 'verify-broad')
    const looping = others.filter(task => DREAM_TASK_CAPABILITIES[task].transport === 'tool-loop')
    expect(looping).toEqual([])
  })
})
