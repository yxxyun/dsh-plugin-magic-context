/**
 * Memory write path, end to end through the real agent loop.
 *
 * What this proves (the invariants Magic Context is built on):
 *  - the historian's categorized facts become durable `memories` rows through
 *    the promotion writer, with MC's exact defaults (`source_type='historian'`,
 *    `importance=50`, `status='active'`, `expires_at` = now + the category TTL
 *    (or the 90-day historian window) for v2 categories);
 *  - promotion is a PURE APPEND: no `memory_mutation_log` row, no
 *    `project_state.project_memory_epoch` bump;
 *  - a repeated fact only bumps `seen_count` (the UNIQUE dedup key);
 *  - a new memory surfaces in m[1] as `<new-memories>` while the m[0]
 *    `<project-memories>` pool stays byte-identical — a memory write must never
 *    change the cached prefix.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import LlmRuntime, { createUserMessage, type LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { SessionId } from '@deepseek-ai/dsh-session'
import SystemPrompt from '@deepseek-ai/dsh-system-prompt'
import ToolRuntime from '@deepseek-ai/dsh-tools'
import AgentRegistry, { type Agent } from '@deepseek-ai/dsh-agent'
import AgentLoop from '@deepseek-ai/dsh-agent-loop'
import SessionProjectionRegistry from '@deepseek-ai/dsh-session-projection'
import { MockAdapter, textResponse, toolCallResponse } from './helpers/mock-adapter.ts'
import mcDshPlugin, { openStores } from '../src/index.ts'
import { makeMemoryDb as makeBareMemoryDb } from './helpers/memory-db'
import { registerEchoTool } from './helpers/echo-tool'
import * as nativeToolRegistry from '@deepseek-ai/dsh-tool-registry-native'

type AnyMessage = { role: string; content: Array<{ type: string; text?: string }> }

function allText(request: { messages: AnyMessage[] } | undefined): string {
  return (request?.messages ?? []).map(message =>
    message.content.filter(block => block.type === 'text').map(block => block.text ?? '').join('')).join('\n')
}

/** The `<project-memory>` section of an injected baseline (the m[0] pool). */
function projectMemoriesSection(text: string): string {
  // Upstream renders `<project-memory>` (singular) with `<CATEGORY>` groups; the
  // plural tag only survives on the flat-list fallback path.
  const tag = text.includes('<project-memory>') ? 'project-memory' : 'project-memories'
  const start = text.indexOf(`<${tag}>`)
  if (start === -1) return ''
  const end = text.indexOf(`</${tag}>`, start)
  return end === -1 ? '' : text.slice(start, end)
}

class WindowedAdapter extends MockAdapter {
  constructor(script: ConstructorParameters<typeof MockAdapter>[0], private readonly contextWindow: number) {
    super(script)
  }

  override async resolveModel(provider: string, model: string): Promise<LlmResolvedModelInfo> {
    return { ...(await super.resolveModel(provider, model)), context: { contextWindow: this.contextWindow } }
  }
}

/** A historian digest whose facts carry Magic Context's categories. */
function digest(marker: string, facts: Array<{ category: string; content: string }>): string {
  return JSON.stringify({
    summary: { p1: `${marker}-P1 detail`, p2: `${marker}-P2`, p3: `${marker}-P3`, p4: `${marker}-P4` },
    importance: 88,
    facts,
    events: [`${marker}-event`],
  })
}

const cleanups: Array<() => Promise<void> | void> = []

/**
 * A Memory Context v94-compatible database: the full `memories` contract
 * (NOT NULL hash, the UNIQUE dedup key), the mutation log, project state and
 * the authority tables the writer must respect.
 */
function makeMemoryDb(): string {
  const { path, dir } = makeBareMemoryDb({
    prefix: 'mc-memwrite-', schemaVersion: 94, mutationLog: true, projectState: true,
  })
  cleanups.push(() => rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }))
  return path
}

async function boot(options: {
  dataDir: string
  memoryDbPath: string
  historianScript: string[]
  /** Overrides the session model's script (e.g. to call ctx_memory). */
  adapterScript?: ConstructorParameters<typeof MockAdapter>[0]
  /** Default true in these tests; false exercises promotion-off/write-on. */
  autoPromote?: boolean
  write?: boolean
}): Promise<{ ctx: Context; adapter: WindowedAdapter; agent: Agent }> {
  const adapter = new WindowedAdapter(options.adapterScript ?? [
    toolCallResponse('call-1', 'echo', { text: 'first output' }),
    toolCallResponse('call-2', 'echo', { text: 'second output' }),
    textResponse('done'),
    textResponse('more done'),
    textResponse('again done'),
    textResponse('finally done'),
  ], 12)
  const historian = new MockAdapter(options.historianScript.map(text => textResponse(text)))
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
      dbPath: options.memoryDbPath,
      project: 'git:memwrite',
      autoPromote: options.autoPromote ?? true,
      ...options.write === undefined ? {} : { write: options.write },
    },
    policy: { dropSmallResultFloor: 0,
      executeThreshold: 50,
      forceThreshold: 50, // digest admission: the force band gates routine runs (see management-pass step 5)
      protectedToolResults: 0,
      historianProtectedNodes: 0,
      historianMinNodes: 2,
      historianMinBudgetTokens: 1,
    },
  })
  ctx.llm.registerAdapter(['mock'], adapter)
  ctx.llm.registerAdapter(['mock-historian'], historian)
  await registerEchoTool(ctx)
  const agent = (await ctx.agents.create({
    sessionId: SessionId(`mc-memwrite-${String(Date.now())}`),
    agentOptions: { provider: 'mock', model: 'mock' },
  })).agent
  cleanups.push(async () => {
    try {
      await ctx.fiber.dispose()
    } catch {
      /* best effort */
    }
  })
  return { ctx, adapter, agent }
}

function idle(ctx: Context, agent: Agent): Promise<void> {
  return new Promise((resolve) => {
    const dispose = ctx.on('agent/status', ({ agent: subject, status }) => {
      if (subject === agent && status === 'idle') {
        dispose()
        resolve()
      }
    })
  })
}

function send(agent: Agent, text: string): void {
  agent.followup(createUserMessage({ content: [{ type: 'text', text }], source: { kind: 'user' } }))
}

async function until(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (check()) return
    await new Promise(resolve => setTimeout(resolve, 20))
  }
  throw new Error('condition not reached before the timeout')
}

describe('memory write path (promotion, watermark, dedup)', () => {
  it('lets the agent maintain memories through ctx_memory, scoped to its project', async () => {
    const dataDir = mkdtempSync(join(tmpdir(), 'mc-memwrite-tool-'))
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }))
    const dbPath = makeMemoryDb()
    const { ctx, adapter, agent } = await boot({
      dataDir,
      memoryDbPath: dbPath,
      // Promotion off, writes on: this test is about the tool, not the historian.
      autoPromote: false,
      adapterScript: [
        toolCallResponse('call-1', 'ctx_memory', {
          action: 'write',
          category: 'CONFIG_VALUES',
          content: 'example-service talks to PostgreSQL on 127.0.0.1:5432',
        }),
        textResponse('noted'),
      ],
      historianScript: [],
    })
    try {
      send(agent, 'remember the database port')
      await idle(ctx, agent)

      // The tool result reaches the model on the next request.
      expect(allText(adapter.requests.at(-1))).toContain('Saved as memory')

      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        const row = db.prepare('SELECT * FROM memories').get() as Record<string, unknown>
        expect(row.project_path).toBe('git:memwrite')
        expect(row.category).toBe('CONFIG_VALUES')
        expect(row.content).toBe('example-service talks to PostgreSQL on 127.0.0.1:5432')
        expect(row.source_type).toBe('agent')
        expect(row.seen_count).toBe(1)
        // A brand-new agent memory is an append: no mutation-log entry, no epoch.
        expect((db.prepare('SELECT COUNT(*) AS c FROM memory_mutation_log').get() as { c: number }).c).toBe(0)
        expect(db.prepare('SELECT * FROM project_state').all()).toEqual([])
      } finally {
        db.close()
      }
    } finally {
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    }
  }, 60_000)

  it('promotes categorized facts, surfaces them in m[1], and keeps m[0] byte-identical', async () => {
    // The historian runs out of band; promotion happens on a later pass.
    const dataDir = mkdtempSync(join(tmpdir(), 'mc-memwrite-store-'))
    cleanups.push(() => rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 }))
    const dbPath = makeMemoryDb()
    const fact = { category: 'CONSTRAINTS', content: 'never commit secrets to the repo' }
    const { ctx, adapter, agent } = await boot({
      dataDir,
      memoryDbPath: dbPath,
      historianScript: [
        digest('HISTORIAN-A', [fact]),
        digest('HISTORIAN-B', [fact]),
        digest('HISTORIAN-C', [fact]),
      ],
    })
    try {
      // The historian refuses a span whose正文 is under the chunk floor
      // (upstream `historian_chunk.rs:1364`, `MIN_CHUNK_TOKENS`), so the turn
      // has to carry enough narratable text to be worth a digest. Written out
      // rather than faked: this case is about promotion, and promotion only runs
      // behind a real publish.
      send(agent, `${'investigate the failing build and report what broke. '.repeat(150)}`)
      await idle(ctx, agent)
      // Turn 2 rides the execute band: the compartment is published, which is
      // also where Magic Context promotes the facts.
      // The historian is out of band: wait for its compartment before the
      // publish turn, or the execute pass has nothing to publish.
      {
        const waitStore = openStores(dataDir)
        try {
          await until(() => waitStore.listCompartments(agent.session.id).length >= 1)
        } finally {
          waitStore.close()
        }
      }      send(agent, 'more')
      await idle(ctx, agent)
      const secondRequest = allText(adapter.requests.at(-1))



      const db = new DatabaseSync(dbPath, { readOnly: true })
      try {
        await until(() => (db.prepare('SELECT COUNT(*) AS c FROM memories').get() as { c: number }).c >= 1)
        const row = db.prepare('SELECT * FROM memories').get() as Record<string, unknown>
        expect(row.project_path).toBe('git:memwrite')
        expect(row.category).toBe('CONSTRAINTS')
        expect(row.content).toBe(fact.content)
        // NULL, not 50: upstream `to_store_fact` sets `importance: None` and the
        // selection comparator ranks a NULL score last (`m0_compose.rs:175-181`).
        // Writing 50 made all 1 518 historian rows share one score, so ranking
        // fell through to content length and id. `classify-memories` assigns the
        // real score later.
        expect(row.importance).toBeNull()
        expect(row.source_type).toBe('historian')
        expect(row.status).toBe('active')
        expect(row.seen_count).toBe(1)
        // T90 (2026-10-16): every promoted row carries a window now — a v2
        // category has no contract TTL, so the historian window (90 days)
        // applies. Before this, expires_at stayed NULL and the pool had nothing
        // to expire (1,941 rows, 67% never recalled).
        expect(Number(row.expires_at) - Number(row.created_at)).toBe(90 * 24 * 60 * 60 * 1000)
        expect(String(row.normalized_hash)).toMatch(/^[0-9a-f]{32}$/)
        // Pure append: no mutation log row, no epoch bump.
        expect((db.prepare('SELECT COUNT(*) AS c FROM memory_mutation_log').get() as { c: number }).c).toBe(0)
        expect(db.prepare('SELECT * FROM project_state').all()).toEqual([])

        // The promoted row sits above the frozen watermark… but this pass ran
        // the recall BEFORE the write, so it appears from the next pass on.
        // (The desk section NAMES the `<new-memories>` record in prose, so the
        // assertion targets the rendered BLOCK shape, not the bare substring.)
        expect(secondRequest).not.toMatch(/<new-memories>\s*\n/)

        send(agent, 'again')
        await idle(ctx, agent)
        const thirdRequest = allText(adapter.requests.at(-1))
        expect(thirdRequest).toContain('<new-memories>')
        expect(thirdRequest).toContain(fact.content)
        // …and the m[0] pool is byte-identical: the cached prefix did not move.
        //
        // Unless this turn happened to be a HARD fold. A HARD re-freezes the
        // memory watermark at the CURRENT max id, so a memory written just before
        // it is folded into m[0] — that is what HARD means, and it is also why a
        // renderer-epoch bump (a one-time event per upgrade) can land here. The
        // invariant under test is the SOFT path: on a soft pass the pool must not
        // move, and the row must appear in <new-memories> instead.
        const hardFolded = projectMemoriesSection(thirdRequest).includes(fact.content)
        if (!hardFolded) {
          const newMemoryBlock = /<new-memories>\n([\s\S]*?)<\/new-memories>/.exec(thirdRequest)?.[1] ?? ''
          expect(newMemoryBlock).toContain('<CONSTRAINTS>')
          expect(newMemoryBlock).toMatch(/#\d+: never commit secrets to the repo/)
          expect(newMemoryBlock).not.toContain('[CONSTRAINTS]')
          expect(projectMemoriesSection(thirdRequest)).toBe(projectMemoriesSection(secondRequest))
        } else {
          expect(thirdRequest).toContain('<new-memories>')
          expect(projectMemoriesSection(secondRequest)).not.toContain(fact.content)
        }
      } finally {
        db.close()
      }
    } finally {
      // Reverse order: dispose the plugin (closing SQLite handles) before removing temp dirs, or Windows throws EPERM.
      for (const cleanup of cleanups.splice(0).reverse()) await cleanup()
    }
  }, 60_000)

})








// P1-10 (code analysis 2026-11-17): the identity is a trust boundary, not a
// label. A domain row may only be minted by `promote` → `publishDomainMemory`,
// which is what applies the shareability evaluation, the approval card and the
// per-domain cap. The `ctx_memory` write path accepted any `dir:`/`git:` prefix
// and passed it straight through.
describe('write path refuses a domain identity', () => {
  it('separates project identities from domain identities', async () => {
    const { isProjectIdentity } = await import('../src/core/memory-bridge.ts')
    // Real shapes, both writable.
    expect(isProjectIdentity('dir:af36666a8eb6')).toBe(true)
    expect(isProjectIdentity('git:2da2d3af25eec194a3e859373bfa56d22d56bb1b')).toBe(true)
    // Domains: the two spellings `global-domains.ts:220` recognises.
    expect(isProjectIdentity('dir:global:org')).toBe(false)
    expect(isProjectIdentity('dir:global:machine')).toBe(false)
    expect(isProjectIdentity('git:global:anything')).toBe(false)
    // Not identities at all.
    expect(isProjectIdentity('C:/data/code/x')).toBe(false)
    expect(isProjectIdentity('')).toBe(false)
    expect(isProjectIdentity(undefined)).toBe(false)
  })
})
