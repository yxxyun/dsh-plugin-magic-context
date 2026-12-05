/**
 * The two prompts that decide what ends up in the memory pool.
 *
 * Measured 2026-12-03 on the production store (2 189 rows, 218 promoted in one
 * day): `Installed HEAD = origin/main = 8c72bba`, `Backup taken 2026-11-23:
 * backups/…`, `Gate result at 8c72bba: 147 test files, 1 684 tests passed` were
 * being promoted as CONFIG_VALUES, and the pool had no task that removes them.
 *
 * Both halves are prompt-level, and both disagreed with upstream:
 *
 *  - the HISTORIAN defined CONFIG_VALUES as "exact keys, ports, paths, VERSIONS",
 *    while upstream's taxonomy (`task-prompts.ts:30-39`) says exactly the
 *    opposite: "stable configuration keys/values and conventions. Not transient
 *    measurements (test counts, sizes, versions)";
 *  - CURATE only merged near-duplicate pairs, so nothing ever rewrote a
 *    narrative entry or dropped a session-local measurement. Upstream curates in
 *    three phases (consolidate / improve wording / archive into a survivor) with
 *    a KEEP block that overrides an archive.
 *
 * These cases pin the wording that carries the rule. They cannot pin the model's
 * compliance — only a real run can — but they do pin that the instruction being
 * sent is the one that says it.
 */
import { describe, expect, it } from 'vitest'
import { historianPromptText } from '../src/dsh/historian.ts'
import { CURATE_INSTRUCTION } from '../src/core/curate-memories.ts'

describe('historian taxonomy', () => {
  const text = historianPromptText()

  it('declares a one-off measurement is not a CONFIG_VALUES fact', () => {
    expect(text).toContain('NOT transient measurements')
    expect(text).toContain('test counts, sizes, versions')
  })

  it('no longer invites versions into CONFIG_VALUES', () => {
    // The old line read "CONFIG_VALUES (exact keys, ports, paths, versions)".
    expect(text).not.toMatch(/CONFIG_VALUES[^\n]*paths,\s*versions/)
  })

  it('states the durability test a fact must pass', () => {
    expect(text).toContain('a month from now')
  })

  it('still names all five categories', () => {
    for (const category of ['PROJECT_RULES', 'ARCHITECTURE', 'CONSTRAINTS', 'CONFIG_VALUES', 'NAMING']) {
      expect(text).toContain(category)
    }
  })
})

describe('curate instruction', () => {
  it('carries the KEEP overrides that outrank an archive', () => {
    expect(CURATE_INSTRUCTION).toContain('KEEP, overriding an archive')
    expect(CURATE_INSTRUCTION).toContain('must/never/always')
    expect(CURATE_INSTRUCTION).toContain('explains WHY')
    expect(CURATE_INSTRUCTION).toContain('EXTERNAL system')
  })

  it('treats a one-off measurement as transient, not as a fact', () => {
    expect(CURATE_INSTRUCTION).toContain('one-off measurement is not a fact')
    expect(CURATE_INSTRUCTION).toContain('test counts')
    expect(CURATE_INSTRUCTION).toContain('commit SHAs')
  })

  it('asks for present tense and drops session-local detail on merge', () => {
    expect(CURATE_INSTRUCTION).toContain('present-tense')
    expect(CURATE_INSTRUCTION).toContain('session-local context and commit hashes')
  })

  it('requires a same-category survivor for an archive', () => {
    expect(CURATE_INSTRUCTION).toContain('the survivor must be the same category')
  })

  it('forbids two prohibitions becoming one rule', () => {
    expect(CURATE_INSTRUCTION).toContain('two prohibitions are two rules')
  })
})
