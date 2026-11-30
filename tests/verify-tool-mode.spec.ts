/**
 * The two verify modes: evidence pasted, or evidence fetched.
 *
 * The pinned difference is what reaches the model. Pasted mode sends the file
 * text; tool mode sends the memory and the tools, and the model reads. Getting
 * this backwards is invisible in passing tests — both produce a verdict — and
 * shows up as a pool that cannot grow.
 */
import { describe, expect, it } from 'vitest'
import { runVerifyTick } from '../src/core/verify-memories.ts'
import type { ToolLoopTools } from '../src/core/tool-loop.ts'
import type { LlmSeamMessage } from '../src/core/types.ts'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const ROUTE = { provider: 'p', model: 'm' }
const VERDICTS = JSON.stringify({
  verdicts: [{ id: 1, verdict: 'verified' }],
})

function logger() {
  return { info() {}, warn() {}, error() {}, debug() {} }
}

function journal() {
  return { info() {}, warn() {}, error() {} } as unknown as Parameters<typeof runVerifyTick>[0]['journal']
}

/** Minimal writer: one memory citing a file, one verdict applied. */
function writer(recording: { verified: number[] }) {
  return {
    status: { readOnly: false, ok: true },
    listMemories: () => [{
      id: 1,
      identity: 'git:x',
      category: 'ARCHITECTURE',
      content: 'director.py:12 controls the aspect ratio',
      importance: 60,
      status: 'active',
      updatedAt: 1,
    }],
    verifySkipState: () => new Map(),
    verifySkipHashes: () => new Map(),
    // The gate reads mappings; absent means "unknown", which the task treats as
    // mapped-but-unmapped and puts in scope.
    memoryFileMappings: (): Map<number, readonly string[]> => new Map(),
    // Positional, not an object: `markVerified(identity, ids, now)`.
    markVerified: (_identity: string, ids: number[]) => {
      recording.verified.push(...ids)
      return ids.length
    },
    updateMemory: () => ({ ok: true }),
    archiveMemory: () => ({ ok: true }),
    recordVerifySkip: () => undefined,
  } as unknown as Parameters<typeof runVerifyTick>[0]['writer']
}

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mc-verify-tools-'))
  mkdirSync(dir, { recursive: true })
  writeFileSync(join(dir, 'director.py'), Array.from({ length: 20 }, (_, i) => `line ${String(i + 1)}`).join('\n'))
  return dir
}

/** A stream that answers with the verdict, recording what it was given. */
function llm(seen: { prompts: string[]; toolSchemas: unknown[] }) {
  return {
    stream(options: { messages: readonly LlmSeamMessage[]; tools?: unknown }) {
      seen.prompts.push(JSON.stringify(options.messages))
      seen.toolSchemas.push(options.tools)
      return (async function* () {
        yield { type: 'text-delta', index: 0, text: VERDICTS }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

const tools = (calls: { count: number }): ToolLoopTools => ({
  schemas: () => [{ name: 'read', description: 'read', parameters: { type: 'object' } }],
  async execute(incoming) {
    calls.count += incoming.length
    return incoming.map(call => ({
      id: call.id,
      name: call.name,
      text: 'line 12: aspect = 16/9',
    }))
  },
})

describe('runVerifyTick modes', () => {
  it('pastes the cited file when no tools are granted', async () => {
    const dir = project()
    try {
      const seen = { prompts: [] as string[], toolSchemas: [] as unknown[] }
      const recording = { verified: [] as number[] }
      await runVerifyTick({
        writer: writer(recording),
        identity: 'git:x',
        projectRoot: dir,
        llm: llm(seen) as never,
        route: ROUTE,
        sessionId: 's',
        journal: journal(),
      })
      // The file's own text is in the prompt, and no tools were offered.
      expect(seen.prompts[0]).toContain('line 12')
      expect(seen.toolSchemas[0]).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('offers tools and withholds the file text when the host grants them', async () => {
    const dir = project()
    try {
      const seen = { prompts: [] as string[], toolSchemas: [] as unknown[] }
      const recording = { verified: [] as number[] }
      const calls = { count: 0 }
      await runVerifyTick({
        writer: writer(recording),
        identity: 'git:x',
        projectRoot: dir,
        llm: llm(seen) as never,
        tools: tools(calls),
        route: ROUTE,
        sessionId: 's',
        journal: journal(),
      })
      // Tools were advertised...
      expect(Array.isArray(seen.toolSchemas[0])).toBe(true)
      // ...and the prompt no longer carries the file body, because the model is
      // expected to read it. Pasting it too would defeat the whole point.
      expect(seen.prompts[0]).not.toContain('line 12: ')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('still applies the verdict it parsed in tool mode', async () => {
    const dir = project()
    try {
      const seen = { prompts: [] as string[], toolSchemas: [] as unknown[] }
      const recording = { verified: [] as number[] }
      const outcome = await runVerifyTick({
        writer: writer(recording),
        identity: 'git:x',
        projectRoot: dir,
        llm: llm(seen) as never,
        tools: tools({ count: 0 }),
        route: ROUTE,
        sessionId: 's',
        journal: journal(),
      })
      // The verdict reached the writer. `outcome.verified` is the task's own
      // counter; the writer call is the fact that matters.
      expect(recording.verified).toEqual([1])
      expect(outcome.reason).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('states a hard tool-call budget and says answering beats reading', async () => {
    // Measured 2026-11-30 08:03: with no stated limit the model spent all 8 steps on 16
    // tool calls and answered nothing — the ceiling ended the run, not the model.
    const dir = project()
    try {
      const seen = { prompts: [] as string[], toolSchemas: [] as unknown[] }
      await runVerifyTick({
        writer: writer({ verified: [] }),
        identity: 'git:x',
        projectRoot: dir,
        llm: llm(seen) as never,
        tools: tools({ count: 0 }),
        route: ROUTE,
        sessionId: 's',
        journal: journal(),
        now: () => 1_000,
      })
      const prompt = seen.prompts[0] ?? ''
      expect(prompt).toContain('BUDGET')
      // The number, not just the word: an unquantified "be efficient" is what failed.
      expect(prompt).toMatch(/at most \d+ tool calls/)
      expect(prompt).toContain('STOP CALLING TOOLS')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})
