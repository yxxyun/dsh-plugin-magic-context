/**
 * The rule that protects correct memories from a confident model.
 *
 * Upstream states it at verify-prompt.ts:36 and this adapter was missing it: a
 * behavioral directive is not a code fact, so a repository file can neither
 * confirm nor refute it. Without the rule, "the cited line does not say that" reads
 * as grounds for a verdict, and a rule that is still in force gets archived.
 *
 * The text lives in two prompts (paste mode and tool mode) and both must carry it:
 * one lane silently missing the protection is worse than neither having it, because
 * the surviving lane makes the gap invisible.
 */
import { describe, expect, it } from 'vitest'
import { VERIFY_INSTRUCTION, VERIFY_TOOL_INSTRUCTION } from '../src/core/verify-memories.ts'

const prompts = [
  ['paste mode', VERIFY_INSTRUCTION],
  ['tool mode', VERIFY_TOOL_INSTRUCTION],
] as const

describe.each(prompts)('%s protects behavioral directives', (_, prompt) => {
  it('forbids stale and wrong for a directive', () => {
    expect(prompt).toContain('BEHAVIORAL DIRECTIVE')
    // Both verdicts, because "stale" (rewrite the rule) is as damaging as
    // "wrong" (delete it): a rewritten directive is a rule nobody agreed to.
    expect(prompt).toContain('never "stale" and never "wrong"')
  })

  it('says a path inside a directive does not make it a code fact', () => {
    // The exact temptation: the memory names a file, so the model looks there,
    // finds nothing about the rule, and concludes the rule is wrong. The path was
    // only where the rule was learned.
    expect(prompt).toContain('does NOT make the directive a code fact')
  })

  it('requires positive contradiction before changing or archiving anything', () => {
    expect(prompt).toContain('CODE FACT')
    expect(prompt).toContain('positively contradict')
  })
})

describe('tool mode demands a read before a verdict', () => {
  it('warns that parameter names differ between hosts', () => {
    // Measured 2026-11-29 on a `dsh-ops` host: the built-in reader takes
    // `file_path`, the republished `ops_inspect_local_file` takes `path`. A model
    // that assumes one spelling gets an argument error, which reads in the journal
    // exactly like a model that refused to read.
    expect(VERIFY_TOOL_INSTRUCTION).toContain('Do not assume a parameter name')
    expect(VERIFY_TOOL_INSTRUCTION).toContain('`file_path`')
    expect(VERIFY_TOOL_INSTRUCTION).toContain('`path`')
  })

  it('does not hardcode tool names the host may have republished', () => {
    // `dsh-ops` denies `read`/`grep`/`glob` and republishes them as
    // `ops_inspect_local_file`/`ops_grep`/`ops_glob`. A prompt naming the OEM tools
    // sends the model after names that are not on this host.
    expect(VERIFY_TOOL_INSTRUCTION).not.toContain('tools: read, grep, glob')
    expect(VERIFY_TOOL_INSTRUCTION).toContain('their exact names and parameter names are on the tool definitions')
  })

  it('names an ordered procedure whose first step is a tool call', () => {
    // "Use them" was an invitation the model declined four runs in a row: 92
    // text-delta chunks, zero tool-call chunks, a verdict written from the prompt.
    expect(VERIFY_TOOL_INSTRUCTION).toContain('PROCEDURE')
    expect(VERIFY_TOOL_INSTRUCTION).toContain('do not skip step 1')
    expect(VERIFY_TOOL_INSTRUCTION).toContain('BEFORE deciding anything')
  })

  it('says explicitly that a verdict without a read is not acceptable', () => {
    // Without a stated consequence the procedure reads as advisory.
    expect(VERIFY_TOOL_INSTRUCTION).toContain('not acceptable')
    expect(VERIFY_TOOL_INSTRUCTION).toContain('a guess wearing a verdict')
  })

  it('leaves the paste-mode instruction alone', () => {
    // Paste mode is handed the file text; forbidding it from reading would forbid
    // the only thing it can do.
    expect(VERIFY_INSTRUCTION).not.toContain('PROCEDURE')
  })
})

describe('both prompts agree on the verdict vocabulary', () => {
  it.each(prompts)('%s names all four verdicts', (_, prompt) => {
    for (const verdict of ['verified', 'stale', 'wrong', 'skip']) {
      expect(prompt).toContain(`"${verdict}"`)
    }
  })

  it.each(prompts)('%s still requires files on a verified verdict', (_, prompt) => {
    // The mapping write-back depends on this instruction; dropping it from one
    // prompt would silently disable self-correction on that lane.
    expect(prompt).toContain('"files"')
  })
})
