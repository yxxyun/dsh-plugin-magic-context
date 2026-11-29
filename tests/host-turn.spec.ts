/**
 * The host-driven turn, against a fake host.
 *
 * This file exists because the hand-written loop in `tool-loop.ts` could not be made to
 * work: six contract corrections, and the follow-up request was still rejected
 * (`finish=error`, 2026-11-30 02:04). The host's loop owns the request shape, so it cannot
 * disagree with it — these tests pin the three calls that reach it and the way its answer
 * is read back.
 */
import { describe, expect, it } from 'vitest'
import { runHostTurn, type HostAgentLoop } from '../src/dsh/host-turn.ts'

const ALLOW = ['read', 'glob']

/** A host loop that records what it was asked to do. */
function fakeHost(options: {
  onRestrict?: (allow: readonly string[]) => void
  onFollowup?: (message: unknown) => void
  events?: readonly { type?: unknown }[]
  failCreate?: Error
  failFollowup?: Error
} = {}) {
  const calls: string[] = []
  const loop: HostAgentLoop = {
    async createAgent(_owner, input) {
      calls.push(`create:${input.sessionId}`)
      if (options.failCreate !== undefined) throw options.failCreate
      const events = options.events ?? [
        { type: 'user/message' },
        { type: 'assistant/message', message: { content: [{ type: 'text', text: 'the verdict' }] } },
      ]
      return {
        agent: {
          session: { events },
          ctx: {
            tools: {
              restrict: (filter) => {
                calls.push(`restrict:${filter.allow.join(',')}`)
                options.onRestrict?.(filter.allow)
                return () => {}
              },
            },
          },
          activityDone: Promise.resolve(),
          followup(message: unknown) {
            calls.push('followup')
            if (options.failFollowup !== undefined) throw options.failFollowup
            options.onFollowup?.(message)
          },
        },
        dispose: () => { calls.push('dispose') },
      }
    },
  }
  return { loop, calls }
}

describe('a host-driven turn', () => {
  it('creates, restricts, wakes, and reads the answer back', async () => {
    const host = fakeHost()
    const result = await runHostTurn({ agentLoop: host.loop, ownerCtx: {} }, {
      prompt: 'decide the verdicts', allowTools: ALLOW, timeoutMs: 1_000,
    })
    expect(result.text).toBe('the verdict')
    // Order matters: the restriction must be in place BEFORE the turn is woken.
    expect(host.calls.slice(0, 3)).toEqual([
      `create:${result.report.sessionId}`, 'restrict:read,glob', 'followup',
    ])
    expect(host.calls.at(-1)).toBe('dispose')
    expect(result.report.assistantMessages).toBe(1)
  })

  it('sends the prompt as text parts', async () => {
    let seen: unknown
    const host = fakeHost({ onFollowup: (message) => { seen = message } })
    await runHostTurn({ agentLoop: host.loop, ownerCtx: {} }, {
      prompt: 'decide the verdicts', allowTools: ALLOW, timeoutMs: 1_000,
    })
    expect(seen).toEqual({
      role: 'user',
      content: [{ type: 'text', text: 'decide the verdicts' }],
    })
  })

  it('keeps going when the filter cannot apply, and says the child is unrestricted', async () => {
    // `restrict()` only masks GLOBAL tools. The filesystem tools are registered in the
    // agent's own layer, so the refusal is expected for exactly the names this lane wants:
    // measured 2026-11-30 02:26, the host listed every global tool and none of the six.
    // Failing the turn over it would block the lane for a check that cannot pass.
    const loop: HostAgentLoop = {
      async createAgent() {
        return {
          agent: {
            session: {
              events: [
                { type: 'assistant/message', message: { content: [{ type: 'text', text: 'read the file' }] } },
              ],
            },
            ctx: {
              tools: {
                restrict: () => {
                  throw new Error('tools.restrict() names unknown global tools "read"')
                },
              },
            },
            activityDone: Promise.resolve(),
            followup: () => {},
          },
          dispose: () => {},
        }
      },
    }
    const result = await runHostTurn({ agentLoop: loop, ownerCtx: {} }, {
      prompt: 'x', allowTools: ALLOW, timeoutMs: 1_000,
    })
    // The turn still ran.
    expect(result.text).toBe('read the file')
    expect(result.report.stages).toContain('restrict-not-applicable')
    // And the report does not claim a guarantee it could not provide.
    expect(result.report.restricted).toBe(false)
    expect(result.report.restrictionError).toContain('unknown global tools')
    expect(result.report.error).toBeUndefined()
  })

  it('reports the filter as applied when it works', async () => {
    const host = fakeHost()
    const result = await runHostTurn({ agentLoop: host.loop, ownerCtx: {} }, {
      prompt: 'x', allowTools: ALLOW, timeoutMs: 1_000,
    })
    expect(result.report.restricted).toBe(true)
    expect(result.report.allowedTools).toEqual(ALLOW)
  })

  it('names the stage that failed', async () => {
    const host = fakeHost({ failCreate: new Error('sessions are not configured') })
    const result = await runHostTurn({ agentLoop: host.loop, ownerCtx: {} }, {
      prompt: 'x', allowTools: ALLOW, timeoutMs: 1_000,
    })
    expect(result.text).toBe('')
    expect(result.report.error).toBe('createAgent: Error: sessions are not configured')
    // Nothing was created, so nothing may be disposed.
    expect(host.calls).toEqual([expect.stringMatching(/^create:dream-turn-/)])
  })

  it('reports a followup that throws, and still disposes the child', async () => {
    const host = fakeHost({ failFollowup: new Error('agent already has active work') })
    const result = await runHostTurn({ agentLoop: host.loop, ownerCtx: {} }, {
      prompt: 'x', allowTools: ALLOW, timeoutMs: 1_000,
    })
    expect(result.report.error).toContain('agent already has active work')
    expect(host.calls.at(-1)).toBe('dispose')
  })

  it('returns empty rather than throwing when there is no host loop', async () => {
    const result = await runHostTurn({}, { prompt: 'x', allowTools: ALLOW })
    expect(result.text).toBe('')
    expect(result.report.error).toContain('no agent loop')
  })

  it('reads the LAST assistant message, concatenating its text parts', async () => {
    const host = fakeHost({
      events: [
        { type: 'assistant/message', message: { content: [{ type: 'text', text: 'first' }] } },
        { type: 'tool/call' },
        { type: 'assistant/message', message: { content: [
          { type: 'text', text: 'sec' }, { type: 'tool-call' }, { type: 'text', text: 'ond' },
        ] } },
      ],
    })
    const result = await runHostTurn({ agentLoop: host.loop, ownerCtx: {} }, {
      prompt: 'x', allowTools: ALLOW, timeoutMs: 1_000,
    })
    // A tool-call block contributes no text; the message's text parts concatenate.
    expect(result.text).toBe('second')
    expect(result.report.assistantMessages).toBe(2)
  })

  it('reports a turn that produced no assistant message', async () => {
    const host = fakeHost({ events: [{ type: 'user/message' }] })
    const result = await runHostTurn({ agentLoop: host.loop, ownerCtx: {} }, {
      prompt: 'x', allowTools: ALLOW, timeoutMs: 1_000,
    })
    expect(result.text).toBe('')
    // No error: an empty turn is a model outcome, not an adapter failure.
    expect(result.report.error).toBeUndefined()
    expect(result.report.assistantMessages).toBe(0)
  })

  it('gives the child a model route before waking it', async () => {
    // A fresh agent has no model selected. `followup` then wakes a driver with nothing
    // to call, and the child session stays at its one-line header: measured 2026-11-30
    // 02:46, every `dream-turn-*` session compressed to exactly `{"type":"session"}`,
    // one line, no messages — while the report claimed all five stages complete.
    const calls: string[] = []
    const loop: HostAgentLoop = {
      applyConfiguredRoute(agent, route) {
        calls.push(`route:${String(route.provider)}/${String(route.model)}`)
        expect(agent).toBeDefined()
      },
      async createAgent() {
        calls.push('create')
        return {
          agent: {
            session: { events: [{ type: 'assistant/message', message: { content: [{ type: 'text', text: 'ok' }] } }] },
            ctx: { tools: { restrict: () => {} } },
            activityDone: Promise.resolve(),
            followup: () => { calls.push('followup') },
          },
          dispose: () => {},
        }
      },
    }
    const result = await runHostTurn({ agentLoop: loop, ownerCtx: {} }, {
      prompt: 'x', allowTools: ALLOW, timeoutMs: 1_000,
      route: { provider: 'workbuddy', model: 'deepseek-v4.1-flash' },
    })
    // Route BEFORE followup: selecting after the wake would race the driver's first step.
    expect(calls).toEqual(['create', 'route:workbuddy/deepseek-v4.1-flash', 'followup'])
    expect(result.report.route).toBe('workbuddy/deepseek-v4.1-flash')
  })

  it('says so when no route could be applied', async () => {
    const host = fakeHost()
    const result = await runHostTurn({ agentLoop: host.loop, ownerCtx: {} }, {
      prompt: 'x', allowTools: ALLOW, timeoutMs: 1_000,
    })
    // A child with no route produces no turn, so the absence must be visible.
    expect(result.report.route).toBeUndefined()
    expect(result.report.stages).toContain('route-unavailable')
  })
})
