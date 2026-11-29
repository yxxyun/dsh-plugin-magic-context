/**
 * Tool mode must not be the only way to verify.
 *
 * Its first live run (2026-11-29 13:14:51) returned a manifest that did not parse
 * and left sixteen memories unverified. A lane that can fail like that needs a
 * floor, and the floor is the paste prompt that has been working all along.
 */
import { describe, expect, it } from 'vitest'
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runVerifyTick } from '../src/core/verify-memories.ts'
import type { ToolLoopTools } from '../src/core/tool-loop.ts'

const ID = 'git:fallback'
const ROUTE = { provider: 'p', model: 'm' }
const VERDICTS = JSON.stringify({ verdicts: [{ id: 1, verdict: 'verified' }] })

const silentJournal = () => ({ info() {}, warn() {}, error() {} }) as never

function project(): string {
  const dir = mkdtempSync(join(tmpdir(), 'mc-fallback-'))
  mkdirSync(join(dir, 'p'), { recursive: true })
  writeFileSync(join(dir, 'p', 'a.ts'), 'export const gate = 707\n')
  return dir
}

function writer(seen: { verified: number[] }) {
  return {
    status: { readOnly: false, ok: true },
    listMemories: () => [{
      id: 1, identity: ID, category: 'ARCHITECTURE',
      content: 'a.ts:1 declares the gate', importance: 60, status: 'active', updatedAt: 1,
    }],
    verifySkipState: () => new Map(),
    verifySkipHashes: () => new Map(),
    memoryFileMappings: () => new Map(),
    markVerified: (_id: string, ids: number[]) => { seen.verified.push(...ids); return ids.length },
    updateMemory: () => ({ ok: true }),
    archiveMemory: () => ({ ok: true }),
    recordVerifySkip: () => undefined,
  } as never
}

/** Empty on the first call (the tool loop), a verdict on the second (the retry). */
function emptyThenVerdict(seen: { prompts: number }) {
  return {
    stream() {
      seen.prompts += 1
      const first = seen.prompts === 1
      return (async function* () {
        if (!first) yield { type: 'text-delta', index: 0, text: VERDICTS }
        yield { type: 'finish', reason: { kind: 'stop' } }
      })()
    },
  }
}

const tools: ToolLoopTools = {
  schemas: () => [{ name: 'read', description: 'read', parameters: { type: 'object' } }],
  async execute() { return [] },
}

describe('the tool-mode fallback', () => {
  it('falls back to pasted evidence when the loop returns no answer', async () => {
    const dir = project()
    try {
      const seen = { verified: [] as number[], prompts: 0 }
      const outcome = await runVerifyTick({
        writer: writer(seen),
        identity: ID,
        projectRoot: join(dir, 'p'),
        llm: emptyThenVerdict(seen) as never,
        tools,
        route: ROUTE,
        sessionId: 's',
        journal: silentJournal(),
        now: () => 2_000,
      })
      // Two calls: the tool loop, then the paste retry.
      expect(seen.prompts).toBe(2)
      // And the paste retry produced a verdict, so the row is not lost.
      expect(outcome.reason).toBeUndefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('falls back to pasted evidence even when the tool loop answered in the wrong shape', async () => {
    const dir = project()
    try {
      const seen = { verified: [] as number[], prompts: 0 }
      // Text present but no manifest. This used to be treated as "a prompt problem,
      // so retrying at higher cost fails the same way" — but the two prompts are not
      // the same request: paste mode hands the model the file text it never managed
      // to read. Measured 2026-11-29, the tool lane applied NOTHING for six runs
      // while a paste retry would have verified the batch.
      const wrongShape = {
        stream() {
          seen.prompts += 1
          return (async function* () {
            yield { type: 'text-delta', index: 0, text: 'I looked at the file and it seems fine.' }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
      const outcome = await runVerifyTick({
        writer: writer(seen),
        identity: ID,
        projectRoot: join(dir, 'p'),
        llm: wrongShape as never,
        tools,
        route: ROUTE,
        sessionId: 's',
        journal: silentJournal(),
        now: () => 2_000,
      })
      // Two calls: the tool attempt, then the paste attempt.
      expect(seen.prompts).toBe(2)
      expect(outcome.reason).toBe('parse-failed')
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('parses a tool-mode answer that copies a Windows path into the verdict', async () => {
    const dir = project()
    try {
      const seen = { verified: [] as number[], prompts: 0 }
      // The live tool-mode failure (2026-11-29 13:14:47) reported `manifest
      // unparsable` with the same corpus that contains `C:\Users\...` paths. The
      // loop hands its text to the SAME `parseVerdicts`, so the escaping defect
      // hits tool mode too — the loop was never the problem.
      const windowsPath = {
        stream() {
          seen.prompts += 1
          return (async function* () {
            yield {
              type: 'text-delta',
              index: 0,
              text: '{"verdicts":[{"id":1,"verdict":"verified","reason":"C:\\Users\\yxx\\.dsh exists"}]}',
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          })()
        },
      }
      const outcome = await runVerifyTick({
        writer: writer(seen),
        identity: ID,
        projectRoot: join(dir, 'p'),
        llm: windowsPath as never,
        tools,
        route: ROUTE,
        sessionId: 's',
        journal: silentJournal(),
        now: () => 2_000,
      })
      // No fallback: the first answer parses, so there is nothing to retry.
      expect(seen.prompts).toBe(1)
      expect(outcome.reason).toBeUndefined()
      expect(seen.verified).toEqual([1])
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })

  it('falls back when the loop hits its step ceiling instead of answering', async () => {
    const dir = project()
    try {
      const seen = { verified: [] as number[], prompts: 0 }
      // A truncated investigation is the likely real failure: the model keeps
      // calling tools and never commits to a verdict. The old fallback matched only
      // the "no answer" wording, so this case applied nothing at all.
      const truncating = {
        stream() {
          seen.prompts += 1
          return (async function* () {
            yield { type: 'block-start', index: 0, blockType: 'tool-call' }
            yield { type: 'tool-call-delta', index: 0, id: 'c1', name: 'glob', argumentsDelta: '{"pattern":"x"}' }
            yield { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'c1', name: 'glob', arguments: '{"pattern":"x"}' } }
          })()
        },
      }
      const outcome = await runVerifyTick({
        writer: writer(seen),
        identity: ID,
        projectRoot: join(dir, 'p'),
        llm: truncating as never,
        tools,
        route: ROUTE,
        sessionId: 's',
        journal: silentJournal(),
        now: () => 2_000,
      })
      // The loop and the paste retry both run, so the batch still gets a verdict
      // attempt rather than being silently dropped.
      expect(seen.prompts).toBeGreaterThan(1)
      expect(outcome.reason).toBeDefined()
    } finally { rmSync(dir, { recursive: true, force: true }) }
  })
})
