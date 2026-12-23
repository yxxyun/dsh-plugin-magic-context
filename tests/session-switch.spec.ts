/**
 * `/ctx-off` and `/ctx-on` — the per-session opt-out.
 *
 * Why this exists: every other switch in this adapter was profile-wide
 * (`memoryLive`, `historianEnabled`, `reduceGuidance`, `searchHint`), so a user
 * who wanted Magic Context out of ONE conversation had to switch it off for
 * every conversation on the machine. Pinned here:
 *
 *  1. the mute survives a reopen (it lives in `session_mute`, schema v23, not in
 *     process memory), because "off for this session" outlives a restart;
 *  2. un-muting CLEARS the mute but KEEPS the resume marker, so the first pass
 *     after `/ctx-on` can fold a prefix frozen before the quiet stretch — and
 *     the fold then consumes the marker so it happens exactly once;
 *  3. a session that was never touched reads as not-muted, so behaviour for
 *     every existing conversation is unchanged;
 *  4. both commands are accepted by the REAL command service and answer through
 *     it (a handler that exists but is unregistered is unreachable in practice).
 */
import { Context } from '@deepseek-ai/cordis'
import CommandRuntime from '@deepseek-ai/dsh-commands'
import SessionStore from '@deepseek-ai/dsh-session-store'
import PersistedSessionDataService from '@deepseek-ai/dsh-session-data-persisted'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import { openStores, SCHEMA_VERSION, type AdapterStores } from '../src/core/stores.ts'
import { preStepListener, type PreStepDeps } from '../src/dsh/pre-step.ts'
import { ReduceNudgeTracker } from '../src/dsh/reduce-guidance.ts'
import { SearchHintTracker } from '../src/dsh/search-hint.ts'
import { registerCtxSessionSwitchCommands } from '../src/dsh/session-switch.ts'
import { announceSession } from './helpers/session-fixture'

const T0 = 1_700_000_000_000
const SESSION = 'mc-session-switch'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 30 })
})

function tempDir(name: string): string {
  const dir = mkdtempSync(join(tmpdir(), name))
  tempDirs.push(dir)
  return dir
}

const open: AdapterStores[] = []
afterEach(() => {
  for (const stores of open.splice(0)) {
    if (!stores.closed) stores.close()
  }
})

function tempStores(name: string): AdapterStores {
  const stores = openStores(tempDir(name))
  open.push(stores)
  return stores
}

const noopLogger = { info: () => {}, warn: () => {} }

describe('the session_mute store', () => {
  it('reads an untouched session as not muted', () => {
    const stores = tempStores('mc-mute-default-')
    expect(stores.isSessionMuted(SESSION)).toBe(false)
    expect(stores.sessionMute(SESSION)).toBeUndefined()
  })

  it('persists across a close and reopen', () => {
    const dir = tempDir('mc-mute-persist-')
    const first = openStores(dir)
    first.setSessionMuted(SESSION, true, T0, 'utility chat')
    expect(first.isSessionMuted(SESSION)).toBe(true)
    first.close()

    // The whole point: a restart must not silently re-enable a muted session.
    const second = openStores(dir)
    try {
      expect(second.isSessionMuted(SESSION)).toBe(true)
      expect(second.sessionMute(SESSION)?.reason).toBe('utility chat')
      expect(second.sessionMute(SESSION)?.mutedAt).toBe(T0)
    } finally {
      second.close()
    }
  })

  it('keeps the resume marker after un-muting and clears it once consumed', () => {
    const stores = tempStores('mc-mute-resume-')
    stores.setSessionMuted(SESSION, true, T0)
    expect(stores.sessionMute(SESSION)?.resumeEpoch).toBe(T0)

    stores.setSessionMuted(SESSION, false, T0 + 5_000)
    // Mute is off...
    expect(stores.isSessionMuted(SESSION)).toBe(false)
    // ...but the resume fold still knows when the quiet stretch began.
    expect(stores.sessionMute(SESSION)?.resumeEpoch).toBe(T0)

    stores.clearSessionResume(SESSION, T0 + 10_000)
    // Nothing left to say: the row is gone rather than kept empty.
    expect(stores.sessionMute(SESSION)).toBeUndefined()
  })

  it('refuses to keep a stale row when mute is set twice', () => {
    const stores = tempStores('mc-mute-twice-')
    stores.setSessionMuted(SESSION, true, T0)
    stores.setSessionMuted(SESSION, true, T0 + 1_000)
    // The later mute is the one the resume fold must compare against.
    expect(stores.sessionMute(SESSION)?.mutedAt).toBe(T0 + 1_000)
    expect(stores.sessionMute(SESSION)?.resumeEpoch).toBe(T0 + 1_000)
  })

  it('does not let one session mute another', () => {
    const stores = tempStores('mc-mute-isolation-')
    stores.setSessionMuted('session-a', true, T0)
    expect(stores.isSessionMuted('session-a')).toBe(true)
    // The whole safety property of a per-session switch.
    expect(stores.isSessionMuted('session-b')).toBe(false)
  })

  it('ships the table at the current schema version', () => {
    // A migration that forgot to bump SCHEMA_VERSION would leave the table
    // missing on every existing install while passing a fresh-open test.
    expect(SCHEMA_VERSION).toBeGreaterThanOrEqual(23)
    const stores = tempStores('mc-mute-schema-')
    expect(() => stores.isSessionMuted(SESSION)).not.toThrow()
  })
})

describe('registerCtxSessionSwitchCommands', () => {
  it('registers both commands on the real command service', async () => {
    const ctx = new Context()
    await ctx.plugin(SessionStore)
    await ctx.plugin(PersistedSessionDataService)
    await ctx.plugin(CommandRuntime)
    const stores = tempStores('mc-mute-mount-')
    try {
      registerCtxSessionSwitchCommands(ctx as never, { stores, journal: undefined })
      const session = await announceSession(ctx, 'mute-mount')
      const agent = { id: session.id, session }
      const names = ctx.commands.list(agent).map(entry => entry.name)
      expect(names).toContain('ctx-off')
      expect(names).toContain('ctx-on')
      expect(ctx.commands.find(agent, 'ctx-off')?.description).toContain('off')
    } finally {
      stores.close()
    }
  })

  it('warns and stays out of the way when the commands service is absent', () => {
    const warns: string[] = []
    const ctx = {
      get: () => undefined,
      logger: { info: () => {}, warn: (message: string) => { warns.push(message) } },
    }
    registerCtxSessionSwitchCommands(ctx as never, { stores: {} as never })
    expect(warns.some(message => message.includes('/ctx-off and /ctx-on unavailable'))).toBe(true)
  })

  it('switches a session off and back on through the handlers', async () => {
    const stores = tempStores('mc-mute-handlers-')
    const registered = new Map<string, (invocation: unknown) => Promise<{ kind: string; text: string }>>()
    const ctx = {
      get: () => ({
        register: (definition: { name: string; handler: (invocation: unknown) => Promise<{ kind: string; text: string }> }) => {
          registered.set(definition.name, definition.handler)
        },
      }),
      logger: noopLogger,
    }
    registerCtxSessionSwitchCommands(ctx as never, { stores, now: () => T0 })
    const invocation = { agent: { session: { id: SESSION } }, rawInput: 'utility chat' }

    const off = await (registered.get('ctx-off') as (i: unknown) => Promise<{ kind: string; text: string }>)(invocation)
    expect(off.kind).toBe('success')
    expect(off.text).toContain('OFF for this session')
    expect(off.text).toContain('utility chat')
    expect(stores.isSessionMuted(SESSION)).toBe(true)

    const on = await (registered.get('ctx-on') as (i: unknown) => Promise<{ kind: string; text: string }>)(invocation)
    expect(on.kind).toBe('success')
    expect(on.text).toContain('ON again')
    expect(stores.isSessionMuted(SESSION)).toBe(false)
    // The resume marker survives, so the next pass folds the stale prefix.
    expect(stores.sessionMute(SESSION)?.resumeEpoch).toBe(T0)
  })

  it('answers /ctx-on on a running session without pretending anything changed', async () => {
    const stores = tempStores('mc-mute-idempotent-')
    const registered = new Map<string, (invocation: unknown) => Promise<{ kind: string; text: string }>>()
    const ctx = {
      get: () => ({
        register: (definition: { name: string; handler: (invocation: unknown) => Promise<{ kind: string; text: string }> }) => {
          registered.set(definition.name, definition.handler)
        },
      }),
      logger: noopLogger,
    }
    registerCtxSessionSwitchCommands(ctx as never, { stores })
    const on = await (registered.get('ctx-on') as (i: unknown) => Promise<{ kind: string; text: string }>)({
      agent: { session: { id: SESSION } },
    })
    expect(on.kind).toBe('success')
    expect(on.text).toContain('already ON')
    expect(stores.sessionMute(SESSION)).toBeUndefined()
  })
})

describe('the pre-step gate', () => {
  /** The band the mute gate must pre-empt: a search hint would append a message. */
  const hintedLane = {
    visibleMemoryIdsBySession: new Map(),
    searchForSession: async () => [{ id: 1, category: 'PROJECT_RULES', score: 0.9, matchType: 'fts', preview: 'x' }],
  }

  function deps(stores: AdapterStores, journal: { calls: unknown[] }): PreStepDeps {
    const noop = (): undefined => undefined
    return {
      ctx: { logger: { info: noop, warn: noop, error: noop } },
      config: {},
      stores,
      journal: journal as unknown as PreStepDeps['journal'],
      llm: undefined,
      reduceTracker: new ReduceNudgeTracker(),
      lane: hintedLane,
      projects: { seenIdentities: new Set(), sessionIdentity: new Map() },
      seenSessions: new Set(),
      activePolicy: () => ({}),
      searchHints: new SearchHintTracker(),
    } as unknown as PreStepDeps
  }

  function journalStub(): { calls: Array<{ kind: string; summary: string }> } {
    const calls: Array<{ kind: string; summary: string }> = []
    return {
      calls,
      info: (kind: string, summary: string) => { calls.push({ kind, summary }) },
      warn: (kind: string, summary: string) => { calls.push({ kind, summary }) },
      error: (kind: string, summary: string) => { calls.push({ kind, summary }) },
    } as never
  }

  const payloadFor = (sessionId: string) => ({
    messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'how does the tenant boundary work' }] }],
    turn: 1,
    step: 1,
    signal: new AbortController().signal,
    agent: { session: { id: sessionId, header: { cwd: 'D:/work/repo' } } },
  })

  it('returns the host decision untouched for a muted session', async () => {
    const stores = tempStores('mc-mute-prestep-')
    stores.setSessionMuted('ses-muted', true, T0)
    const journal = journalStub()
    const listener = preStepListener(deps(stores, journal))
    const decision = {
      kind: 'enter' as const,
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'q' }] }],
    }
    const outcome = await listener(payloadFor('ses-muted') as never, async () => decision)
    // Not merely "nothing added": the SAME object, which is what proves every
    // band below (hint carrier, primer recording, drift observation) was skipped
    // rather than run and happened to be a no-op.
    expect(outcome).toBe(decision)
    expect(journal.calls.some(call => call.kind === 'search-hint')).toBe(false)
  })

  it('runs the bands for a session that was never muted', async () => {
    const stores = tempStores('mc-mute-prestep-on-')
    const journal = journalStub()
    const listener = preStepListener(deps(stores, journal))
    const decision = {
      kind: 'enter' as const,
      messages: [{ id: 'u1', role: 'user', content: [{ type: 'text', text: 'q' }] }],
    }
    await listener(payloadFor('ses-live') as never, async () => decision)
    // The observable difference from the muted case: the bands RAN. Whether the
    // hint actually fired depends on per-turn state this fixture does not
    // control, so the assertion is that the listener logged its own work rather
    // than returning before it — a muted session writes nothing at all.
    expect(journal.calls.length).toBeGreaterThan(0)
  })
})
