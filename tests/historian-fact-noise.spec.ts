/**
 * Fact noise: malformed markup must never become a memory.
 *
 * Measured 2026-12-03 on the production store: eight rows whose entire content
 * was a tag fragment — `<CONFIG_VALUES`, `</CONFIG_VALUES>`, `<ARCHITECTURE`,
 * `</ARCHITECTURE>`, and the bare category names — with importance 1–50. They
 * came from the `<facts>` catch-all, which took every line the tag stripper left
 * behind; `/<[^>]*>/` cannot strip an UNCLOSED tag, so the fragment survived as
 * literal text and was promoted.
 *
 * Upstream is structural here rather than filter-y (`historian_validate.rs:380`):
 * `paired_elements` skips an opening tag that never closes, an unknown category
 * drops its whole block, and both are counted so the loss is visible. These
 * cases pin the same outcome for the shapes a model actually produces.
 */
import { describe, expect, it } from 'vitest'
import { parseHistorianEnvelope } from '../src/core/compartments.ts'

/** A minimal well-formed compartment; only the side channels vary per case. */
function envelope(side: string): string {
  return [
    '<output>',
    '<compartments>',
    '<compartment importance="70">',
    '<p1>Did the thing.</p1><p2>Did it.</p2><p3>Thing done.</p3><p4>Thing.</p4>',
    '</compartment>',
    '</compartments>',
    side,
    '</output>',
  ].join('\n')
}

describe('fact noise from malformed markup', () => {
  it('drops an unclosed category tag instead of promoting it', () => {
    // The exact production shape: `<CONFIG_VALUES` with no `>` and no close.
    const draft = parseHistorianEnvelope(envelope('<facts>\n<CONFIG_VALUES\n* a real fact that is long enough\n</facts>'))
    const contents = draft.facts.map(fact => fact.content)
    expect(contents).not.toContain('<CONFIG_VALUES')
    expect(contents).not.toContain('CONFIG_VALUES')
    // The genuine line beside it still lands — this is a filter, not a refusal.
    expect(contents).toContain('a real fact that is long enough')
  })

  it('drops bare category names', () => {
    for (const name of ['CONFIG_VALUES', 'ARCHITECTURE', 'CONSTRAINTS', 'NAMING', 'PROJECT_RULES']) {
      const draft = parseHistorianEnvelope(envelope(`<facts>\n${name}\n* a real fact that is long enough\n</facts>`))
      const contents = draft.facts.map(fact => fact.content)
      expect(contents).not.toContain(name)
      expect(contents).toContain('a real fact that is long enough')
    }
  })

  it('drops a bare closing tag', () => {
    const draft = parseHistorianEnvelope(envelope('<facts>\n</ARCHITECTURE>\n* a real fact that is long enough\n</facts>'))
    const contents = draft.facts.map(fact => fact.content)
    expect(contents).not.toContain('</ARCHITECTURE>')
    expect(contents).toContain('a real fact that is long enough')
  })

  it('drops fragments shorter than a statement', () => {
    // Production rows #978/#986 had importance 1–2 on exactly this shape.
    const draft = parseHistorianEnvelope(envelope('<facts>\n<CONFIG_VALUES\n* ok\n* short\n* a real fact that is long enough\n</facts>'))
    const contents = draft.facts.map(fact => fact.content)
    expect(contents).not.toContain('ok')
    expect(contents).not.toContain('short')
    expect(contents).toContain('a real fact that is long enough')
  })

  it('still keeps uncategorized prose — the fallback has a job', () => {
    // A model that ignores the category rule entirely: its prose is real content
    // and must not be thrown away with the markup.
    const draft = parseHistorianEnvelope(envelope('<facts>\nThe build uses pnpm and never npm.\n</facts>'))
    expect(draft.facts.map(fact => fact.content)).toContain('The build uses pnpm and never npm.')
  })

  it('still parses a well-formed category block', () => {
    const draft = parseHistorianEnvelope(envelope(
      '<facts>\n<CONSTRAINTS>\n* never commit secrets to the repo\n</CONSTRAINTS>\n</facts>',
    ))
    expect(draft.facts).toEqual([{ category: 'CONSTRAINTS', content: 'never commit secrets to the repo' }])
  })

  it('keeps a quoted comparison — angle brackets in prose are not markup', () => {
    // `a < b` is a statement, not a broken tag: the filter must not eat it.
    const draft = parseHistorianEnvelope(envelope('<facts>\nThe check fails when a < b and the count is 3.\n</facts>'))
    expect(draft.facts.map(fact => fact.content)).toContain('The check fails when a < b and the count is 3.')
  })
})
