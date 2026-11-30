/**
 * The handler is the half that decides whether the lane gets tools at all.
 *
 * `maintain-docs` was `single-shot` until 2026-11-30: the model received the preloaded
 * doc bodies and nothing else, so it could not check a claim the docs make against the
 * code. Upstream declares `requiresTools: true` for exactly that reason.
 *
 * The core is unit-tested; this file covers the wiring, which is where the two real
 * defects lived — a `tools` seam read off the wrong dependency bag, and a `docFiles` seam
 * that existed but was never supplied.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { buildMaintainDocsHandler } from '../src/dsh/dream-handlers.ts'
import type { ToolLoopTools } from '../src/core/tool-loop.ts'

const ROUTE = { provider: 'p', model: 'm' }

/** A journal that keeps what it was told, so the assertions can read it. */
function recorder() {
  const entries: Array<{ kind: string; summary: string }> = []
  return {
    entries,
    journal: {
      info: (kind: string, summary: string) => { entries.push({ kind, summary }) },
      warn: (kind: string, summary: string) => { entries.push({ kind, summary }) },
      error: () => {},
      debug: () => {},
    },
  }
}

/** An llm that answers once with the given text and records the prompts it was given. */
function llm(answer: string, seen: string[]) {
  return {
    stream(options: { messages: ReadonlyArray<{ content: ReadonlyArray<{ text?: string }> }> }) {
      seen.push(options.messages.map(m => m.content.map(p => p.text ?? '').join('')).join('\n'))
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: answer }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

const tools = (counter: { calls: number }): ToolLoopTools => ({
  schemas: () => [{ name: 'read', description: 'read', parameters: { type: 'object' } }],
  async execute(incoming) {
    counter.calls += incoming.length
    return incoming.map(call => ({ id: call.id, name: call.name, text: 'line 1: fact' }))
  },
})

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mc-docs-handler-'))
  writeFileSync(join(dir, 'ALIGNMENT.md'), '# Alignment\n\nThe scheduler runs every five minutes.\n')
  return dir
}

describe('maintain-docs handler wiring', () => {
  it('runs the tool loop when the verify seam offers tools', async () => {
    const dir = project()
    try {
      const rec = recorder()
      const seen: string[] = []
      const counter = { calls: 0 }
      const handler = buildMaintainDocsHandler({
        housekeeping: {
          stores: {} as never,
          journal: rec.journal as never,
          llm: llm('no change', seen) as never,
          route: () => ROUTE,
          projectRootOf: () => dir,
          docFiles: ['ALIGNMENT.md'],
        },
        verify: { tools: () => tools(counter) },
      } as never)
      await handler({ projectPath: 'dir:x', now: 1_000 } as never)
      // The tool path announces itself; the single-shot path never writes this line.
      expect(rec.entries.some(entry => entry.summary.includes('maintain-docs[tool]'))).toBe(true)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('falls back to a single shot when no tools are offered', async () => {
    const dir = project()
    try {
      const rec = recorder()
      const seen: string[] = []
      const handler = buildMaintainDocsHandler({
        housekeeping: {
          stores: {} as never,
          journal: rec.journal as never,
          llm: llm('no change', seen) as never,
          route: () => ROUTE,
          projectRootOf: () => dir,
          docFiles: ['ALIGNMENT.md'],
        },
      } as never)
      const result = await handler({ projectPath: 'dir:x', now: 1_000 } as never)
      expect(rec.entries.some(entry => entry.summary.includes('maintain-docs[tool]'))).toBe(false)
      // A tool-less host must still reach the model, exactly as before this change.
      expect(seen).toHaveLength(1)
      expect(result.status).toBe('ok')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('reports no-docs without calling a model when the configured names are absent', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-docs-empty-'))
    try {
      const rec = recorder()
      const seen: string[] = []
      const handler = buildMaintainDocsHandler({
        housekeeping: {
          stores: {} as never,
          journal: rec.journal as never,
          llm: llm('no change', seen) as never,
          route: () => ROUTE,
          projectRootOf: () => dir,
          docFiles: ['ALIGNMENT.md'],
        },
      } as never)
      const result = await handler({ projectPath: 'dir:x', now: 1_000 } as never)
      expect(String(result.summary)).toContain('no-docs')
      // The point of naming the miss instead of guessing: no tokens are spent.
      expect(seen).toHaveLength(0)
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
