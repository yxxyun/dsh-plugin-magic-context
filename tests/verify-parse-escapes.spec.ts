/**
 * The verdict parser against the corpus it actually runs on.
 *
 * This file exists because of a live failure, not a hypothetical: `verify` failed
 * five consecutive runs on one project with `parse-failed`, and the cause was that
 * every memory in it contains a Windows path.
 */
import { describe, expect, it } from 'vitest'
import { parseVerdicts, repairBadJsonEscapes } from '../src/core/verify-memories.ts'

describe('repairBadJsonEscapes', () => {
  it('doubles a backslash that starts no valid escape', () => {
    // `\U` is not a JSON escape, so the backslash was literal text the model meant
    // to keep — a Windows path copied verbatim.
    const repaired = repairBadJsonEscapes('{"content":"C:\\Users\\yxx"}')
    expect(JSON.parse(repaired)).toEqual({ content: 'C:\\Users\\yxx' })
  })

  it('leaves a correctly escaped backslash alone', () => {
    // `\\` is already valid and must stay two characters: doubling it again would
    // turn one path separator into two.
    const repaired = repairBadJsonEscapes('{"content":"C:\\\\Users"}')
    expect(JSON.parse(repaired)).toEqual({ content: 'C:\\Users' })
  })

  it('leaves valid escapes untouched', () => {
    const original = '{"a":"line\\nbreak","b":"tab\\there","c":"quote\\"here"}'
    expect(repairBadJsonEscapes(original)).toBe(original)
  })

  it('does not touch backslashes outside strings', () => {
    // Stray text around the JSON is not a string literal; rewriting it could
    // change what the outer slice looks like.
    expect(repairBadJsonEscapes('prefix \\U {"a":1}')).toBe('prefix \\U {"a":1}')
  })
})

describe('parseVerdicts with Windows paths', () => {
  it('parses a verdict whose content carries an unescaped Windows path', () => {
    // The exact shape that failed live on 2026-11-29.
    const text = '{"verdicts":[{"id":1,"verdict":"stale","content":"path is C:\\Users\\yxx\\.dsh\\profiles"}]}'
    const parsed = parseVerdicts(text)
    expect(parsed).toHaveLength(1)
    expect(parsed[0]).toMatchObject({ id: 1, verdict: 'stale' })
    expect(parsed[0]?.content).toContain('C:\\Users\\yxx\\.dsh\\profiles')
  })

  it('still reparses the salvage path, which fails for the same reason', () => {
    // A truncated manifest goes through the per-object fallback, and that fallback
    // called JSON.parse on the same unescaped text — so the repair has to be in
    // both places, not just the first.
    const truncated = '{"verdicts":[{"id":1,"verdict":"stale","content":"C:\\Users\\yxx"},{"id":2,"verd'
    const parsed = parseVerdicts(truncated)
    expect(parsed).toHaveLength(1)
    expect(parsed[0]?.content).toContain('C:\\Users\\yxx')
  })

  it('still refuses genuinely malformed JSON', () => {
    // A missing comma is not an escaping problem, and the repair must not become a
    // general-purpose leniency that admits objects the provider never produced.
    expect(parseVerdicts('{"verdicts":[{"id":1 "verdict":"verified"}]}')).toEqual([])
  })

  it('ignores a bare array, which is not the contracted shape', () => {
    // The prompt asks for `{"verdicts":[...]}`; accepting a bare array would mean
    // two accepted shapes and no way to tell a model that ignored the contract.
    expect(parseVerdicts('[{"id":1,"verdict":"verified"}]')).toEqual([])
  })
})
