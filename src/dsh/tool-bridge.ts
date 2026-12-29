/**
 * The agent tools — Magic Context's ctx_reduce / ctx_expand onto the DSH
 * tool registry.
 *
 * The tool CONSTRUCTOR is resolved in this order:
 *  1. `config.defineTool` — host glue that resolved `@deepseek-ai/dsh-tools`
 *     natively (tests, in-tree glue);
 *  2. a dynamic `import('@deepseek-ai/dsh-tools')` — the normal path: the
 *     package is a hard dependency, so every install shape resolves it.
 *
 * When neither resolves, apply() aborts the mount loudly: the ctx_* tools are
 * the only entry for the agent's reduce marks, so a boot without them must not
 * half-run. (The former local `defineTool` reimplementation is gone — it was
 * reachable only while the harness packages were peers; they are pinned
 * dependencies now.)
 *
 * Semantics follow Magic Context's discipline: ctx_reduce only QUEUES marks
 * (a landing is a priced bust, so it waits for the execute band in pre-step
 * — never origins its own); ctx_expand restores original content from the
 * placeholder's cited source event (durable, content-only replacement).
 */
import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import type { ToolRunContext } from '@deepseek-ai/dsh-tools'
import { isProjectIdentity, resolveIdentitySpec } from '../core/memory-bridge.ts'
import type { Journal } from '../core/journal.ts'
import type { MemoryWriter } from '../core/memory-write.ts'
import { parseTagRanges } from '../core/policy.ts'
import type { AdapterStores, NoteRow } from '../core/stores.ts'
import {
  searchMessageHistory,
  type SessionQueryLike,
  type SessionSearchLike,
} from '../core/message-search.ts'
import type { GitCommitHit as CommitSearchHit } from '../core/git-commit-search.ts'
import type { PrimerHit } from '../core/primer-search.ts'
import { parseSearchDateRange, SearchDateRangeError } from '../core/date-range.ts'
import {
  nextSurfaceCheckAt,
  parseSurfaceCondition,
  resolveInsideRoot,
  SurfaceConditionError,
} from '../core/surface-condition.ts'
import { previewText } from '../core/memory-search.ts'
import { errText } from '../core/types.ts'
import {
  CTX_EXPAND_TOKEN_BUDGET,
  eventLabel,
  readEventBySeq,
  readEventRange,
  renderEventFull,
  type SessionQueryReadLike,
} from '../core/session-history.ts'
import {
  enumerateSurfaceNodes,
  enumerateSurfaceToolResults,
  originalContentOfPlaceholder,
  replaceToolResultContent,
  type SurfaceToolNode,
} from './seams.ts'

/** One authored tool parameter: the JSON-schema keywords this package uses. */
export interface LocalToolParameter {
  readonly type: string
  readonly required?: boolean
  readonly enum?: readonly string[]
  readonly items?: LocalToolParameter
  readonly description?: string
}

/**
 * The subset of `defineTool`'s option shape this package authors, generic over
 * the tool's validated arguments.
 *
 * Arguments are checked at the tool boundary — by {@link defineToolLocal}
 * below, or by the host's own `defineTool` when the profile supplies one — so
 * inside a tool body they carry the declared type instead of an implicit
 * `any`. `exec` is the host's own `ToolRunContext`: the runtime always passes a
 * real one, and the structural stand-in this used to declare
 * (`{ session: { id: string } }`) is not assignable to the branded `Session`
 * the seam functions take.
 */
export interface LocalToolOptions<A = Record<string, unknown>> {
  readonly name: string
  readonly description: string
  readonly parameters: Record<string, LocalToolParameter>
  readonly output: {
    readonly schema: { readonly type: 'json' }
    readonly render: (args: A, value: unknown) => ContentBlock[]
  }
  readonly execute: (args: A, exec: ToolRunContext) => Promise<unknown>
}

/**
 * The call shape both tool builders answer to.
 *
 * `defineToolLocal` is a faithful subset of the host's `defineTool`, and the
 * host's builder accepts a wider option type; this names the subset the call
 * sites author, so they keep their contextual types. The seam used to read
 * `(options: never) => unknown`, which kept the two casts quiet but denied
 * every call site its parameter types — three "not assignable to never" errors
 * and twelve implicit-`any` errors that only appeared once the host types
 * became resolvable.
 */
export type LocalDefineTool = <A>(options: LocalToolOptions<A>) => unknown

export interface ToolBridgeDeps {
  readonly stores: AdapterStores
  /** Resolved constructor: `config.defineTool` or the dynamic import. Required — apply() fails loud without one. */
  readonly defineTool: LocalDefineTool
  /** Validation-period activity journal (optional). */
  readonly journal?: Journal
  /**
   * `ctx.sessionQuery`, resolved per call.
   *
   * Soft on purpose: the host mounts the service but ships its search index with
   * `openAt: never`, and a composition without the query backend has no history
   * to read at all. Declaring it in `inject` would pend the whole plugin on it;
   * asking per call degrades to the tag channel instead.
   */
  readonly sessionQueryOf?: () => SessionQueryReadLike | undefined
}

/** Probe for the loading-mode diagnostics: resolves the dynamic-import constructor. */
export function resolveDefineTool(): Promise<ToolBridgeDeps['defineTool']> {
  // The host builder takes its own (wider) option type; the seam names the
  // subset we author, so the call sites keep their parameter types.
  return import('@deepseek-ai/dsh-tools').then(module => module.defineTool as LocalDefineTool)
}

interface TagVerdict {
  readonly tag: number
  readonly ok: boolean
  readonly reason?: string
}

/**
 * The session id, when the host supplied a run context. A tool must never
 * throw because the context is missing (a host may call it bare): the memory
 * tool then answers without a session and leaves the recall decision to the
 * host's callback.
 */
function sessionIdOf(
  exec: { readonly agent?: { readonly session: { readonly id: string } } } | undefined,
): string | undefined {
  return exec?.agent?.session.id
}

function ackText(lines: string[]): ContentBlock[] {
  return [{ type: 'text', text: lines.join('\n') }]
}

export function defineCtxReduceTool(deps: ToolBridgeDeps): unknown {
  const defineTool = deps.defineTool
  return defineTool<{ readonly drop: string }>({
    name: 'ctx_reduce',
    // Ported from upstream `ctx-reduce/constants.ts` (1292 chars) with two
    // platform corrections, both measured here rather than assumed:
    //   - upstream promises "the newest tags are protected so stamping recent
    //     output is harmless". This host protects the newest
    //     `policy.protectedToolResults` (8) nodes from the AUTOMATIC reclaim, but
    //     a manual stamp has no such floor: it lands the next time the execute
    //     band opens. So the promise is not "it will not be cleared" but "it is
    //     recoverable when it is", which is what the text now says.
    //   - the way back is two channels here, not one: the tag while the
    //     placeholder lives, the event seq after the message is folded away.
    description:
      'Stamp an item on your desk as no longer needed for the work ahead. '
        + 'Not a delete: stamping QUEUES it, and the item stays fully readable until the context manager clears stamped items in one sweep. '
        + 'A cleared item goes to the archive — a recent one leaves a `[dropped §N§]` placeholder, an older one leaves nothing — and `ctx_expand` is the way back either way: by tag while the placeholder is on your desk, by `message=<seq>` once the message has been folded into a compartment. '
        + 'So the question before stamping is not "have I finished reading this?" but "does this need to stay on my desk for what comes next?" — a file you read and will keep editing stays; the grep that found it goes. '
        + 'Stamp: file reads, search results and tool outputs the work ahead no longer needs; build/test output after you acted on it; repeated or redundant dumps; data written to disk; status/log output that only confirmed what you expected. '
        + 'Keep: user messages (never stamp one for its directive) — only tagged tool outputs carry §N§ handles here, your own conversation text, unresolved errors, raw evidence you have not extracted yet, and outputs whose exact wording may still matter. '
        + 'Look at each tag before stamping it; never blanket-stamp a range like "1-50". Many small targeted stamps beat one sweep. '
        + '`drop` accepts "3-5", "1,2,9", "1-5,8,12-15".',
    parameters: {
      drop: {
        type: 'string',
        required: true,
        description: 'Tag numbers from §N§ tags on your surface. Ranges and lists mix: "3-5, 1, 9" or "1-5,8,12-15".',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        const payload = value as { queued?: number[]; refused?: TagVerdict[] }
        const lines: string[] = []
        const queued = payload.queued ?? []
        // A count, not a list (MC 0.49.1 parity): the tags came from the agent's
        // own surface, so echoing them back is pure noise, and the noise grows
        // linearly with the batch. Refusals stay per-tag: each one is an
        // actionable failure the agent must not retry blindly.
        if (queued.length > 0) {
          lines.push(`Queued ${String(queued.length)} ${queued.length === 1 ? 'tag' : 'tags'} for reclaim.`)
        }
        for (const refused of payload.refused ?? []) {
          lines.push(`§${refused.tag}§ not queued: ${refused.reason ?? 'unavailable'}.`)
        }
        if (lines.length === 0) lines.push('Nothing queued.')
        return ackText(lines)
      },
    },
    async execute(args, exec) {
      const startedAt = Date.now()
      const sessionId = sessionIdOf(exec)
      if (sessionId === undefined) return { ok: false, queued: [], refused: [], reason: 'no-session' }
      const requested = parseTagRanges(args.drop)
      const nodes = enumerateSurfaceToolResults(exec.agent!.session, callId =>
        deps.stores.getTag(sessionId, { kind: 'tool-result', callId }))
      const queued: number[] = []
      const refused: TagVerdict[] = []
      const now = Date.now()
      for (const tag of requested) {
        const node: SurfaceToolNode | undefined = nodes.find(candidate => candidate.tagNumber === tag)
        if (node === undefined) {
          refused.push({ tag, ok: false, reason: 'no such tool-output tag on the current surface' })
          continue
        }
        if (node.isPlaceholder) {
          refused.push({ tag, ok: false, reason: 'already dropped' })
          continue
        }
        deps.stores.queueDrop(sessionId, tag, now)
        queued.push(tag)
      }
      deps.journal?.info('tool-call', `ctx_reduce: queued ${String(queued.length)}, refused ${String(refused.length)}`, {
        tool: 'ctx_reduce',
        requested,
        queued,
        refused: refused.map(entry => ({ tag: entry.tag, reason: entry.reason })),
        ms: Date.now() - startedAt,
      }, sessionId)
      return { ok: true, queued, refused }
    },
  })
}

/**
 * Arguments `ctx_expand` accepts.
 *
 * Two number spaces, never interchangeable — upstream states the same boundary
 * because conflating them is the one mistake that makes recovery useless:
 *   - `tags` are the numbers on §N§ tags and `[dropped §N§]` placeholders;
 *   - `message` / `start` / `end` are event seqs, the numbers `ctx_search`
 *     message hits carry.
 */
export interface CtxExpandArgs {
  readonly tags?: string
  readonly message?: number
  readonly start?: number
  readonly end?: number
  readonly verbose?: boolean
}

export function defineCtxExpandTool(deps: ToolBridgeDeps): unknown {
  const defineTool = deps.defineTool
  return defineTool<CtxExpandArgs>({
    name: 'ctx_expand',
    // Ported from upstream `ctx-expand/constants.ts` (1585 chars) with the two
    // changes this host forces: `<session-history>` is a compartment summary
    // here (§C1§, §C2§…), and an ordinal is an event seq rather than a raw
    // message ordinal. The tag half of the contract is unchanged — it is the
    // channel that only works while the placeholder is still on the surface.
    description:
      'Recover original content that is no longer on your desk. It takes two kinds of number, and they are never interchangeable: '
        + '- `tags`: the number from a §N§ tag or a `[dropped §N§]` placeholder. Returns those items whole: a text, or a tool call with its full input and output. '
        + '- `message=N`, `start`/`end`: event seqs, the positions `ctx_search` message hits report. An event seq counts single events; a tag counts each text and tool result separately, so the same number points at different things. '
        + 'Older turns are filed as compartment summaries (§C1§, §C2§…) and the raw events behind them stay in stored history. When the summary is not enough — exact wording, a value, an error message, the reasoning behind a decision — expand the range: ctx_expand(start=120, end=245). Also works around a ctx_search message hit: start=N-10, end=N+5. Ranges after the last compartment are your live tail — already visible, not expandable. '
        + 'Returns the transcript as [seq] U:/A: lines, capped at ~15K tokens; an oversized range returns the head and says where to continue. '
        + 'Finer recovery: '
        + '- verbose=true lists each event separately with its seq and a per-part preview (tool calls with output sizes) so you can pick one. '
        + '- message=N returns that one event in full — every text part and every tool call\'s complete input and output — from stored history. This is the way back to a tool output you released with ctx_reduce once its message has been folded into a compartment; if the event was deleted from history it says so.',
    parameters: {
      tags: {
        type: 'string',
        description: 'Tag numbers from §N§ tags or [dropped §N§] placeholders, not event seqs. e.g. "3, 7" or "3-5".',
      },
      message: {
        type: 'number',
        description: 'One event seq from a ctx_search message hit. Returns that event in full. Use alone.',
      },
      start: {
        type: 'number',
        description: 'First event seq of a range, not a tag number.',
      },
      end: {
        type: 'number',
        description: 'Last event seq of the range, inclusive, not a tag number.',
      },
      verbose: {
        type: 'boolean',
        description: 'With start/end: one entry per event with its seq and a per-part preview instead of the transcript.',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        const payload = value as {
          text?: string
          restored?: number[]
          refused?: TagVerdict[]
        }
        // History recovery returns rendered text, not a tag verdict list.
        if (typeof payload.text === 'string') return ackText([payload.text])
        const lines: string[] = []
        if (payload.restored !== undefined && payload.restored.length > 0) {
          lines.push(`Restored in full: ${payload.restored.map(tag => `§${tag}§`).join(', ')}.`)
        }
        for (const refused of payload.refused ?? []) {
          lines.push(`§${refused.tag}§ not restored: ${refused.reason ?? 'unavailable'}.`)
        }
        if (lines.length === 0) lines.push('Nothing restored.')
        return ackText(lines)
      },
    },
    async execute(args, exec) {
      const startedAt = Date.now()
      const sessionId = sessionIdOf(exec)
      if (sessionId === undefined) return { ok: false, restored: [], refused: [], reason: 'no-session' }

      // ── History channel: message / start+end ────────────────────────────
      // Tried before the tag channel when no tags were named, so a range call
      // that also carries a stray `tags` field still reaches history. A named
      // tag always wins: the caller explicitly asked for the surface item.
      const wantsHistory = (args.tags === undefined || args.tags.trim().length === 0)
        && (args.message !== undefined || (args.start !== undefined && args.end !== undefined))
      if (wantsHistory) {
        const query = deps.sessionQueryOf?.()
        if (query === undefined) {
          return {
            ok: false,
            text: 'Stored history is unavailable in this deployment, so nothing can be recovered by event seq. '
              + 'The session index is a soft service the host may not have mounted; use the tag channel '
              + '(ctx_expand with tags) while the item is still on your desk.',
          }
        }
        const budget = CTX_EXPAND_TOKEN_BUDGET
        try {
          if (args.message !== undefined) {
            const event = await readEventBySeq(query, sessionId, args.message)
            if (event === undefined) {
              return {
                ok: false,
                text: `No event at seq ${String(args.message)} in this session's stored history — it was deleted `
                  + '(session prune/revert) or the seq is wrong, so it cannot be recovered. Re-run the tool if you '
                  + 'still need the data.',
              }
            }
            const body = renderEventFull(event)
            if (body === null) {
              return {
                ok: false,
                text: `Event ${String(args.message)} (${eventLabel(event)}) carries no recoverable content — it had only `
                  + 'structural or reasoning parts.',
              }
            }
            const header = `[${String(event.seq)}] ${eventLabel(event)} — full recovery:`
            deps.journal?.info('tool-call', `ctx_expand: recovered event ${String(event.seq)}`, {
              tool: 'ctx_expand',
              channel: 'message',
              seq: event.seq,
              ms: Date.now() - startedAt,
            }, sessionId)
            return { ok: true, text: `${header}\n\n${body}` }
          }

          const start = Math.min(args.start as number, args.end as number)
          const end = Math.max(args.start as number, args.end as number)
          const result = await readEventRange(query, sessionId, start, end, budget, {
            ...(args.verbose === true ? { verbose: true } : {}),
          })
          if (result.empty) {
            return {
              ok: false,
              text: `No recoverable events in range ${String(start)}-${String(end)}. The range may be outside this `
                + "session's history, or every event in it was structural.",
            }
          }
          const lines: string[] = [
            `Events ${String(start)}-${String(result.lastSeq)}${args.verbose === true ? ' (verbose)' : ''}. `
              + 'Recover any one in full with ctx_expand(message=<seq>):',
            '',
            result.blocks.join('\n\n'),
          ]
          if (result.truncated) {
            lines.push('')
            lines.push(
              `Truncated at seq ${String(result.lastSeq)} (budget: ~${String(budget)} tokens). `
                + `Call again with start=${String(result.lastSeq + 1)} end=${String(end)} for more.`,
            )
          }
          deps.journal?.info('tool-call', `ctx_expand: recovered range ${String(start)}-${String(result.lastSeq)}`, {
            tool: 'ctx_expand',
            channel: 'range',
            start,
            end,
            lastSeq: result.lastSeq,
            blocks: result.blocks.length,
            truncated: result.truncated,
            ms: Date.now() - startedAt,
          }, sessionId)
          return { ok: true, text: lines.join('\n') }
        } catch (error) {
          // A host read failure is reported, never thrown: the tool boundary is
          // the agent's only handle on recovery, and a throw reads as "this tool
          // is broken" rather than "history could not be read just now".
          return { ok: false, text: `History read failed: ${errText(error)}` }
        }
      }

      const requested = parseTagRanges(args.tags ?? '')
      const session = exec.agent!.session
      const nodes = enumerateSurfaceToolResults(session, callId =>
        deps.stores.getTag(sessionId, { kind: 'tool-result', callId }))
      const restored: number[] = []
      const refused: TagVerdict[] = []
      for (const tag of requested) {
        const placeholder = nodes.find(candidate => candidate.isPlaceholder && candidate.droppedTag === tag)
        if (placeholder === undefined) {
          // The tag channel dies with the placeholder: once the message carrying
          // it was folded into a compartment, management-pass retires the drop
          // and no surface node knows the number any more. Saying only "not
          // found" leaves the agent stuck on a dead end it cannot diagnose, so
          // the refusal names the channel that still works.
          refused.push({
            tag,
            ok: false,
            reason: 'no dropped item carries this tag on the current surface — its message was '
              + 'folded into a compartment. Recover it from stored history instead: '
              + 'ctx_search for the content, then ctx_expand(message=<seq>) or ctx_expand(start, end)',
          })
          continue
        }
        const original = originalContentOfPlaceholder(session, placeholder.seq)
        if (original === undefined) {
          refused.push({ tag, ok: false, reason: 'original content is no longer recoverable' })
          continue
        }
        const restoreSeq = replaceToolResultContent(session, placeholder.seq, original)
        deps.stores.markDropLanded(sessionId, tag, restoreSeq)
        restored.push(tag)
      }
      deps.journal?.info('tool-call', `ctx_expand: restored ${String(restored.length)}, refused ${String(refused.length)}`, {
        tool: 'ctx_expand',
        requested,
        restored,
        refused: refused.map(entry => ({ tag: entry.tag, reason: entry.reason })),
        ms: Date.now() - startedAt,
      }, sessionId)
      return { ok: true, restored, refused }
    },
  })
}

/**
 * `ctx_memory` — read/write access to the plugin's own corpus (memories.db).
 *
 * Reads (list/get) recall project memories, including domain-shared rows.
 * Writes (write/update/archive/merge) reproduce the corpus write contract —
 * normalized hash, dedup bump, mutation log — so every consumer keeps
 * agreeing about the same rows; every failure is a structured
 * `{ok:false, reason}` refusal, never a thrown error.
 */
export interface MemoryToolDeps {
  readonly defineTool: ToolBridgeDeps['defineTool']
  readonly journal?: Journal
  /**
   * Read one memory by id under the search/recall visibility rule.
   *
   * `writer.getMemory` only answers for the caller's OWN project, while the ids the agent
   * is handed come from `<project-memory>`, the mural and `ctx_search` — all of which span
   * the domain union. Upstream's `get` is explicit about the pair: own rows are readable in
   * every status, foreign rows must satisfy the canonical predicate "even when the caller
   * requests a specific id". Absent = fall back to the own-project-only writer.
   */
  readonly readMemory?: (identity: string, id: number) => {
    readonly id: number
    readonly category: string
    readonly content: string
    readonly importance: number | null
  } | undefined
  /**
   * Absent when memory writes are disabled: the tool then stays read-only.
   * Writes replicate Magic Context's storage contract instead of forking it,
   * and a module-managed project is never written directly.
   */
  readonly writer?: MemoryWriter
  /**
   * A2: the memory ids this session's injected block currently renders
   * (MC getVisibleMemoryIds). Absent = no suppression (fail-open).
   */
  readonly visibleMemoryIdsOf?: (exec?: MemoryToolRunContext) => ReadonlySet<number> | undefined
  /**
   * The hybrid memory search lane (MC ctx_search's memory half): FTS5 +
   * stored-vector cosine with MC's 0.7/0.3 fusion. Read-only — it works even
   * when `writer` is absent, and §9.1 counting applies to its returned ids.
   */
  readonly search?: (request: {
    readonly query: string
    readonly limit?: number
    readonly identity: string
    /** A2: memory ids already rendered in this session's injected block. */
    readonly visibleMemoryIds?: ReadonlySet<number>
    /** A3: created_at window, epoch ms (inclusive both ends). */
    readonly from?: number
    readonly to?: number
  }) => Promise<
    | {
      readonly ok: true
      readonly text: string
      readonly hits: readonly { readonly id: number }[]
      readonly suppressedVisible?: number
    }
    | { readonly ok: false; readonly reason: string }
  >
  /** Resolves the session's `git:`/`dir:` identity for scoped writes. */
  readonly resolveIdentity?: (
    exec: { agent?: { session: { header: { cwd?: string } } } } | undefined,
  ) => string | undefined
  /**
   * Human approval for global-domain candidates (machine + org alike): raises
   * one `ctx.userQuestions` card per pending candidate and publishes only the
   * approved ones. Absent = not wired (headless): the action reports that and
   * touches no state.
   */
  readonly reviewGlobal?: (exec?: MemoryToolRunContext) => Promise<{ outcome: string; detail?: string }>
  /**
   * One-shot promotion (the `promote` action): enqueue one project memory into
   * a global domain's pending pool and IMMEDIATELY raise its approval card —
   * the human-judged lane with no recurrence gate, so a single fresh write can
   * be shared the moment the user asks for it. Absent = not wired: the action
   * reports that and touches no state.
   */
  readonly promoteGlobal?: (input: {
    readonly memoryId: number
    /** Short name (`machine`/`org`) or full `dir:global:*` identity; default org. */
    readonly domain?: string
  }, exec?: MemoryToolRunContext) => Promise<{ outcome: string; detail?: string }>
  /**
   * Resolves an EXPLICIT project spec (absolute path or `git:`/`dir:` identity)
   * to an identity — the `project` argument's resolver. DSH has no OpenCode-style
   * per-turn working directory, so cross-project facts can only be scoped by the
   * model naming the project; the same normalizer keeps every writer agreeing.
   */
  readonly resolveIdentityOf?: (spec: string) => string | undefined
}

/** What `ctx_memory` asks the host to recall (contract §11.6). */
export interface MemoryToolRecallRequest {
  readonly query?: string
  /** Row cap; the host applies its own policy limit when absent. */
  readonly limit?: number
  /**
   * The session's resolved project identity, when one could be resolved. Hosts
   * whose `recall` callback has no session access use this as the scope.
   */
  readonly identity?: string
  /**
   * Inclusive epoch-ms bounds. Upstream exposes these as `ctx_search`'s
   * `from`/`to` (YYYY-MM-DD); the lanes already honoured them, only the tool
   * parameter was missing.
   */
  readonly from?: number
  readonly to?: number
}

/** The run-context surface `ctx_memory` reads (structural subset of ToolRunContext). */
export interface MemoryToolRunContext {
  readonly agent?: {
    readonly session: {
      readonly id?: string
      readonly header?: { readonly cwd?: string }
    }
  }
}

export function defineCtxMemoryTool(deps: MemoryToolDeps): unknown {
  const defineTool = deps.defineTool
  /**
   * The session's project identity, which every write must carry: Magic Context
   * only lets an agent mutate its own project's memories.
   */
  const identityFor = (exec: unknown): string | undefined => {
    try {
      return deps.resolveIdentity?.(exec as Parameters<NonNullable<MemoryToolDeps['resolveIdentity']>>[0])
    } catch {
      return undefined
    }
  }
  return defineTool<Record<string, unknown>>({
    name: 'ctx_memory',
    description:
      // Upstream `CTX_MEMORY_DESCRIPTION` (v0.49.141) supplies the write
      // trigger list, examples and provider-proof call form. Keep this
      // adapter's actual id/ids/target_id semantics and its two approval-gated
      // extensions instead of claiming upstream's batch archive/get shape.
      'Durable facts about this project, shared with every agent working on it and kept for the months this work lasts.\n\n'
        + 'Your active memories are already in <project-memory> as `#id: fact` lines. Write one when you learn '
        + 'something that must not have to be found again — a project rule, an architectural fact, a hard-won '
        + 'constraint, a config value, a naming convention — and especially when it cost you turns to find. '
        + 'One standalone fact per memory, phrased to make sense on its own. A pending intention with its '
        + 'evidence ("do X later, here is what we know") is ctx_note, not memory.\n\n'
        + 'Actions:\n'
        + '- write: new memory (content + category; optional importance).\n'
        + '- update: rewrite one memory whose fact changed (id + content; category is the current one to keep, '
        + 'a new one to recategorize).\n'
        + '- archive: retire one wrong or obsolete memory (id, optional reason/superseded_by).\n'
        + '- merge: collapse duplicates into one (target_id or id is the surviving memory; ids are the source '
        + 'rows to fold in; content is the merged fact; category optional).\n'
        + '- get: fetch one memory by id, readable in every status.\n'
        + '- review_global: present pending global-domain candidates to the user as approval cards, one at a '
        + 'time; an approved candidate is published into the shared domain.\n'
        + '- promote: enqueue one project memory for human approval (memory_id + optional domain machine|org; '
        + 'machine is the GLOBAL domain, org is the member-project WORK domain). Approved publishes; rejected '
        + 'retires it for good.\n\n'
        + "review_global and promote are this adapter's approval-gated sharing lane; the other actions are "
        + 'upstream Magic Context tools.\n\n'
        + 'To FIND a memory by text use ctx_search with sources: ["memory"]; there is no search action here. '
        + 'Writes are scoped to this project and deduplicated by normalized content. Every action accepts an '
        + 'optional project (an absolute path or git root): use it when the memory belongs to ANOTHER project '
        + "than the one this session was opened in — reading a project's memories or writing facts about it "
        + 'while you work on it from a different session.\n\n'
        + 'The call form that works on every host sends action, content, category and ids every time: '
        + 'argument-dropping providers only emit required fields. For get and archive pass the target in id, '
        + 'content="" and ids=[]; for update pass id, the new content and ids=[]; for write pass content + '
        + 'category and ids=[]; merge uses ids for the source rows and target_id (or id) for the surviving '
        + 'row; for review_global and promote pass content="", any valid category and ids=[]. '
        + 'Examples: category="CONFIG_VALUES", content="Plugin source checkout is at /workspace/my-project" · '
        + 'category="CONSTRAINTS", content="Dashboard Tauri build needs RGBA PNGs, not grayscale"',
    parameters: {
      action: {
        type: 'string',
        enum: ['get', 'write', 'update', 'archive', 'merge', 'review_global', 'promote'],
      },
      /** `get` target. Upstream's `get` is the id-shaped read the injected block's ids imply. */
      id: { type: 'integer' },
      ids: {
        type: 'array',
        items: { type: 'integer' },
        description: 'Send on every call — merge source ids; pass [] on every other action.',
      },
      category: {
        type: 'string',
        enum: ['PROJECT_RULES', 'ARCHITECTURE', 'CONSTRAINTS', 'CONFIG_VALUES', 'NAMING'],
        description: 'Send on every call — the fact kind for write/update/merge; pass any valid category for the other actions.',
      },
      content: {
        type: 'string',
        description: 'Send on every call — fact text for write/update/merge; pass an empty string for get, archive, review_global and promote.',
      },
      importance: {
        type: 'integer',
        description: 'Importance on the 1–100 scale (default 50; do NOT use 1–10).',
      },
      reason: { type: 'string' },
      superseded_by: { type: 'integer' },
      target_id: { type: 'integer' },
      project: { type: 'string' },
      memory_id: { type: 'integer' },
      domain: { type: 'string' },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        const payload = value as {
          lines?: string[]
          digest?: string
          empty?: boolean
          reason?: string
          action?: string
          outcome?: string
          detail?: string
          /** `search` action: the rendered hits line. */
          search?: string
          /** `search` action: how many rows the query matched. */
          hits?: number
          memory?: { id: number; category: string; content: string; importance: number }
        }
        if (payload.reason !== undefined) return ackText([`Memory store unavailable: ${payload.reason}`])
        if (payload.search !== undefined) return ackText([String(payload.search)])
        if (payload.outcome !== undefined) {
          return ackText([payload.outcome, ...payload.detail === undefined ? [] : [payload.detail]])
        }
        if (payload.memory !== undefined) {
          return ackText([
            `Memory ${String(payload.memory.id)} [${payload.memory.category}] (importance ${String(payload.memory.importance)}):`,
            payload.memory.content,
          ])
        }
        if (payload.empty === true || payload.lines === undefined || payload.lines.length === 0) {
          return ackText(['No matching project memories.'])
        }
        return ackText([
          `Project memories (${String(payload.lines.length)} shown):`,
          ...payload.lines,
        ])
      },
    },
    async execute(args, exec) {
      const startedAt = Date.now()
      const sessionId = sessionIdOf(exec)
      // No default: `list` was removed with the rest of the bulk actions, and a
      // default naming an action that no longer exists produces `Unknown action
      // "list"` — a message that points at a word the tool used to accept. An
      // omitted action gets its own refusal below instead.
      const action = typeof args.action === 'string' ? args.action.trim() : ''
      // Effective scope: the session's project unless the model names another
      // one via `project`. An unresolvable spec is a structured refusal — the
      // model then knows the write/read did NOT happen under some guessed scope.
      const explicitProject = typeof args.project === 'string' && args.project.trim() !== ''
        ? args.project.trim()
        : undefined
      let identity = identityFor(exec)
      const finish = (payload: Record<string, unknown>): Record<string, unknown> => {
        const summary = payload.outcome
          ?? (payload.memory !== undefined
            ? `memory ${(payload.memory as { id: number }).id}`
            : `${String((payload.lines as string[] | undefined)?.length ?? 0)} line(s)`)
        deps.journal?.info('tool-call', `ctx_memory ${action}: ${String(summary)}`, {
          tool: 'ctx_memory',
          action,
          identity,
          ...explicitProject === undefined ? {} : { explicitProject },
          id: args.id,
          ms: Date.now() - startedAt,
          ok: typeof payload.ok === 'boolean' ? payload.ok : payload.reason === undefined,
        }, sessionId)
        return payload
      }
      // An omitted/blank action is its own refusal, not `Unknown action ""`: the
      // schema lists the seven accepted values and the message names them.
      if (action === '') {
        return finish({
          outcome: 'action is required: one of get, write, update, archive, merge, review_global, promote.',
          // A refusal is not a success: `finish` derives `ok` from `reason`, and this
          // payload carries neither, so without this the journal would record the refusal
          // as a completed call.
          ok: false,
        })
      }
      if (explicitProject !== undefined) {
        let resolved: string | undefined
        if (explicitProject.startsWith('git:') || explicitProject.startsWith('dir:')) {
          resolved = explicitProject
        } else {
          try {
            resolved = deps.resolveIdentityOf?.(explicitProject)
          } catch {
            resolved = undefined
          }
        }
        if (resolved === undefined || resolved === '') {
          return finish({
            outcome: `project "${explicitProject}" could not be resolved to a project identity `
              + '(directory missing, or not inside a git repository and not an identity string). '
              + 'Nothing was read or written.',
            ok: false,
          })
        }
        identity = resolved
      }

      if (action === 'review_global') {
        if (deps.reviewGlobal === undefined) {
          return finish({ reason: 'global review is not wired in this host' })
        }
        const result = await deps.reviewGlobal(exec as MemoryToolRunContext)
        return finish(result)
      }

      if (action === 'promote') {
        if (deps.promoteGlobal === undefined) {
          return finish({ reason: 'global promotion is not wired in this host' })
        }
        if (typeof args.memory_id !== 'number' || !Number.isInteger(args.memory_id)) {
          return finish({
            outcome: 'promote needs an integer memory_id (the project memory to enqueue for approval). '
              + 'Nothing was promoted.',
            ok: false,
          })
        }
        const domain = typeof args.domain === 'string' && args.domain.trim() !== '' ? args.domain.trim() : undefined
        const result = await deps.promoteGlobal({ memoryId: args.memory_id, ...(domain === undefined ? {} : { domain }) },
          exec as MemoryToolRunContext)
        return finish(result)
      }

      // `get` is the id-shaped read (upstream: "fetch by id ... readable in every
      // status"). Without an id there is nothing to read, and the two things this
      // adapter used to do instead — enumerate the block (`list`) and search by text
      // (`search`) — are gone: upstream keeps `list` dreamer-only and puts text
      // retrieval on `ctx_search` with `sources: ["memory"]`.
      if (action === 'get' && args.id === undefined) {
        return finish({
          outcome: 'get needs an id (an integer from your <project-memory> lines). To find a memory '
            + 'by text use ctx_search with sources: ["memory"].',
          ok: false,
        })
      }
      // Every remaining action writes (or reads one row by id) and needs the
      // writer plus a resolved identity.
      const writer = deps.writer
      if (writer === undefined) {
        return finish({ reason: 'memory writes are disabled (memory.enabled / memory.write)' })
      }
      if (identity === undefined) {
        return finish({ reason: 'no project identity could be resolved for this session' })
      }

      if (action === 'get') {
        // Prefer the visibility-aware read: the id may name a domain peer's row, which
        // every other surface (block, mural, ctx_search) shows this session. Falling back
        // to the writer keeps hosts without a bridge working exactly as before.
        const row = deps.readMemory?.(identity, args.id as number)
          ?? writer.getMemory(identity, args.id as number)
        if (row === undefined) return finish({ outcome: `No memory ${String(args.id)} in this project.` })
        // Contract §9.1: a single-row get does NOT count as a retrieval — only
        // explicit list/query searches do (MC search.ts:2258-2281: "a row read
        // is not a search"). Pinned by memory-retrieval-wiring.spec.ts.
        return finish({
          memory: { id: row.id, category: row.category, content: row.content, importance: row.importance ?? 50 },
        })
      }
      // A memory may only be written into a PROJECT identity. `dir:global:<domain>`
      // is a domain, and domains are reachable only through `promote` →
      // `publishDomainMemory`, which is what adds the shareability evaluation, the
      // approval card and the per-domain cap. Accepting the prefix verbatim here
      // let an agent mint `project="dir:global:org"` and skip all three (code
      // analysis 2026-11-17, P1-10). Reads stay unrestricted: recall is scoped BY
      // domain identity, so refusing them would hide the rows the feature exists
      // for.
      const writesIdentity = action === 'write' || action === 'update'
        || action === 'archive' || action === 'merge'
      if (writesIdentity && identity !== undefined && !isProjectIdentity(identity)) {
        return finish({
          outcome: `"${identity}" is not a writable project identity — writes are scoped to one project `
            + '(dir:<12 hex> or git:<root commit>). A global domain is only reachable through '
            + 'action="promote", which goes through the approval gate. Nothing was written.',
          ok: false,
        })
      }

      if (action === 'write') {
        if (typeof args.content !== 'string' || typeof args.category !== 'string') {
          return finish({ outcome: 'write needs both category and content.' })
        }
        const result = writer.writeMemory({
          identity,
          category: args.category,
          content: args.content,
          ...args.importance === undefined ? {} : { importance: args.importance as number },
          ...sessionId === undefined ? {} : { sessionId },
        })
        if (!result.ok) return finish({ outcome: `write refused (${result.reason}).`, detail: result.detail })
        return finish({
          outcome: result.created === false
            ? `Already known (memory ${String(result.id)}, seen ${String(result.seenCount ?? 0)} times).`
            : `Saved as memory ${String(result.id)} [${args.category}].`,
        })
      }
      if (action === 'update') {
        if (args.id === undefined || typeof args.content !== 'string') {
          return finish({ outcome: 'update needs id and content.' })
        }
        const result = writer.updateMemory({
          identity,
          id: args.id as number,
          content: args.content,
          ...args.category === undefined ? {} : { category: args.category as string },
          ...args.importance === undefined ? {} : { importance: args.importance as number },
        })
        if (!result.ok) return finish({ outcome: `update refused (${result.reason}).`, detail: result.detail })
        return finish({ outcome: `Updated memory ${String(result.id)}.` })
      }
      if (action === 'archive') {
        if (args.id === undefined) return finish({ outcome: 'archive needs id.' })
        const result = writer.archiveMemory({
          identity,
          id: args.id as number,
          ...args.reason === undefined ? {} : { reason: args.reason as string },
          ...args.superseded_by === undefined ? {} : { supersededBy: args.superseded_by as number },
        })
        if (!result.ok) return finish({ outcome: `archive refused (${result.reason}).`, detail: result.detail })
        return finish({ outcome: `Archived memory ${String(result.id)}.` })
      }
      if (action === 'merge') {
        const target = (args.target_id ?? args.id) as number | undefined
        const sources = (args.ids ?? []) as number[]
        if (target === undefined || sources.length === 0 || typeof args.content !== 'string') {
          return finish({ outcome: 'merge needs target_id, ids and the merged content.' })
        }
        const result = writer.mergeMemory({
          identity,
          targetId: target,
          sourceIds: sources,
          content: args.content,
          ...args.category === undefined ? {} : { category: args.category as string },
        })
        if (!result.ok) return finish({ outcome: `merge refused (${result.reason}).`, detail: result.detail })
        return finish({
          outcome: `Merged ${String(result.superseded.length)} row(s) into memory ${String(result.id)}.`,
        })
      }
      return finish({ outcome: `Unknown action "${action}".` })
    },
  })
}

/**
 * `ctx_search` — one query across the three recall surfaces the model cannot
 * see at once: project memory, this session's earlier history, and the note
 * queue.
 *
 * Why one tool instead of three: the agent's question is "did we already
 * establish this somewhere", and the answer's source is an implementation
 * detail of where it was stored. Upstream MC unifies five lanes and this adapter
 * now answers all five — `memory`, `message`, `git_commit` (commit history,
 * `core/git-commit-*`), `primer` (recurring-question Q&A, `core/primer-*`), and
 * `note`. `improvement` remains a dreamer artifact that is deliberately not
 * ported, and `facts` is excluded upstream too — the injected m[0] block already
 * renders it, so searching it returns what the model is reading.
 *
 * Failure discipline: every lane is independent and reports its own state. A
 * disabled host session search must not fail the
 * whole call — memory, commits and notes still answer, with one line saying
 * history was not searched and why.
 */
export interface SearchToolDeps {
  readonly defineTool: ToolBridgeDeps['defineTool']
  readonly journal?: Journal
  readonly stores: AdapterStores
  /** Memory lane (the memory-search closure), absent when memory is off. */
  readonly search?: MemoryToolDeps['search']
  /**
   * Retrieval telemetry for the memory lane (`retrieval_count`).
   *
   * Contract §9.1 counts explicit agent-driven searches only. This lane is now the only
   * place that can count them — `ctx_memory` has no `search` action (upstream puts
   * retrieval on `ctx_search`) — and automatic injection never reaches the tool, so the
   * counter cannot be inflated by surfacing.
   */
  readonly writer?: MemoryToolDeps['writer']
  /** The session's project identity for the memory lane. */
  readonly resolveIdentity?: MemoryToolDeps['resolveIdentity']
  /** Memory ids the injected block already renders (suppressed from hits). */
  readonly visibleMemoryIdsOf?: MemoryToolDeps['visibleMemoryIdsOf']
  /**
   * The host's session index, resolved per call: `ctx.sessionQuery` is an
   * optional service, so the composition root passes a getter rather than a
   * value captured at mount.
   */
  readonly sessionQueryOf?: (exec?: MemoryToolRunContext) => SessionQueryLike | undefined
  /** DSH 0.4's standalone single-session search service (`ctx.sessionSearch`). */
  readonly sessionSearchOf?: (exec?: MemoryToolRunContext) => SessionSearchLike | undefined
  /**
   * Git commit search, when the lane is mounted. Absent = commits are not
   * indexed, and the lane says so rather than pretending there are no matches.
   */
  readonly searchCommits?: (input: {
    readonly projectPath: string
    readonly query: string
    readonly limit: number
    readonly from?: number
    readonly to?: number
  }) => Promise<readonly CommitSearchHit[]> | readonly CommitSearchHit[]
  /**
   * Primer search: "have we answered this before". Absent = no primer index in
   * this deployment, which the lane reports rather than answering "never asked".
   */
  readonly searchPrimers?: (input: {
    readonly projectPath: string
    readonly query: string
    readonly limit: number
  }) => Promise<readonly PrimerHit[]> | readonly PrimerHit[]
}

const SEARCH_SOURCES: readonly string[] = ['memory', 'message', 'git_commit', 'primer', 'note']
const DEFAULT_SEARCH_LIMIT = 8

function normalizeSources(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return SEARCH_SOURCES
  const seen = new Set<string>()
  for (const entry of raw) {
    if (typeof entry !== 'string') continue
    const name = entry.trim().toLowerCase()
    if (SEARCH_SOURCES.includes(name)) seen.add(name)
  }
  // An explicit empty list means "no filter", same as upstream: the agent that
  // named only unknown sources wants the default, not silence.
  return seen.size === 0 ? SEARCH_SOURCES : [...seen]
}

/** `now - t` as the compact age upstream prints (`3h`, `12d`, `2mo`). */
function ageOf(ageMs: number): string {
  const minutes = Math.max(0, Math.round(ageMs / 60_000))
  if (minutes < 60) return `${String(minutes)}m`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${String(hours)}h`
  const days = Math.round(hours / 24)
  if (days < 60) return `${String(days)}d`
  return `${String(Math.round(days / 30))}mo`
}

export function defineCtxSearchTool(deps: SearchToolDeps): unknown {
  const defineTool = deps.defineTool
  return defineTool<{
    readonly query: string
    readonly limit?: number
    readonly from?: string
    readonly to?: string
    readonly sources?: readonly string[]
  }>({
    name: 'ctx_search',
    // Upstream's description is ~347 tokens and was written to a budget
    // (prompt-surface-a1-golden.md:343). The local port had been shortened to
    // ~126 tokens, which dropped the query-construction rule and every example
    // — and an unguided model writes keyword stacks that retrieve badly, which
    // is self-reinforcing: poor hits teach it not to search at all. Ported
    // whole, with `git_commit` and `primer` now backed by real indexes
    // (`core/git-commit-*`, `core/primer-*`); only `improvement` has no lane.
    description:
      'Search the archive — everything that ever happened in this project, not just what is on your desk. '
        + 'Ask it whenever something feels familiar but is not in view, and before re-deriving anything '
        + 'that may already be recorded here. '
        + 'Retrieval matches meaning and exact words and fuses them, so phrase `query` as a natural-language '
        + 'question that still carries the exact terms you expect in the answer (paths, symbols, config '
        + 'keys, error strings); a bare keyword stack finds less. '
        + '- "where is the plugin source checkout path?"  (a location you once knew) '
        + '- "why did we choose SQLite over postgres?"  (a decision and its reasons) '
        + '- "how does the dreamer lease work?"  (a mechanism discussed or implemented earlier) '
        + '- Not: "upload client retry backoff config" '
        + 'Results only contain what you CANNOT currently see — memories already in `<project-memory>` and '
        + 'the live tail are filtered out. A query that is just memory ids (`#7234`, `12, 34`) resolves '
        + 'them directly. '
        + 'Sources (omit for all): '
        + 'memory — rules, constraints, conventions; "what\'s our convention for X". '
        + 'message — the raw conversation behind compacted history; "did we discuss this"; hits carry '
        + 'event seqs for ctx_expand. '
        + 'git_commit — the project\'s commit history; "when did this change", "what did that commit '
        + 'do" (pair with message for regression hunts). '
        + 'primer — reusable project Q&A distilled from questions asked repeatedly; "have we answered '
        + 'this before". '
        + 'note — parked follow-ups with their recorded text; "did we leave a follow-up". '
        + 'Use from/to to restrict every source to an inclusive date range (YYYY-MM-DD, or a full ISO '
        + 'datetime); a date-only `to` covers that whole day.',
    parameters: {
      query: {
        type: 'string',
        required: true,
        description: 'A natural-language question carrying the exact terms you expect in the answer, or memory ids (#7234, 12, 34).',
      },
      limit: {
        type: 'integer',
        description: 'Maximum results per lane (default 8, max 25).',
      },
      from: {
        type: 'string',
        description: 'Earliest date, YYYY-MM-DD or ISO datetime (inclusive).',
      },
      to: {
        type: 'string',
        description: 'Latest date, YYYY-MM-DD or ISO datetime (inclusive; date-only covers the whole day).',
      },
      sources: {
        type: 'array',
        items: { type: 'string', enum: [...SEARCH_SOURCES] },
        description: 'Restrict to these sources (memory, message, git_commit, primer, note); omit or pass [] for all.',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        const payload = value as { lines?: string[]; empty?: boolean; reason?: string }
        // A refusal is a REFUSAL, not "no results": the empty-query path sets
        // both `reason` and `empty`, and rendering it as "No results." would
        // teach the model that the corpus has nothing rather than that it
        // forgot to say what to look for.
        if (payload.reason !== undefined) {
          return ackText([payload.lines === undefined ? `Search unavailable: ${payload.reason}` : payload.reason])
        }
        const lines = payload.lines ?? []
        if (lines.length === 0) return ackText(['No results.'])
        return ackText(lines)
      },
    },
    async execute(args, exec) {
      const startedAt = Date.now()
      const sessionId = sessionIdOf(exec)
      const query = typeof args.query === 'string' ? args.query.trim() : ''
      const limit = Math.max(1, Math.min(25, args.limit ?? DEFAULT_SEARCH_LIMIT))
      if (query.length === 0) {
        return { lines: [], empty: true, reason: 'ctx_search needs a query' }
      }
      // An unparseable range is the caller's mistake, and returning it as a
      // refusal (not "no results") keeps it from teaching the model that the
      // corpus is empty for that period.
      let range: { readonly from?: number; readonly to?: number }
      try {
        range = parseSearchDateRange(
          typeof args.from === 'string' ? args.from : undefined,
          typeof args.to === 'string' ? args.to : undefined,
        )
      } catch (error) {
        if (error instanceof SearchDateRangeError) {
          return { lines: [], empty: true, reason: error.message }
        }
        throw error
      }
      const sources = normalizeSources(args.sources)
      const blocks: string[] = []
      const notes: string[] = []

      if (sources.includes('memory') && deps.search !== undefined) {
        const identity = (() => {
          try {
            return deps.resolveIdentity?.(exec as Parameters<NonNullable<MemoryToolDeps['resolveIdentity']>>[0])
          } catch {
            return undefined
          }
        })()
        if (identity === undefined) {
          notes.push('memory: no project identity for this session')
        } else {
          const visible = deps.visibleMemoryIdsOf?.(exec)
          const outcome = await deps.search({
            query,
            limit,
            identity,
            ...range.from === undefined ? {} : { from: range.from },
            ...range.to === undefined ? {} : { to: range.to },
            ...visible === undefined ? {} : { visibleMemoryIds: visible },
          })
          if (outcome.ok) {
            // Preserve the memory lane's rendered text even when every hit was
            // suppressed as already-visible, so the caller sees the diagnostic
            // ("N matches found, all already visible in <project-memory>") rather
            // than a misleading "No results".
            if (outcome.hits.length > 0 || (outcome.suppressedVisible ?? 0) > 0) blocks.push(outcome.text)
            // Contract §9.1: an explicit agent-driven search counts. This is now the ONLY
            // place it can happen — `ctx_memory` has no `search` action (upstream puts
            // retrieval here), and the automatic m[0]/m[1] injection never reaches this
            // lane, so the counter cannot be inflated by surfacing. Telemetry is not
            // correctness: a throwing writer must not fail the read.
            if (outcome.hits.length > 0) {
              try {
                deps.writer?.recordRetrieval({ identity, ids: outcome.hits.map(hit => hit.id) })
              } catch {
                /* scoring/telemetry stats are advisory */
              }
            }
          } else {
            notes.push(`memory: ${outcome.reason}`)
          }
        }
      }

      if (sources.includes('message') && sessionId !== undefined) {
        // Live surface seqs are excluded: they are already in the window, and
        // returning them spends output tokens on what the model just read.
        // Only nodes whose content the model can STILL READ are excluded.
        //
        // Excluding every surface node also hid the ones already replaced by a
        // `[dropped §N§]` placeholder — whose text is gone from the window. Those are
        // precisely the messages worth finding by search, so the filter was inverted for
        // them: the model could not search for what it could no longer see.
        //
        // Upstream fixes the same class with `includeDroppedTailMessages: true` in
        // `tools/ctx-search/tools.ts` (v0.49.93+). We can decide it exactly per node
        // because `SurfaceNode.isPlaceholder` already says whether the text was reclaimed.
        const live = new Set<number>()
        try {
          const session = exec.agent?.session
          if (session !== undefined) {
            for (const node of enumerateSurfaceNodes(session)) {
              if (node.isPlaceholder) continue
              live.add(node.seq as unknown as number)
            }
          }
        } catch {
          /* no session view: no exclusion, worst case a redundant hit */
        }
        const outcome = await searchMessageHistory(
          deps.sessionQueryOf?.(exec),
          {
            sessionId,
            query,
            limit,
            ...live.size === 0 ? {} : { liveSeqs: live },
            ...range.from === undefined ? {} : { from: range.from },
            ...range.to === undefined ? {} : { to: range.to },
          },
          deps.sessionSearchOf?.(exec),
        )
        if (outcome.ok) {
          if (outcome.hits.length > 0) {
            const rendered = outcome.hits.map((hit, index) =>
              `[${String(index + 1)}] [message] seq=${String(hit.seq)} type=${hit.type}\n${previewText(hit.snippet)}`)
            blocks.push(`History (${String(outcome.hits.length)} hit${outcome.hits.length === 1 ? '' : 's'}):\n\n${rendered.join('\n\n')}`)
          }
        } else if (outcome.reason === 'disabled') {
          notes.push('message history: session search is disabled in this deployment')
        } else {
          notes.push(`message: ${outcome.reason}`)
        }
      }

      if (sources.includes('git_commit')) {
        // Commit history answers "when did this change", which no other lane can:
        // memory holds facts, history holds the conversation, and neither records
        // the repository's own timeline.
        const cwd = exec.agent?.session.header?.cwd
        if (deps.searchCommits === undefined) {
          notes.push('git_commit: this deployment has no commit index')
        } else if (cwd === undefined) {
          notes.push('git_commit: the session exposes no project directory')
        } else {
          const hits = await deps.searchCommits({
            projectPath: cwd,
            query,
            limit,
            ...range.from === undefined ? {} : { from: range.from },
            ...range.to === undefined ? {} : { to: range.to },
          })
          if (hits.length > 0) {
            const rendered = hits.map((hit, index) =>
              `[${String(index + 1)}] [git_commit] ${hit.shortSha} `
              + `${new Date(hit.committedAtMs).toISOString().slice(0, 10)} `
              + `score=${hit.score.toFixed(2)} ${hit.matchType}\n${previewText(hit.message)}`)
            blocks.push(`Commit history (${String(hits.length)} hit${hits.length === 1 ? '' : 's'}):\n\n${rendered.join('\n\n')}`)
          }
        }
      }

      if (sources.includes('primer')) {
        // Primers answer "have we answered this before" — a different question
        // from the other lanes, and the only one whose absence is informative:
        // a project with no primer for a recurring question is a project that
        // keeps re-deriving the same answer.
        const cwd = exec.agent?.session.header?.cwd
        if (deps.searchPrimers === undefined) {
          notes.push('primer: this deployment has no primer index')
        } else if (cwd === undefined) {
          notes.push('primer: the session exposes no project directory')
        } else {
          // Primers are stored under canonical project identity (`git:<sha>` /
          // `dir:<hash>`), not raw `cwd`. Resolve before querying so promoted
          // primers are actually reachable.
          const primerProject = resolveIdentitySpec(cwd) ?? cwd
          const hits = await deps.searchPrimers({ projectPath: primerProject, query, limit })
          if (hits.length > 0) {
            const rendered = hits.map((hit, index) => {
              const answer = hit.answer.trim().length === 0
                // An empty answer is a real state: the question recurs and nobody
                // wrote it down. Saying so is more useful than hiding the hit.
                ? '(asked repeatedly, no answer recorded yet)'
                : previewText(hit.answer)
              return `[${String(index + 1)}] [primer] id=#${String(hit.id)} `
                + `support=${String(hit.totalSupport)} score=${hit.score.toFixed(2)} ${hit.matchType}\n`
                + `Q: ${previewText(hit.question)}\nA: ${answer}`
            })
            blocks.push(`Primers (${String(hits.length)} hit${hits.length === 1 ? '' : 's'}):\n\n${rendered.join('\n\n')}`)
          }
        }
      }

      if (sources.includes('note')) {
        // Notes are a small local table: a substring match over the content is
        // honest and cheap, and there is no ranking to get wrong.
        const cwd = exec.agent?.session.header?.cwd
        const rows = deps.stores.listNotes({
          ...sessionId === undefined ? {} : { sessionId },
          ...cwd === undefined ? {} : { projectPath: cwd },
          status: 'open',
          limit: 50,
        })
        const needle = query.toLowerCase()
        const matched = rows.filter(row => row.content.toLowerCase().includes(needle)).slice(0, limit)
        if (matched.length > 0) {
          const now = Date.now()
          const rendered = matched.map((row, index) =>
            `[${String(index + 1)}] [note] id=#${String(row.id)} status=${row.status} age=${ageOf(now - row.createdAt)}\n${previewText(row.content)}`)
          blocks.push(`Notes (${String(matched.length)} hit${matched.length === 1 ? '' : 's'}):\n\n${rendered.join('\n\n')}`)
        }
      }

      deps.journal?.info('tool-call', `ctx_search: ${String(blocks.length)} lane(s) matched`, {
        tool: 'ctx_search',
        query,
        sources,
        blocks: blocks.length,
        ms: Date.now() - startedAt,
        notes,
      }, sessionId)

      if (blocks.length === 0) {
        return {
          lines: [
            `No results for "${query}" across ${sources.join(', ')}.`,
            ...notes.map(note => `(${note})`),
          ],
          empty: true,
        }
      }
      return {
        lines: [
          ...blocks,
          ...notes.length === 0 ? [] : ['', ...notes.map(note => `(${note})`)],
        ],
      }
    },
  })
}

/**
 * `ctx_note` — the pending-intention queue.
 *
 * What this is NOT: a second memory store. A note is a thing you mean to come
 * back to WITH its findings attached; it is expected to go stale and be
 * dismissed, and nothing depends on it. Durable facts, rules and configuration
 * belong in memory (`ctx_memory`), where the injected baseline keeps them
 * alive. Upstream states the same boundary in the tool description, and the
 * distinction is the only reason the two stores are separate.
 */
export interface NoteToolDeps {
  readonly defineTool: ToolBridgeDeps['defineTool']
  readonly journal?: Journal
  readonly stores: AdapterStores
  /** Records the note's anchor ordinal (the newest indexed message). */
  readonly anchorOrdinalOf?: (exec?: MemoryToolRunContext) => number | undefined
}

const NOTE_READ_LIMIT = 25
const DISMISS_FOOTER = 'To dismiss a stale note: ctx_note(action="dismiss", note_ids=[N])'

export function defineCtxNoteTool(deps: NoteToolDeps): unknown {
  const defineTool = deps.defineTool
  return defineTool<{
    readonly action: string
    readonly content?: string
    readonly note_ids?: readonly number[]
    readonly surface_condition?: string
    readonly filter?: string
    readonly limit?: number
    readonly offset?: number
  }>({
    name: 'ctx_note',
    description:
      'Session notes are pending intentions: work you intend to return to, with its findings attached. '
        // The local port had kept only the negative half of upstream's guidance
        // ("don't use notes for ...") and dropped the four positive triggers.
        // A tool description made only of prohibitions teaches the model to
        // avoid the tool: measured 2 calls in 56,090, one of them the smoke
        // test that created the sole surviving note. Restored verbatim.
        + 'Use notes for: '
        + '- A finding to revisit when you return to the intended work. '
        + '- A decision with its reasoning, when follow-up work remains. '
        + '- A backlog item with evidence already found. '
        + '- Something the user explicitly asks you to note. '
        + 'Do NOT use notes for: the next few steps (keep working), an active plan, a restart/crash '
        + 'cushion, or a plain record of how things stand that you do not intend to act on — that goes '
        + 'stale silently; a fact worth keeping is memory, the rest is nothing. '
        + 'Active work belongs in todos; if the detail already lives in a file, note the path instead '
        + 'of copying it; durable facts belong in ctx_memory. '
        + 'The first line is the title (under 80 chars), followed by detail. '
        + 'Actions: write (content), '
        + 'read (one short row per note — `#id · age · title`, newest first; pass note_ids for full '
        + 'bodies; filter all|active|pending|ready|dismissed selects a status, limit/offset page a long '
        + 'queue), '
        + 'update (note_ids exactly one + content and/or surface_condition; a smart note can be '
        + 're-parked under a new condition), '
        + 'dismiss (1..50 ids — retire a note when its work lands or is abandoned; a queue you never '
        + 'dismiss from stops being read). '
        // Smart notes: the declarative condition lane. Documented with the exact
        // grammar because a condition that does not parse is rejected at write
        // time, and the agent should not have to discover the set by trial.
        + 'A note written with `surface_condition` is a SMART note: it stays parked and a maintenance '
        + 'tick re-checks the condition, surfacing the note only when it holds. The condition is data, '
        + 'not code — one of: file-exists(path), file-contains(path, text), git-head(sha-prefix), '
        + 'git-tag-matches(regex), http-status(url, code), http-body-contains(url, text). Paths are '
        + 'relative to the project root and may not escape it. Use this instead of asking the user to '
        + 'remind you, when the thing you are waiting for is externally observable.',
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['write', 'read', 'update', 'dismiss'],
        description: 'write | read | update | dismiss.',
      },
      content: {
        type: 'string',
        description: 'Note text for write/update: first line is the title (under 80 chars), then detail.',
      },
      note_ids: {
        type: 'array',
        items: { type: 'integer' },
        description: 'Note ids: one for update, 1-50 for dismiss, or 1-50 to read full bodies. Omit or [] for write/plain read.',
      },
      surface_condition: {
        type: 'string',
        description: 'Makes this a smart note parked until an external predicate holds: file-exists(path), file-contains(path, text), git-head(sha-prefix), git-tag-matches(regex), http-status(url, code), or http-body-contains(url, text).',
      },
      filter: {
        type: 'string',
        enum: ['all', 'active', 'pending', 'ready', 'dismissed'],
        description: 'Read filter: all, active, pending (parked smart notes), ready, dismissed. Default shows active + ready + pending.',
      },
      limit: {
        type: 'integer',
        description: 'Rows per read page (default 25, max 100).',
      },
      offset: {
        type: 'integer',
        description: 'Skip this many rows when paging read results (default 0).',
      },
    },
    output: {
      schema: { type: 'json' },
      render: (_args, value) => {
        const payload = value as {
          lines?: string[]
          reason?: string
          outcome?: string
          detail?: string
        }
        if (payload.reason !== undefined) return ackText([`Notes unavailable: ${payload.reason}`])
        if (payload.outcome !== undefined) {
          return ackText([payload.outcome, ...payload.detail === undefined ? [] : [payload.detail]])
        }
        const lines = payload.lines ?? []
        return ackText(lines.length === 0 ? ['No notes.'] : lines)
      },
    },
    async execute(args, exec) {
      const startedAt = Date.now()
      const sessionId = sessionIdOf(exec)
      const action = typeof args.action === 'string' ? args.action : 'read'
      const cwd = exec.agent?.session.header?.cwd
      const now = Date.now()
      const ids = Array.isArray(args.note_ids)
        ? args.note_ids.filter((id): id is number => typeof id === 'number' && Number.isInteger(id))
        : []
      const finish = (payload: Record<string, unknown>): Record<string, unknown> => {
        deps.journal?.info('tool-call', `ctx_note ${action}`, {
          tool: 'ctx_note',
          action,
          count: Array.isArray(payload.lines) ? (payload.lines as string[]).length : ids.length,
          ms: Date.now() - startedAt,
          ok: payload.reason === undefined,
        }, sessionId)
        return payload
      }

      if (action === 'write') {
        const content = typeof args.content === 'string' ? args.content.trim() : ''
        if (content.length === 0) return finish({ reason: 'write needs content' })
        const anchor = deps.anchorOrdinalOf?.(exec)
        // A smart note is parked until its condition holds. The condition is
        // validated HERE, before the row exists: a malformed one must fail loudly
        // at write time rather than park a note that can never wake.
        const rawCondition = typeof args.surface_condition === 'string'
          ? args.surface_condition.trim()
          : ''
        let smart: { source: string; nextCheckAt: number } | undefined
        if (rawCondition.length > 0) {
          if (cwd === undefined) {
            return finish({ reason: 'a surface_condition needs a session with a project directory' })
          }
          try {
            const parsed = parseSurfaceCondition(rawCondition)
            // Paths are resolved now, not at check time: an escaping path is a
            // write-time mistake and must not become a stored note.
            for (const arg of parsed.kind.startsWith('file-') ? [parsed.args[0] as string] : []) {
              resolveInsideRoot(cwd, arg)
            }
            smart = {
              source: parsed.source,
              nextCheckAt: nextSurfaceCheckAt(undefined, now),
            }
          } catch (error) {
            if (error instanceof SurfaceConditionError) {
              return finish({ reason: `surface_condition rejected: ${error.message}` })
            }
            throw error
          }
        }
        const row = deps.stores.createNote({
          content,
          ...sessionId === undefined ? {} : { sessionId },
          ...cwd === undefined ? {} : { projectPath: cwd },
          ...anchor === undefined ? {} : { anchorOrdinal: anchor },
          ...smart === undefined ? {} : { surfaceCondition: smart.source, nextCheckAt: smart.nextCheckAt },
        }, now)
        return finish({
          outcome: smart === undefined
            ? `Saved note #${String(row.id)}.`
            : `Saved smart note #${String(row.id)}, parked until: ${smart.source}`,
        })
      }

      const isNoteInScope = (row: NoteRow): boolean => {
        if (sessionId !== undefined && row.sessionId === sessionId) return true
        if (cwd !== undefined && row.projectPath !== null && row.projectPath === cwd) return true
        if (cwd !== undefined && row.projectPath !== null) {
          const identity = resolveIdentitySpec(cwd)
          if (identity !== undefined && row.projectPath === identity) return true
        }
        return sessionId === undefined && cwd === undefined
      }

      if (action === 'read') {
        if (ids.length > 0) {
          const lines: string[] = []
          for (const id of ids) {
            const row = deps.stores.getNote(id)
            if (row === undefined || !isNoteInScope(row)) {
              lines.push(`#${String(id)}: no such note.`)
              continue
            }
            lines.push(`#${String(row.id)} · ${ageOf(now - row.createdAt)} · ${row.status}`)
            lines.push(row.content)
            lines.push('')
          }
          return finish({ lines })
        }
        // Default: active session notes plus every current smart note (both
        // `ready` and `pending`), matching upstream `ctx_note` read so a parked
        // smart note never looks missing when the agent lists its notes.
        const filter = typeof args.filter === 'string' ? args.filter : undefined
        const status: 'open' | 'all' | NoteRow['status'] = (() => {
          switch (filter) {
            case 'all': return 'all'
            case 'active': return 'active'
            case 'dismissed': return 'dismissed'
            case 'pending': return 'pending'
            case 'ready': return 'ready'
            default: return 'open'
          }
        })()
        const pageLimit = typeof args.limit === 'number' && Number.isInteger(args.limit)
          ? Math.max(1, Math.min(100, args.limit))
          : NOTE_READ_LIMIT
        const pageOffset = typeof args.offset === 'number' && Number.isInteger(args.offset)
          ? Math.max(0, args.offset)
          : 0
        const rows = status === 'all'
          // 'all' spans dismissed rows too, which `listNotes` expresses as an
          // absent status (no WHERE clause) rather than a status value.
          ? deps.stores.listNotes({
            ...sessionId === undefined ? {} : { sessionId },
            ...cwd === undefined ? {} : { projectPath: cwd },
            limit: pageLimit,
            offset: pageOffset,
          })
          : deps.stores.listNotes({
            ...sessionId === undefined ? {} : { sessionId },
            ...cwd === undefined ? {} : { projectPath: cwd },
            status,
            limit: pageLimit,
            offset: pageOffset,
          })
        if (rows.length === 0) return finish({ lines: [] })
        const lines = rows.map(row => {
          // Upstream measures note age/staleness from the last touch.
          const touchedAt = row.updatedAt > 0 ? row.updatedAt : row.createdAt
          const stale = now - touchedAt > 30 * 24 * 3600 * 1000 ? ' (stale)' : ''
          const statusTag = row.status === 'active' ? '' : ` · ${row.status}`
          const first = row.content.split('\n')[0]?.trim() ?? ''
          const title = first.length > 80 ? `${first.slice(0, 79)}…` : first
          return `#${String(row.id)} · ${ageOf(now - touchedAt)} · ${title}${statusTag}${stale}`
        })
        // The footer only points at a next page when the page came back full:
        // an offset past the end would otherwise advertise rows that do not exist.
        if (rows.length >= pageLimit) {
          lines.push('', `Next page: ctx_note(action="read", offset=${String(pageOffset + pageLimit)}).`)
        }
        lines.push('', DISMISS_FOOTER)
        return finish({ lines })
      }

      if (action === 'update') {
        if (ids.length !== 1) return finish({ reason: 'update needs exactly one note id' })
        const content = typeof args.content === 'string' ? args.content.trim() : ''
        const rawCondition = typeof args.surface_condition === 'string' ? args.surface_condition.trim() : ''
        if (content.length === 0 && rawCondition.length === 0) {
          return finish({ reason: 'update needs content and/or surface_condition' })
        }
        const existing = deps.stores.getNote(ids[0]!)
        if (existing === undefined || !isNoteInScope(existing)) {
          return finish({ reason: `no note #${String(ids[0])}` })
        }
        if (rawCondition.length > 0) {
          if (existing.type !== 'smart') {
            return finish({ reason: 'surface_condition can only update an existing smart note' })
          }
          let condition: string
          try {
            const parsed = parseSurfaceCondition(rawCondition)
            const projectRoot = existing.projectPath ?? cwd
            if (parsed.kind.startsWith('file-') && projectRoot === undefined) {
              return finish({ reason: 'a file surface_condition needs a project directory' })
            }
            for (const arg of parsed.kind.startsWith('file-') ? [parsed.args[0] as string] : []) {
              resolveInsideRoot(projectRoot as string, arg)
            }
            condition = parsed.source
          } catch (error) {
            if (error instanceof SurfaceConditionError) {
              return finish({ reason: `surface_condition rejected: ${error.message}` })
            }
            throw error
          }
          const row = deps.stores.updateSmartNote(
            ids[0]!,
            {
              ...(content.length > 0 ? { content } : {}),
              surfaceCondition: condition,
              nextCheckAt: nextSurfaceCheckAt(undefined, now),
            },
            now,
          )
          if (row === undefined) return finish({ reason: `no smart note #${String(ids[0])}` })
          return finish({
            outcome: `Updated note #${String(row.id)}:\nCondition: ${condition}`
              + (content.length > 0 ? `\nContent: ${content}` : ''),
          })
        }
        const row = deps.stores.updateNote(ids[0]!, content, now)
        if (row === undefined) return finish({ reason: `no note #${String(ids[0])}` })
        return finish({ outcome: `Updated note #${String(row.id)}.` })
      }

      if (action === 'dismiss') {
        if (ids.length === 0) return finish({ reason: 'dismiss needs at least one note id' })
        if (ids.length > 50) return finish({ reason: 'dismiss takes at most 50 ids at once' })
        const scopedIds = ids.filter(id => {
          const existing = deps.stores.getNote(id)
          return existing !== undefined && isNoteInScope(existing)
        })
        const count = scopedIds.length === 0 ? 0 : deps.stores.retireNotes(scopedIds, 'dismiss', now)
        return finish({ outcome: `Dismissed ${String(count)} note(s).` })
      }

      return finish({ reason: `unknown action "${action}"` })
    },
  })
}
