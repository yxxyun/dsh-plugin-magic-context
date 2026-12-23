/**
 * `/ctx-off [reason]` and `/ctx-on` — switch Magic Context off for ONE session.
 *
 * Why this exists: every other switch in this adapter is profile-wide
 * (`memoryLive`, `historianEnabled`, `reduceGuidance`, `searchHint`). A user who
 * wanted the adapter to stay out of one conversation — a short utility chat, a
 * session that must keep a stable prefix, a subagent-shaped run — had to turn it
 * off for every conversation on the machine. This is the per-session counterpart.
 *
 * What "off" means is deliberately total rather than partial: the pre-step band
 * returns before recall, tagging, publishing, the historian, the baseline
 * refresh and the hints. A half-mute (recall off but the baseline still folding
 * the prefix) would be the worst of both — paying the rewrite cost of a feature
 * while getting none of its benefit.
 *
 * The mute is durable, not per-process. It lives in `session_mute` (schema v23)
 * because a user who turned the adapter off for a conversation expects it to
 * stay off after a restart.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { Journal } from '../core/journal.ts'
import type { AdapterStores } from '../core/stores.ts'

/** `/ctx-on` takes no argument; anything after it is a usage error. */
export const MUTE_USAGE = 'Usage: /ctx-off [reason]  ·  /ctx-on'

/** The command registrar this module needs (keeps typecheck standalone). */
interface CommandRegistrar {
  register(command: {
    name: string
    description: string
    input?: { hint?: string }
    handler: (invocation: {
      readonly agent: { readonly session: { readonly id: string } }
      readonly rawInput?: string
    }) => Promise<{ kind: 'success' | 'error'; text: string }>
  }): void
}

export interface SessionSwitchDeps {
  readonly stores: AdapterStores
  readonly journal?: Journal
  readonly now?: () => number
}

/**
 * Register `/ctx-off` and `/ctx-on` beside the other `/ctx-*` commands.
 * @param ctx - the adapter's context, carrying the `commands` service.
 * @param deps - stores plus the optional journal.
 */
export function registerCtxSessionSwitchCommands(ctx: Context, deps: SessionSwitchDeps): void {
  const commands = (ctx as unknown as { get(name: string): unknown }).get('commands') as
    | CommandRegistrar
    | undefined
  if (commands === undefined) {
    ctx.logger.warn(
      'magic-context dsh adapter: commands service not mounted; /ctx-off and /ctx-on unavailable',
    )
    return
  }
  const now = (): number => deps.now?.() ?? Date.now()

  commands.register({
    name: 'ctx-off',
    description: 'Magic Context: switch this session off (no recall, no tagging, no summaries). Other sessions are unaffected.',
    input: { hint: '[reason]' },
    handler: async (invocation) => {
      const sessionId = invocation.agent.session.id
      const reason = (invocation.rawInput ?? '').trim()
      const at = now()
      try {
        deps.stores.setSessionMuted(sessionId, true, at, reason.length === 0 ? undefined : reason)
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        deps.journal?.error('error', `ctx-off failed: ${detail}`, { action: 'session-mute', muted: true }, sessionId)
        return { kind: 'error', text: `Magic Context: could not switch this session off — ${detail}` }
      }
      deps.journal?.info('session-mute', 'session muted (/ctx-off)', {
        action: 'session-mute',
        muted: true,
        ...reason.length === 0 ? {} : { reason },
      }, sessionId)
      return {
        kind: 'success',
        text: [
          'Magic Context is now OFF for this session.',
          '- what stops: memory recall and injection, §N§ tagging, compartment publishing,',
          '  the historian, baseline refreshes and the reduce/search hints',
          '- what stays: the nodes already on the surface (nothing is rewritten or removed)',
          '- `/ctx-on` resumes it; the baseline re-aligns once on the first pass after that',
          `- other sessions are unaffected${reason.length === 0 ? '' : ` (reason: ${reason})`}`,
        ].join('\n'),
      }
    },
  })

  commands.register({
    name: 'ctx-on',
    description: 'Magic Context: resume this session (the baseline re-aligns on the next pass).',
    handler: async (invocation) => {
      const sessionId = invocation.agent.session.id
      const wasMuted = deps.stores.isSessionMuted(sessionId)
      const row = deps.stores.sessionMute(sessionId)
      try {
        deps.stores.setSessionMuted(sessionId, false, now())
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error)
        deps.journal?.error('error', `ctx-on failed: ${detail}`, { action: 'session-mute', muted: false }, sessionId)
        return { kind: 'error', text: `Magic Context: could not resume this session — ${detail}` }
      }
      if (!wasMuted) {
        // Not an error: the answer to "resume" on a running session is that it is
        // already running, and saying so costs one line.
        return { kind: 'success', text: 'Magic Context was already ON for this session; nothing changed.' }
      }
      deps.journal?.info('session-mute', 'session unmuted (/ctx-on)', {
        action: 'session-mute',
        muted: false,
        ...row?.mutedAt === undefined ? {} : { mutedAt: row.mutedAt },
      }, sessionId)
      const since = row?.mutedAt === undefined ? '' : ` (was off since ${new Date(row.mutedAt).toISOString()})`
      return {
        kind: 'success',
        text: [
          `Magic Context is ON again for this session${since}.`,
          '- the baseline re-aligns once on the next pass, because everything frozen while off is stale',
          '- recall and summaries resume from the session\'s current state, not from where they stopped',
        ].join('\n'),
      }
    },
  })
}
