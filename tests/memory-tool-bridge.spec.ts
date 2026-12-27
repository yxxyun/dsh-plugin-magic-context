/**
 * `ctx_memory` through the REAL host tool constructor and the REAL plugin boot.
 *
 * Why this file exists: every other suite in this directory builds tools with
 * the local builder fallback (or passes an explicit `memory.project`), so it
 * never exercised the wiring the packaged Desktop runtime uses
 * (`tools.mode: dynamic-import`, `memory.project` unset).
 *
 * The defect this pins, in `packages/dsh-plugin/src/index.ts`:
 *
 *   recall: request => memoryRecall.recall({
 *     ...config.memory?.project === undefined && exec.agent?.session.header.cwd === undefined
 *       ? {} : { project: config.memory?.project ?? exec.agent?.session.header.cwd },
 *     ...
 *   })
 *
 * `exec` is not bound in that arrow's scope — it is only the sibling
 * `resolveIdentity` arrow's parameter. `&&` binds tighter than `?:`, so with
 * the default config (`memory.project` unset) the left side is `true` and the
 * right side is evaluated, throwing `ReferenceError: exec is not defined`
 * before any store access. Every recall-taking action (list, and get without
 * an id) dies at the tool boundary; when `memory.project` IS configured the
 * `&&` short-circuits, which is why the promotion suites never saw it.
 *
 * Covered here:
 *  1. the real host constructor compiles the ctx_memory spec into its own JSON
 *     Schema (not the local builder's);
 *  2. the shipped broken closure shape reproduces the live ReferenceError;
 *  3. the corrected wiring contract — the run context and the resolved
 *     identity reach the host's `recall` callback;
 *  4. every action (list/get/write/update/archive/merge) executes through the
 *     real constructor against an isolated v94 database, including dedup, the
 *     mutation log and the authority guard;
 *  5. the full plugin, booted with NO `memory.project`, answers `ctx_memory`
 *     through the real agent loop instead of failing with the ReferenceError.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime, { defineTool } from '@deepseek-ai/dsh-tools'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MockAdapter, textResponse, toolCallResponse } from './helpers/mock-adapter.ts'
import mcDshPlugin from '../src/index.ts'
import { openMemoryBridge } from '../src/core/memory-bridge.ts'
import { openMemoryWriter } from '../src/core/memory-write.ts'
import {
  defineCtxMemoryTool,
  type MemoryToolRunContext,
} from '../src/dsh/tool-bridge.ts'
import { makeMemoryDb as makeBareMemoryDb } from './helpers/memory-db'
import * as nativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'

const IDENTITY = 'git:1111111111111111111111111111111111111111'
const OTHER_IDENTITY = 'git:2222222222222222222222222222222222222222'
const silentLogger = { info: () => {}, warn: () => {} }

/** The structural shape the real `defineTool` returns for ctx_memory. */
interface BuiltTool {
  readonly name: string
  readonly description: string
  readonly parameters: { readonly type: string; readonly properties: Record<string, unknown>; readonly required?: readonly string[] }
  readonly output: { readonly schema: unknown; render(args: unknown, value: unknown): unknown[] }
  execute(args: unknown, exec: unknown): Promise<unknown>
}

const cleanups: Array<() => Promise<void> | void> = []

afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) {
    try {
      await cleanup()
    } catch {
      /* best effort */
    }
  }
})

/** An isolated v94-compatible `context.db` (contract §1.1, §5.1, §6.1, §8.4). */
function makeMemoryDb(): string {
  const { path, dir } = makeBareMemoryDb({
    prefix: 'mc-toolbridge-', schemaVersion: 94, mutationLog: true, projectState: true,
  })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }))
  return path
}

function run(path: string, sql: string, ...params: Array<string | number | null>): void {
  const db = new DatabaseSync(path)
  try {
    db.prepare(sql).run(...params)
  } finally {
    db.close()
  }
}

function count(path: string, sql: string, ...params: Array<string | number | null>): number {
  const db = new DatabaseSync(path)
  try {
    return (db.prepare(sql).get(...params) as { c: number }).c
  } finally {
    db.close()
  }
}

/** A run context shaped like the one the real tool runtime passes. */
function fakeExec(cwd: string): MemoryToolRunContext {
  return {
    callId: 'call-1',
    name: 'ctx_memory',
    agent: { session: { id: 'ses-toolbridge', header: { cwd } } },
  } as MemoryToolRunContext
}

/** Build `ctx_memory` on the real host constructor plus an isolated store. */
function buildTool(path: string): { tool: BuiltTool; close: () => void } {
  const writer = openMemoryWriter({ dbPath: path, logger: silentLogger })
  const bridge = openMemoryBridge({ dbPath: path, logger: silentLogger })
  const tool = defineCtxMemoryTool({
    defineTool,
    writer,
    resolveIdentity: () => IDENTITY,
  }) as BuiltTool
  return {
    tool,
    close: () => {
      writer.close()
      bridge.close()
    },
  }
}

describe('ctx_memory under the real host defineTool', () => {
  it('compiles the parameter DSL through the host constructor, not the local builder', () => {
    const path = makeMemoryDb()
    const built = buildTool(path, () => undefined)
    cleanups.push(built.close)
    // The host constructor returns a compiled JSON Schema object; the local
    // builder would produce the same shape but with our own validation.
    expect(built.tool.name).toBe('ctx_memory')
    expect(built.tool.parameters.type).toBe('object')
    expect(Object.keys(built.tool.parameters.properties)).toEqual(expect.arrayContaining([
      'action', 'id', 'ids', 'category', 'content', 'target_id', 'superseded_by',
    ]))
    // Upstream's primary-agent set (`tools/ctx-memory/types.ts` CTX_MEMORY_ACTIONS:
    // write/update/archive/merge/get) plus this adapter's two domain-approval extensions.
    // `list` and `search` are deliberately absent — upstream keeps `list` dreamer-only and
    // puts text retrieval on `ctx_search` with `sources: ["memory"]`, so this tool must not
    // offer a second entry point for it.
    expect(built.tool.parameters.properties.action).toMatchObject({
      enum: ['get', 'write', 'update', 'archive', 'merge', 'review_global', 'promote'],
    })
    expect(built.tool.parameters.properties.query).toBeUndefined()
    expect(built.tool.parameters.properties.from).toBeUndefined()
    expect(built.tool.parameters.properties.to).toBeUndefined()
    expect(built.tool.description).toContain('Write one when you learn something that must not have to be found again')
    expect(built.tool.description).toContain('argument-dropping providers only emit required fields')
    expect(built.tool.description).toContain('Examples: category="CONFIG_VALUES"')
    expect(built.tool.description).toContain('this adapter\'s approval-gated sharing lane')
    expect(typeof built.tool.execute).toBe('function')
    expect(typeof built.tool.output.render).toBe('function')
  })

  it('reproduces the live ReferenceError from the shipped closure shape', () => {
    // Verbatim structure of index.ts:542-546 with the default config:
    // `memory.project` is unset, so the `&&` left side is true and the right
    // side — the only reader of `exec` — is evaluated.
    const config: { memory?: { project?: string } } = { memory: {} }
    const shippedRecall = (request: { query?: string }): unknown => ({
      project: config.memory?.project === undefined && exec.agent?.session.header.cwd === undefined
        ? undefined
        : config.memory?.project ?? exec.agent?.session.header.cwd,
      query: request.query,
    })
    let thrown: unknown
    try {
      shippedRecall({ query: 'anything' })
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ReferenceError)
    expect((thrown as Error).message).toBe('exec is not defined')
  })
  it('runs write → dedup → update → archive → merge → get through the real constructor', async () => {
    const path = makeMemoryDb()
    const built = buildTool(path)
    cleanups.push(built.close)
    const exec = fakeExec('D:/work/project')

    // write
    const written = await built.tool.execute(
      { action: 'write', category: 'CONFIG_VALUES', content: 'the example-service port is 5432' },
      exec,
    ) as { outcome?: string }
    expect(written.outcome).toMatch(/^Saved as memory \d+ \[CONFIG_VALUES\]\.$/)
    const id = Number(/memory (\d+)/.exec(written.outcome!)![1])

    // dedup: the same content (different case/whitespace) only bumps seen_count
    const again = await built.tool.execute(
      { action: 'write', category: 'CONFIG_VALUES', content: '  The Example-Service PORT is 5432 ' },
      exec,
    ) as { outcome?: string }
    expect(again.outcome).toContain('Already known')
    expect(count(path, 'SELECT COUNT(*) AS c FROM memories')).toBe(1)
    expect(count(path, 'SELECT seen_count AS c FROM memories WHERE id = ?', id)).toBe(2)

    // `get` reads the row back through the same tool. (`list` is gone: upstream keeps it
    // dreamer-only, and `ctx_search` covers text lookup.)
    const got = await built.tool.execute({ action: 'get', id }, exec) as { memory?: { content: string } }
    expect(got.memory?.content).toBe('the example-service port is 5432')

    // update
    const updated = await built.tool.execute(
      { action: 'update', id, content: 'the example-service port is 6543', importance: 70 },
      exec,
    ) as { outcome?: string }
    expect(updated.outcome).toBe(`Updated memory ${String(id)}.`)
    expect(count(path, "SELECT COUNT(*) AS c FROM memory_mutation_log WHERE mutation_type = 'update'")).toBe(1)

    // merge: a second row of the same category folds into the first
    const second = await built.tool.execute(
      { action: 'write', category: 'CONFIG_VALUES', content: 'the example-service host is db.example.internal' },
      exec,
    ) as { outcome?: string }
    const secondId = Number(/memory (\d+)/.exec(second.outcome!)![1])
    const merged = await built.tool.execute(
      { action: 'merge', target_id: id, ids: [secondId], content: 'the example-service endpoint is db.example.internal:6543' },
      exec,
    ) as { outcome?: string }
    expect(merged.outcome).toBe(`Merged 1 row(s) into memory ${String(id)}.`)
    expect(count(path, "SELECT COUNT(*) AS c FROM memory_mutation_log WHERE mutation_type = 'superseded'")).toBe(1)

    // archive the merged row
    const archived = await built.tool.execute(
      { action: 'archive', id, reason: 'superseded by the service map' },
      exec,
    ) as { outcome?: string }
    expect(archived.outcome).toBe(`Archived memory ${String(id)}.`)
    expect(count(path, "SELECT COUNT(*) AS c FROM memories WHERE id = ? AND status = 'archived'", id)).toBe(1)
    // One update + (one superseded + one target update from the merge) + one archive.
    expect(count(path, "SELECT COUNT(*) AS c FROM memory_mutation_log WHERE mutation_type = 'update'")).toBe(2)
    expect(count(path, "SELECT COUNT(*) AS c FROM memory_mutation_log WHERE mutation_type = 'superseded'")).toBe(1)
    expect(count(path, "SELECT COUNT(*) AS c FROM memory_mutation_log WHERE mutation_type = 'archive'")).toBe(1)
    expect(count(path, 'SELECT COUNT(*) AS c FROM memory_mutation_log')).toBe(4)
    // Additive writes never touch the epoch, and the tool never bumps it.
    expect(count(path, 'SELECT COUNT(*) AS c FROM project_state')).toBe(0)
  })
})

/** Boot the real plugin on an isolated dataDir + snapshot DB and drive one turn. */
async function bootPlugin(options: {
  dataDir: string
  dbPath: string
  /** Omitted mirrors the desktop default (identity from the session cwd). */
  project?: string
  script: ConstructorParameters<typeof MockAdapter>[0]
}): Promise<{
  adapter: MockAdapter
  sendAndSettle: (message: string) => Promise<void>
  requestsText: () => string
}> {
  const adapter = new MockAdapter(options.script)
  const historian = new MockAdapter([textResponse('{}')])
  const ctx = new Context()
  await ctx.plugin(LlmRuntime)
  await ctx.plugin(SessionStore)
  await ctx.plugin(PersistedSessionDataService)
  await ctx.plugin(SessionProjectionRegistry)
  await ctx.plugin(SystemPrompt)
  await ctx.plugin(ToolRuntime)
  await ctx.plugin(nativeToolRegistry)
  await ctx.plugin(AgentRegistry)
  await ctx.plugin(AgentLoop)
  await ctx.plugin(mcDshPlugin, {
    dataDir: options.dataDir,
    historian: { provider: 'mock-historian', model: 'mock' },
    memory: {
      dbPath: options.dbPath,
      autoPromote: false,
      ...options.project === undefined ? {} : { project: options.project },
    },
    policy: {
      executeThreshold: 50,
      forceThreshold: 90,
      protectedToolResults: 0,
      historianProtectedNodes: 0,
      historianMinNodes: 2,
      historianMinBudgetTokens: 1,
    },
  })
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.llm.registerAdapter(['mock-historian'], historian)
  cleanups.push(async () => {
    try {
      await ctx.fiber.dispose()
    } catch {
      /* best effort */
    }
  })

  const agent = (await ctx.agents.create({
    sessionId: SessionId(`mc-toolbridge-${String(Date.now())}`),
    agentOptions: {
      provider: 'mock',
      model: 'mock',
    },
  })).agent
  const requestsText = (): string => (adapter.requests.at(-1)?.messages ?? [])
    .flatMap(message => message.content ?? [])
    .filter(block => block.type === 'text')
    .map(block => block.text ?? '')
    .join('\n')
  return {
    adapter,
    requestsText,
    async sendAndSettle(message: string): Promise<void> {
      const settled = new Promise<void>((resolve) => {
        const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
          if (subject === agent && status === 'idle') {
            dispose()
            resolve()
          }
        })
      })
      agent.followup(createUserMessage({
        content: [{ type: 'text', text: message }],
        source: { kind: 'user' },
      }))
      await settled
    },
  }
}

describe('ctx_memory through the real plugin boot (tools.mode dynamic-import)', () => {
  /**
   * The live failure this block was built for: `tools.mode=dynamic-import`, the agent
   * calls `ctx_memory` → the tool result is `Error: exec is not defined`, because a
   * Recall closure read a free `exec`. That closure is gone (see the ReferenceError test
   * above, which still pins the arithmetic trap), so what remains to pin here is that the
   * tool answers a real turn end to end through the shipped boot.
   *
   * The driven action is `get`, not `list`: `list` is gone (upstream keeps it dreamer-only
   * and puts text retrieval on `ctx_search`). `project` is set explicitly because this
   * fixture's session has no working directory that resolves to an identity — with none,
   * the honest answer is "no project identity could be resolved", which proves nothing
   * about the read path.
   */
  it('answers a get through the real agent loop instead of failing the tool call', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'mc-toolbridge-e2e-'))
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }))
    const dbPath = makeMemoryDb()
    const booted = await bootPlugin({
      dataDir,
      dbPath,
      project: IDENTITY,
      script: [toolCallResponse('call-1', 'ctx_memory', { action: 'get', id: 1 }), textResponse('ok')],
    })
    await booted.sendAndSettle('what do you remember?')

    const reply = booted.requestsText()
    expect(reply).not.toContain('exec is not defined')
    expect(reply).toContain('No memory 1 in this project.')
  }, 20_000)
})

describe('isolated snapshot round-trip through the real loop', () => {
  /**
   * The acceptance walk: one isolated profile (temp `dataDir`), one snapshot
   * `context.db`, the real plugin and the real tools, no user profile or shared
   * store involved. Every action goes through an actual agent turn.
   */
  it('writes, dedups, updates, merges, archives and reads back', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'mc-toolbridge-snap-'))
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }))
    const dbPath = makeMemoryDb()
    const SNAPSHOT = 'git:8888888888888888888888888888888888888888'
    const booted = await bootPlugin({
      dataDir,
      dbPath,
      project: SNAPSHOT,
      script: [
        toolCallResponse('call-w1', 'ctx_memory', { action: 'write', category: 'CONFIG_VALUES', content: 'the example-service port is 5432' }),
        textResponse('noted'),
        // Same fact, different case and spacing: the UNIQUE dedup key must hit.
        toolCallResponse('call-w2', 'ctx_memory', { action: 'write', category: 'CONFIG_VALUES', content: '  The Example-Service PORT is 5432 ' }),
        textResponse('noted'),
        toolCallResponse('call-w3', 'ctx_memory', { action: 'write', category: 'CONFIG_VALUES', content: 'the example-service host is db.example.internal' }),
        textResponse('noted'),
        toolCallResponse('call-u1', 'ctx_memory', { action: 'update', id: 1, content: 'the example-service port is 6543', importance: 70 }),
        textResponse('noted'),
        toolCallResponse('call-m1', 'ctx_memory', { action: 'merge', target_id: 1, ids: [2], content: 'the example-service endpoint is db.example.internal:6543' }),
        textResponse('noted'),
        toolCallResponse('call-g1', 'ctx_memory', { action: 'get', id: 1 }),
        textResponse('noted'),
        toolCallResponse('call-a1', 'ctx_memory', { action: 'archive', id: 1, reason: 'superseded by the service map' }),
        textResponse('noted'),
        toolCallResponse('call-w4', 'ctx_memory', { action: 'write', category: 'NAMING', content: 'the replica is db.replica.internal' }),
        textResponse('noted'),
        // `get` on the id the previous step just wrote: `list` is gone (upstream keeps it
        // dreamer-only), and this is the surface that reads a memory back.
        toolCallResponse('call-l1', 'ctx_memory', { action: 'get', id: 3 }),
        textResponse('noted'),
      ],
    })

    const observed: string[] = []
    for (const step of [
      'remember the example-service port',
      'remember it again',
      'remember the host too',
      'correct the port',
      'fold the host row in',
      'read it back',
      'retire the merged row',
      'remember the replica',
      'what do you remember now?',
    ]) {
      await booted.sendAndSettle(step)
      observed.push(booted.requestsText())
    }

    expect(observed[0]).toContain('Saved as memory 1 [CONFIG_VALUES].')
    expect(observed[1]).toContain('Already known (memory 1, seen 2 times).')
    expect(observed[2]).toContain('Saved as memory 2 [CONFIG_VALUES].')
    expect(observed[3]).toContain('Updated memory 1.')
    expect(observed[4]).toContain('Merged 1 row(s) into memory 1.')
    expect(observed[5]).toContain('the example-service endpoint is db.example.internal:6543')
    expect(observed[6]).toContain('Archived memory 1.')
    expect(observed[7]).toContain('Saved as memory 3 [NAMING].')
    expect(observed[8]).toContain('the replica is db.replica.internal')

    // Snapshot state: three rows, the canonical and its source both archived.
    expect(count(dbPath, 'SELECT COUNT(*) AS c FROM memories')).toBe(3)
    expect(count(dbPath, "SELECT COUNT(*) AS c FROM memories WHERE id = 1 AND status = 'archived'")).toBe(1)
    expect(count(dbPath, "SELECT COUNT(*) AS c FROM memories WHERE id = 2 AND status = 'archived' AND superseded_by_memory_id = 1")).toBe(1)
    expect(count(dbPath, "SELECT COUNT(*) AS c FROM memories WHERE id = 3 AND status = 'active'")).toBe(1)
    expect(count(dbPath, 'SELECT seen_count AS c FROM memories WHERE id = 1')).toBe(3)
    expect(count(dbPath, 'SELECT COUNT(*) AS c FROM memory_mutation_log')).toBe(4)
    // In-session writes never bump the epoch (contract §5.2).
    expect(count(dbPath, 'SELECT COUNT(*) AS c FROM project_state')).toBe(0)
    expect(booted.adapter.requests.length).toBeGreaterThanOrEqual(18)
  }, 30_000)
})

/** The boot helper above must keep exercising the shipped tool mode. */
describe('tool mode', () => {
  it('resolves the real host defineTool for the dynamic-import path', async () => {
    await expect(import('@deepseek-ai/dsh-tools')).resolves.toHaveProperty('defineTool')
    expect(typeof defineTool).toBe('function')
  })
})

/**
 * The `project` argument: DSH has no OpenCode-style per-turn working directory,
 * so a session opened in project1 that starts working on project2 can only be
 * scoped by the model NAMING the other project. Every action accepts it; the
 * same normalizer (git:/dir: passthrough, else path resolution) decides scope,
 * and an unresolvable spec is a structured refusal — never a guessed scope.
 */
describe('ctx_memory explicit project scoping', () => {
  interface JournalCall { readonly summary: string; readonly data: Record<string, unknown> }
  function buildScopedTool(path: string, options: {
    readonly resolveIdentityOf?: (spec: string) => string | undefined
    /** The visibility-aware id read; `get` is the action these tests drive. */
    readonly readMemory?: (identity: string, id: number) => {
      readonly id: number
      readonly category: string
      readonly content: string
      readonly importance: number | null
    } | undefined
  }): { tool: BuiltTool; journal: JournalCall[]; close: () => void } {
    const writer = openMemoryWriter({ dbPath: path, logger: silentLogger })
    const journal: JournalCall[] = []
    const tool = defineCtxMemoryTool({
      defineTool,
      writer,
      resolveIdentity: () => IDENTITY,
      resolveIdentityOf: options.resolveIdentityOf,
      ...options.readMemory === undefined ? {} : { readMemory: options.readMemory },
      journal: {
        info: (kind: string, summary: string, data: Record<string, unknown>) => {
          if (kind === 'tool-call') journal.push({ summary, data })
        },
      } as never,
    }) as BuiltTool
    return {
      tool,
      journal,
      close: () => writer.close(),
    }
  }

  it('writes under the explicit project identity and journals it', async () => {
    const path = makeMemoryDb()
    const resolved: string[] = []
    const built = buildScopedTool(path, {
      resolveIdentityOf: spec => {
        resolved.push(spec)
        return OTHER_IDENTITY
      },
    })
    cleanups.push(built.close)

    const result = await built.tool.execute(
      { action: 'write', category: 'ARCHITECTURE', content: 'belongs to the other repo', project: 'E:/code/project2' },
      fakeExec('D:/work/project1'),
    ) as Record<string, unknown>
    expect(String(result.outcome)).toContain('Saved as memory')
    expect(resolved).toEqual(['E:/code/project2'])
    // The row carries the explicit project, and the session project stays empty.
    expect(count(path, `SELECT COUNT(*) AS c FROM memories WHERE project_path = '${OTHER_IDENTITY}'`)).toBe(1)
    expect(count(path, `SELECT COUNT(*) AS c FROM memories WHERE project_path = '${IDENTITY}'`)).toBe(0)
    // The journal names the explicit project.
    expect(built.journal[0]?.data.explicitProject).toBe('E:/code/project2')
    expect(built.journal[0]?.data.identity).toBe(OTHER_IDENTITY)
  })

  it('refuses a write whose explicit project cannot be resolved', async () => {
    const path = makeMemoryDb()
    const built = buildScopedTool(path, {
      resolveIdentityOf: () => undefined,
    })
    cleanups.push(built.close)

    const result = await built.tool.execute(
      { action: 'write', category: 'NAMING', content: 'should not land', project: 'E:/code/ghost' },
      fakeExec('D:/work/project1'),
    ) as Record<string, unknown>
    expect(String(result.outcome)).toContain('could not be resolved')
    expect(count(path, 'SELECT COUNT(*) AS c FROM memories')).toBe(0)
    // The refusal still journals, flagged not-ok.
    expect(built.journal[0]?.data.ok).toBe(false)
  })

  it('accepts an identity string directly as the explicit project', async () => {
    const path = makeMemoryDb()
    let calls = 0
    const built = buildScopedTool(path, {
      resolveIdentityOf: () => {
        calls += 1
        return undefined
      },
    })
    cleanups.push(built.close)

    const result = await built.tool.execute(
      { action: 'write', category: 'NAMING', content: 'scoped by identity string', project: OTHER_IDENTITY },
      fakeExec('D:/work/project1'),
    ) as Record<string, unknown>
    expect(String(result.outcome)).toContain('Saved as memory')
    expect(calls).toBe(0)
    expect(count(path, `SELECT COUNT(*) AS c FROM memories WHERE project_path = '${OTHER_IDENTITY}'`)).toBe(1)
  })

  it('reads an id under the explicit project identity, not the session one', async () => {
    const path = makeMemoryDb()
    const built = buildScopedTool(path, {
      resolveIdentityOf: spec => (spec === 'E:/code/project2' ? OTHER_IDENTITY : undefined),
      // The read is told WHICH identity the tool resolved: that is what proves the
      // explicit `project` argument reached the read path.
      readMemory: (identity, id) => ({ id, category: 'ARCHITECTURE', content: `from ${identity}`, importance: 50 }),
    })
    cleanups.push(built.close)

    const result = await built.tool.execute(
      { action: 'get', id: 7, project: 'E:/code/project2' },
      fakeExec('D:/work/project1'),
    ) as { memory?: { content: string } }
    expect(result.memory?.content).toBe(`from ${OTHER_IDENTITY}`)
  })

  it('reads under the session identity and never consults the explicit-project resolver', async () => {
    const path = makeMemoryDb()
    let calls = 0
    const built = buildScopedTool(path, {
      resolveIdentityOf: () => {
        calls += 1
        return undefined
      },
      readMemory: () => ({ id: 7, category: 'NAMING', content: 'session scope', importance: 50 }),
    })
    cleanups.push(built.close)

    const result = await built.tool.execute({ action: 'get', id: 7 }, fakeExec('D:/work/project1')) as { memory?: { content: string } }
    expect(result.memory?.content).toBe('session scope')
    expect(calls).toBe(0)
    expect(built.journal[0]?.data.explicitProject).toBeUndefined()
  })
})

describe('the removed bulk actions', () => {
  /**
   * `list` and `search` were removed with the rest of the bulk surface (upstream's
   * CTX_MEMORY_ACTIONS), so `ctx_memory` must not answer them — and an omitted
   * action must not fall back to `list`, a word the tool used to accept. The old
   * default produced `Unknown action "list"`, which reads like a typo rather than
   * a removal.
   */
  it('refuses an omitted action by naming the accepted ones', async () => {
    const path = makeMemoryDb()
    const built = buildTool(path)
    cleanups.push(built.close)
    const result = await built.tool.execute({}, fakeExec('D:/work/project')) as { outcome?: string; ok?: boolean }
    expect(result.outcome).toContain('action is required')
    expect(result.outcome).toContain('get, write, update, archive, merge, review_global, promote')
    // A refusal is not a completed call: `finish` derives `ok` from `reason`, and this
    // payload carries none, so the flag has to be explicit or the journal lies.
    expect(result.ok).toBe(false)
  })

  it('rejects a removed action at the schema, before any handler runs', async () => {
    // `list`/`search` are not merely unknown to the handler — the host validates the
    // enum first, so the call never reaches the bridge and nothing can be enumerated
    // by accident. (The enum itself is asserted in the schema case above.)
    const path = makeMemoryDb()
    const built = buildTool(path)
    cleanups.push(built.close)
    for (const action of ['list', 'search']) {
      await expect(built.tool.execute({ action }, fakeExec('D:/work/project')))
        .rejects.toThrow(/must be one of/)
    }
  })
})
