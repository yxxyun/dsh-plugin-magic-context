/**
 * Fact markup noise: XML fragments must not become memories, whether the
 * historian answers in the tag envelope or in JSON.
 *
 * Measured on the production store (2026-12-20): 27 active rows were pure
 * markup fragments. 18 of them were created AFTER the 2026-12-05 prose filter
 * landed:
 *   - 2026-12-09 17:03:43, compartment §C7§: 15 rows — `<events>`,
 *     `<summary>Block 1 …</summary>`, `<primer at_compartment="1">…</primer>`,
 *     `</output>`, …
 *   - 2026-12-16 15:26:23, compartment §C4§: 3 rows — `<primer …>`,
 *     `</primer_candidates></`, `output>`
 * Several were injected into the model's prompt (e.g. #1708 injected 251 times,
 * #4032 24 times).
 *
 * Three holes let them in:
 *   1. `pushFacts` (the XML category-block path) filtered only bare single-tag
 *      lines, never mixed lines like `<summary>…</summary>`.
 *   2. `asFactArray` (the JSON compatibility path) had no filter at all.
 *   3. `scanTagBlocks` ran an unclosed opener to the end of the text, swallowing
 *      every later section into the block.
 *
 * Upstream (`historian_validate.rs:380-408`, `:1595-1618`) accepts only bullet
 * lines inside whitelisted category blocks, skips an unclosed opener, and has
 * no JSON path. These cases pin the same outcome for the shapes a model really
 * produces.
 */
import { describe, expect, it } from 'vitest'
import { parseHistorianEnvelope, parseHistorianOutput, scanTagBlocks } from '../src/core/compartments.ts'

/** A minimal well-formed compartment; only the side channels vary per case. */
function envelope(side: string): string {
  return [
    '<output>',
    '<compartments>',
    '<compartment start="1" end="2" title="T" importance="60">',
    '<p1>Did the thing.</p1><p2>Did it.</p2><p3>Thing done.</p3><p4>Thing.</p4>',
    '</compartment>',
    '</compartments>',
    side,
    '</output>',
  ].join('\n')
}

const JUNK = [
  '<events>',
  '</events>',
  '<causal_incident>',
  '</causal_incident>',
  '<summary>Block 1 直接目测无法定平台标高：先按图面 y 像素推断失败</summary>',
  '<tool_failure>',
  '</tool_failure>',
  '<user_observations>',
  '</user_observations>',
  '<primer_candidates>',
  '</primer_candidates>',
  '<primer at_compartment="1">AQC 模型的几何是如何从 DWG 图纸量取并校核的？</primer>',
  '</output>',
  'output>',
  '</primer_candidates></',
]

describe('XML category blocks reject markup fragments', () => {
  it('drops a nested XML dump that arrived inside a matched <CONFIG_VALUES> block', () => {
    // The model wrote the whole tail of the envelope inside the category block
    // and only closed <CONFIG_VALUES> at the end. The block DOES match, so the
    // old single-tag filter was the only line of defence and let mixed lines
    // through.
    const side = [
      '<facts>',
      '<CONFIG_VALUES>',
      '* a genuine config fact line',
      ...JUNK,
      '</CONFIG_VALUES>',
      '</facts>',
    ].join('\n')
    const facts = parseHistorianEnvelope(envelope(side)).facts
    expect(facts).toEqual([{ category: 'CONFIG_VALUES', content: 'a genuine config fact line' }])
  })

  it('drops the exact 2026-12-09 shapes but keeps the prose fact beside them', () => {
    const side = [
      '<facts>',
      '<CONFIG_VALUES>',
      '* dwgcli 读图命令形如 `dwgcli render <dwg> --out <png>`',
      '</CONSTRAINTS>',
      '<events>',
      '<causal_incident>',
      '<summary>Block 1 直接目测无法定平台标高：先按图面 y 像素推断失败</summary>',
      '</causal_incident>',
      '<tool_failure>',
      '<summary>AQC-1 的 PDF/DWG 无文字层，pdftotext 取不到尺寸</summary>',
      '</tool_failure>',
      '</events>',
      '<primer_candidates>',
      '<primer at_compartment="1">AQC 模型的几何是如何从 DWG 图纸量取并校核的？</primer>',
      '</primer_candidates>',
      '</output>',
      '</CONFIG_VALUES>',
      '</facts>',
    ].join('\n')
    const facts = parseHistorianEnvelope(envelope(side)).facts
    expect(facts).toHaveLength(1)
    expect(facts[0]?.category).toBe('CONFIG_VALUES')
    expect(facts[0]?.content).toContain('dwgcli 读图命令')
    for (const content of facts.map(fact => fact.content)) {
      expect(content).not.toMatch(/^<\/?[A-Za-z_]/)
      expect(content.trim()).not.toBe('output>')
    }
  })

  it('drops the lost-open-bracket tail and the doubled closer (2026-12-16 shapes)', () => {
    const side = [
      '<facts>',
      '<CONFIG_VALUES>',
      'output>',
      '</primer_candidates></',
      '<primer at_compartment="1">How does dsh-pi-agent bridge DSH session events?</primer>',
      '* after changing the plugin source rebuild and reload it',
      '</CONFIG_VALUES>',
      '</facts>',
    ].join('\n')
    expect(parseHistorianEnvelope(envelope(side)).facts).toEqual([
      { category: 'CONFIG_VALUES', content: 'after changing the plugin source rebuild and reload it' },
    ])
  })

  it('keeps a genuine fact that quotes a tag mid-sentence', () => {
    const side = [
      '<facts>',
      '<CONSTRAINTS>',
      '* Real fact mentioning </compartment> as text.',
      '</CONSTRAINTS>',
      '</facts>',
    ].join('\n')
    expect(parseHistorianEnvelope(envelope(side)).facts).toEqual([
      { category: 'CONSTRAINTS', content: 'Real fact mentioning </compartment> as text.' },
    ])
  })
})

describe('unclosed tags never swallow later sections into the fact lane', () => {
  it('skips an unclosed <CONFIG_VALUES> instead of taking the rest of the text', () => {
    const side = [
      '<facts>',
      '<CONFIG_VALUES>',
      '* a real config fact that is long enough',
      '<events>',
      '<causal_incident>',
      '<summary>Block 1 直接目测无法定平台标高：先按图面 y 像素推断失败</summary>',
      '</causal_incident>',
      '</events>',
      '<primer_candidates>',
      '<primer at_compartment="1">AQC 模型的几何是如何从 DWG 图纸量取并校核的？</primer>',
      '</primer_candidates>',
      '</output>',
      '</facts>',
    ].join('\n')
    const facts = parseHistorianEnvelope(envelope(side)).facts
    // The catch-all may keep the real bullet line, but no XML fragment may
    // become a fact — the old run-to-end body made all of <events> facts.
    expect(facts.every(fact => !/^<\/?[A-Za-z_]/.test(fact.content))).toBe(true)
    expect(facts.every(fact => fact.content.trim() !== 'output>')).toBe(true)
    expect(facts.map(fact => fact.content)).not.toContain(
      '<primer at_compartment="1">AQC 模型的几何是如何从 DWG 图纸量取并校核的？</primer>',
    )
    expect(facts.length).toBeLessThanOrEqual(1)
  })

  it('a missing </facts> does not turn the events and primer sections into facts', () => {
    const side = [
      '<facts>',
      '<CONFIG_VALUES>',
      'output>',
      '</primer_candidates></',
      '<primer at_compartment="1">How does dsh-pi-agent bridge DSH session events?</primer>',
      '<events>',
      '<causal_incident>',
      '<summary>A summary line that is long enough to count</summary>',
      '</causal_incident>',
      '</events>',
      '</output>',
    ].join('\n')
    const facts = parseHistorianEnvelope(envelope(side)).facts
    expect(facts).toEqual([])
  })

  it('scanTagBlocks skips an unclosed opener and still reads a properly closed next one', () => {
    const text = '<A>unclosed opener\n<B>x</B>'
    expect(scanTagBlocks(text, 'A')).toEqual([])
    expect(scanTagBlocks(text, 'B').map(block => block.inner)).toEqual(['x'])
  })

  it('scanTagBlocks pairs an opener with the first matching close tag, as upstream paired_elements does', () => {
    const text = '<facts>first piece\n<facts>second piece</facts>'
    const blocks = scanTagBlocks(text, 'facts')
    expect(blocks).toHaveLength(1)
    expect(blocks[0]?.inner).toBe('first piece\n<facts>second piece')
  })
})

describe('the JSON compatibility path applies the same markup guard', () => {
  const valid = {
    summary: { p1: 'a', p2: 'b', p3: 'c', p4: 'd' },
    importance: 55,
  }

  it('drops XML fragment strings and keeps the real fact', () => {
    const draft = parseHistorianOutput(JSON.stringify({
      ...valid,
      facts: [
        { category: 'CONFIG_VALUES', content: '<events>' },
        { category: 'CONFIG_VALUES', content: 'output>' },
        { category: 'CONFIG_VALUES', content: '</primer_candidates></' },
        { category: 'CONFIG_VALUES', content: '<primer at_compartment="1">Q</primer>' },
        { category: 'CONFIG_VALUES', content: 'a genuine config fact' },
      ],
    }))
    expect(draft.facts).toEqual([{ category: 'CONFIG_VALUES', content: 'a genuine config fact' }])
  })

  it('drops a fragment in a legacy plain-string fact too', () => {
    const draft = parseHistorianOutput(JSON.stringify({
      ...valid,
      facts: ['<events>', 'output>', 'legacy plain string'],
    }))
    expect(draft.facts).toEqual([{ category: '', content: 'legacy plain string' }])
  })
})
