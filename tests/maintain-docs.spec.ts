/**
 * `maintain-docs`: propose, never edit — and say when there was nothing to do.
 *
 * The dangerous outcomes here are all quiet: a proposal that overwrites a doc, a
 * duplicate that blocks the next real one, or a lane that never fires because the
 * target names are absent. Each gets a case.
 */
import { describe, expect, it } from 'vitest'
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import {
  buildProposalPrompt,
  hasProposalFor,
  readDocs,
  runMaintainDocsTick,
  sha256,
  type MaintainDocsLlm,
} from '../src/core/maintain-docs.ts'

const ROUTE = { provider: 'p', model: 'm' }

function project(files: Record<string, string>): { root: string; done: () => void } {
  const root = mkdtempSync(join(tmpdir(), 'mc-docs-'))
  for (const [name, text] of Object.entries(files)) writeFileSync(join(root, name), text)
  return { root, done: () => rmSync(root, { recursive: true, force: true }) }
}

const says = (text: string): MaintainDocsLlm => ({
  stream() {
    return (async function* () {
      yield { type: 'text-delta', index: 0, text }
    })()
  },
})

describe('readDocs', () => {
  it('reads what exists and skips what does not, without failing', () => {
    const p = project({ 'ARCHITECTURE.md': 'layout: two lanes' })
    try {
      const docs = readDocs(p.root, ['ARCHITECTURE.md', 'STRUCTURE.md'])
      expect(docs.map(d => d.name)).toEqual(['ARCHITECTURE.md'])
      expect(docs[0]?.hash).toBe(sha256('layout: two lanes'))
    } finally { p.done() }
  })
})

describe('buildProposalPrompt', () => {
  it('tells the model it is proposing, not editing', () => {
    const prompt = buildProposalPrompt({
      docs: [{ name: 'ARCHITECTURE.md', text: 'x' }],
      changes: { files: ['src/a.ts'] },
    })
    expect(prompt).toContain('are NOT editing it')
    expect(prompt).toContain('proposal for a human to apply by hand')
    expect(prompt).toContain('- src/a.ts')
  })

  it('says plainly when no change summary is available', () => {
    const prompt = buildProposalPrompt({
      docs: [{ name: 'ARCHITECTURE.md', text: 'x' }],
      changes: { files: [], unavailable: 'not a git repository' },
    })
    expect(prompt).toContain('No change summary is available')
    expect(prompt).toContain('not a git repository')
  })
})

describe('runMaintainDocsTick', () => {
  it('writes a proposal carrying the base hash of every doc', async () => {
    const p = project({ 'ARCHITECTURE.md': 'old layout', 'STRUCTURE.md': 'old tree' })
    try {
      const written: Array<{ body: string }> = []
      const out = await runMaintainDocsTick({
        projectRoot: p.root,
        llm: says('### ARCHITECTURE.md\n"old layout" → "new layout"'),
        route: ROUTE,
        now: 1_700_000_000_000,
        changeSummary: async () => ({ files: ['src/a.ts', 'src/b.ts'] }),
        writeProposal: (_root, _name, body) => { written.push({ body }); return 'x' },
      })
      expect(out.proposed).toBe(1)
      const body = written[0]?.body ?? ''
      // Both bases are recorded: a proposal written against one doc does not
      // cover a project whose other doc has since changed.
      expect(body).toContain(`Base SHA-256 ARCHITECTURE.md: ${sha256('old layout')}`)
      expect(body).toContain(`Base SHA-256 STRUCTURE.md: ${sha256('old tree')}`)
      expect(body).toContain('Apply by hand')
    } finally { p.done() }
  })

  it('does not touch the docs themselves', async () => {
    const p = project({ 'ARCHITECTURE.md': 'the original text' })
    try {
      await runMaintainDocsTick({
        projectRoot: p.root,
        llm: says('### ARCHITECTURE.md\n"the original text" → "something else"'),
        route: ROUTE,
        now: 1_700_000_000_000,
        changeSummary: async () => ({ files: ['src/a.ts'] }),
      })
      // The whole point of a proposal: an unattended task that rewrites
      // architecture docs is one whose mistakes are found months later.
      expect(readFileSync(join(p.root, 'ARCHITECTURE.md'), 'utf8')).toBe('the original text')
      // But the proposal did land on disk.
      expect(readdirSync(join(p.root, '.cortexkit', 'magic-context', 'docs-update-proposals'))).toHaveLength(1)
    } finally { p.done() }
  })

  it('skips a second proposal for the same base', async () => {
    const p = project({ 'ARCHITECTURE.md': 'stable doc' })
    try {
      const first = await runMaintainDocsTick({
        projectRoot: p.root, llm: says('a real change proposal'), route: ROUTE,
        now: 1_700_000_000_000, changeSummary: async () => ({ files: ['a.ts'] }),
      })
      expect(first.proposed).toBe(1)
      const second = await runMaintainDocsTick({
        projectRoot: p.root, llm: says('a real change proposal'), route: ROUTE,
        now: 1_700_000_100_000, changeSummary: async () => ({ files: ['a.ts'] }),
      })
      // Without this, a project whose docs genuinely need no change accumulates
      // one identical proposal per night.
      expect(second.reason).toBe('duplicate')
      expect(second.proposed).toBe(0)
    } finally { p.done() }
  })

  it('names a project with no configured docs instead of passing silently', async () => {
    const p = project({ 'README.md': 'not a target' })
    try {
      const out = await runMaintainDocsTick({
        projectRoot: p.root, llm: says('x'), route: ROUTE, now: 1,
        changeSummary: async () => ({ files: ['a.ts'] }),
      })
      expect(out.reason).toBe('no-docs')
    } finally { p.done() }
  })

  it('honours a configured file list instead of the upstream default', async () => {
    const p = project({ 'README.md': 'project readme' })
    try {
      const out = await runMaintainDocsTick({
        projectRoot: p.root, docs: ['README.md'], llm: says('a change'), route: ROUTE,
        now: 1_700_000_000_000,
        changeSummary: async () => ({ files: ['a.ts'] }),
        writeProposal: () => 'x',
      })
      // The default list encodes one project's convention; a project that keeps
      // its docs under another name must not be told it has none.
      expect(out.docs).toBe(1)
      expect(out.proposed).toBe(1)
    } finally { p.done() }
  })

  it('treats "no change" as a result, not a proposal', async () => {
    const p = project({ 'ARCHITECTURE.md': 'accurate' })
    try {
      const out = await runMaintainDocsTick({
        projectRoot: p.root, llm: says('no change'), route: ROUTE, now: 1,
        changeSummary: async () => ({ files: ['a.ts'] }),
        writeProposal: () => 'x',
      })
      // Writing an empty proposal would consume the base-hash slot and block the
      // next real one for the same docs.
      expect(out.reason).toBe('no-changes')
      expect(out.proposed).toBe(0)
    } finally { p.done() }
  })

  it('does not ask a model when nothing changed', async () => {
    const p = project({ 'ARCHITECTURE.md': 'accurate' })
    try {
      let calls = 0
      const out = await runMaintainDocsTick({
        projectRoot: p.root,
        llm: { stream() { calls += 1; return (async function* () {})() } },
        route: ROUTE, now: 1,
        changeSummary: async () => ({ files: [] }),
      })
      expect(out.reason).toBe('no-changes')
      expect(calls).toBe(0)
    } finally { p.done() }
  })
})

describe('hasProposalFor', () => {
  it('requires every doc base to match', () => {
    const p = project({ 'ARCHITECTURE.md': 'a', 'STRUCTURE.md': 'b' })
    try {
      const dir = join(p.root, '.cortexkit', 'magic-context', 'docs-update-proposals')
      mkdirSync(dir, { recursive: true })
      // A proposal that only names one base must not suppress work for the other.
      writeFileSync(join(dir, 'old.md'), `Base SHA-256 ARCHITECTURE.md: ${sha256('a')}`)
      const docs = readDocs(p.root, ['ARCHITECTURE.md', 'STRUCTURE.md'])
      expect(hasProposalFor(p.root, docs)).toBe(false)
      writeFileSync(join(dir, 'old.md'), [
        `Base SHA-256 ARCHITECTURE.md: ${sha256('a')}`,
        `Base SHA-256 STRUCTURE.md: ${sha256('b')}`,
      ].join('\n'))
      expect(hasProposalFor(p.root, docs)).toBe(true)
    } finally { p.done() }
  })
})
