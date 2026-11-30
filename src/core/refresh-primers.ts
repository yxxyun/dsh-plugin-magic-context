/**
 * `refresh-primers`: re-investigate the answers to standing questions.
 *
 * ## What a primer is
 *
 * A question a user has asked often enough that it stopped being one-off
 * ("how do I run the tests here?", "what gates a release?"). `promote-primers`
 * creates them; this lane keeps their ANSWERS true. A primer whose answer was
 * written months ago is worse than no primer: it is a confident wrong statement
 * that gets recalled without anyone re-checking it.
 *
 * ## Which primers are due
 *
 * Upstream's rule (refresh-primers.ts:74-91), kept verbatim because the sort key
 * is the subtle part:
 *
 *   - the answer is empty, or was never refreshed, or the question was observed
 *     again AFTER the answer was written;
 *   - oldest-refreshed first, and **deliberately not** by `lastObservedAt`.
 *
 * Sorting by observation would keep a hot recurring question permanently at the
 * top and starve every quiet primer — the ones nobody re-asks are exactly the
 * ones whose answers rot unnoticed.
 *
 * ## Orientation: what this adapter cannot port
 *
 * Upstream seeds the investigator with the RAW session episode where the question
 * arose ("a MAP, NOT current truth"), located by message id through
 * `rawProviderFactory` — OpenCode's `opencode.db` or Pi's JSONL.
 *
 * Here a candidate's `source_start_message_id` is a surface-event UUID and the
 * host reads history by `seq`, so there is no id-to-event lookup. The seed comes
 * from `searchEvents(sessionId, question)` instead: the hits are the same
 * enquiry, found by its own words. That is weaker — it finds the question, not
 * necessarily the answer that was given — and the prompt says so.
 */

import { runToolLoop, type ToolLoopTools } from './tool-loop.ts'
import type { Journal } from './journal.ts'
import type { Primer, PrimerCandidate } from './primer-store.ts'

/** How many primers one run refreshes; upstream uses 5. */
export const REFRESH_PRIMERS_PER_RUN = 5
/** Steps the tool loop may take for one standing question. */
const REFRESH_PRIMERS_TOOL_MAX_STEPS = 10

const MAX_TOKENS = 3_000
const DEFAULT_TIMEOUT_MS = 120_000

export interface RefreshPrimersLlm {
  stream(options: {
    readonly provider: string
    readonly model: string
    readonly messages: ReadonlyArray<{ readonly role?: string; readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }> }>
    readonly maxTokens: number
    readonly signal?: AbortSignal
  }): AsyncIterable<unknown>
}

/**
 * What the host can tell us about where a question came from.
 *
 * Takes the whole primer rather than a session id: the `primers` table has no
 * `session_id` column, so the implementation has to reach the session through
 * `sourceCandidateIds`. Putting that traversal behind this seam keeps the task
 * free of store details and lets a test answer with a literal string.
 *
 * An empty result is normal, not a failure: a primer can outlive the session it
 * came from, and the prompt then says "closed book".
 */
export interface PrimerOrientationSource {
  orientation(primer: Primer): Promise<string>
}

export interface RefreshPrimersDeps {
  readonly primers?: readonly Primer[]
  readonly orientation?: PrimerOrientationSource
  readonly llm?: RefreshPrimersLlm
  /**
   * Read-only file tools, when the host offers them.
   *
   * Upstream declares this lane `requiresTools: true` — "needs read-only investigation
   * tools to answer each standing question". A standing question is usually about the
   * code ("why does the scheduler tick twice?"), and answering it from the old answer
   * plus the model's memory is exactly the guess this lane exists to replace.
   *
   * Absent on a tool-less host: the lane runs one completion as before.
   */
  readonly tools?: ToolLoopTools
  readonly route?: { readonly provider: string; readonly model: string }
  readonly journal?: Journal
  readonly now?: number
  readonly timeoutMs?: number
  /** Answers shorter than this are treated as a failed investigation. */
  readonly minAnswerChars?: number
  /**
   * Called once per successful answer.
   *
   * The task does not write: it reports. Keeping the store call out of the pure
   * function is what lets the due-ordering, the prompt and the failure rules be
   * tested without a database.
   */
  readonly onRefreshed?: (primerId: number, answer: string) => void
}

export interface RefreshPrimersOutcome {
  readonly due: number
  readonly refreshed: number
  readonly failed: number
  readonly reason?: 'no-primers' | 'no-route' | 'nothing-due'
}

/** The due list, ordered so a quiet primer is not starved by a hot one. */
export function primersNeedingRefresh(primers: readonly Primer[]): Primer[] {
  return primers
    .filter(primer =>
      primer.answer.trim().length === 0
      || primer.answerRefreshedAt === null
      || (primer.lastObservedAt ?? 0) > primer.answerRefreshedAt)
    .sort((left, right) =>
      (left.answerRefreshedAt ?? 0) - (right.answerRefreshedAt ?? 0)
      || (left.lastObservedAt ?? left.createdAt) - (right.lastObservedAt ?? right.createdAt)
      || left.id - right.id)
    .slice(0, REFRESH_PRIMERS_PER_RUN)
}

/**
 * The investigation prompt.
 *
 * Two properties matter and both are stated to the model in its own words:
 * the orientation is a MAP (it says where the question came from, it is not
 * current truth), and the answer must be checkable — a claim with no file, no
 * command and no code behind it is worse than "unknown", because it will be
 * recalled later without anyone re-reading it.
 */
export function buildRefreshPrompt(
  primer: Primer,
  orientation: string,
): string {
  const header = orientation.trim().length === 0
    ? '### Orientation — none available\nNo session text could be found for this question. Answer from the repository itself; if you cannot verify a claim, say so rather than guessing.'
    : `### Orientation — where this question arose (a MAP, NOT current truth)\n${orientation}\n---\nThe lines above are the conversation where the question first came up. They record what the user asked and what was looked at THEN. They are not the current state of the code.`
  return [
    'You are re-answering a standing question about this repository so the answer stays true.',
    '',
    `### The question\n${primer.question}`,
    '',
    header,
    '',
    '### What to produce',
    '- A short, direct answer: what the reader needs to act, not an essay.',
    '- Ground every claim in something you actually saw — a file, a command, a symbol. Name it.',
    '- If a previous answer below is present, treat it as a CLAIM TO CHECK, not as context to preserve. Keep what still holds, correct what does not, and drop what you could not verify.',
    '- If you cannot verify something, say "unverified" and name what would settle it. An honest gap is better than a confident guess: this answer will be recalled later without anyone re-checking it.',
    ...primer.answer.trim().length === 0 ? [] : ['', '### Previous answer (a claim to check)', primer.answer],
    '',
    'Reply with the answer text only. No preamble, no headings you were not asked for.',
  ].join('\n')
}

/**
 * Run one refresh pass.
 *
 * Serial by design: each primer costs one model call plus an orientation lookup,
 * and five concurrent investigations on a background tick compete for the same
 * provider budget as the user's own turn.
 */
export async function runRefreshPrimersTick(deps: RefreshPrimersDeps): Promise<RefreshPrimersOutcome> {
  const primers = deps.primers ?? []
  if (primers.length === 0) return { due: 0, refreshed: 0, failed: 0, reason: 'no-primers' }
  if (deps.llm === undefined || deps.route === undefined) {
    return { due: 0, refreshed: 0, failed: 0, reason: 'no-route' }
  }

  const due = primersNeedingRefresh(primers)
  if (due.length === 0) return { due: 0, refreshed: 0, failed: 0, reason: 'nothing-due' }

  const minChars = deps.minAnswerChars ?? 12
  let refreshed = 0
  let failed = 0
  for (const primer of due) {
    // An orientation failure must not skip the primer: a closed-book answer that
    // is verified against the repository beats leaving a stale answer in place.
    let orientation = ''
    if (deps.orientation !== undefined) {
      try {
        orientation = await deps.orientation.orientation(primer)
      } catch (error) {
        deps.journal?.warn(
          'dream-refresh-primers',
          `orientation lookup failed for primer ${String(primer.id)}: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }

    const prompt = buildRefreshPrompt(primer, orientation)
    let text = ''
    // Tool mode first: the question is usually about code, and the model can look.
    if (deps.tools !== undefined) {
      try {
        const outcome = await runToolLoop({
          llm: deps.llm as unknown as Parameters<typeof runToolLoop>[0]['llm'],
          tools: deps.tools,
          route: deps.route,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
          maxTokens: MAX_TOKENS,
          maxSteps: REFRESH_PRIMERS_TOOL_MAX_STEPS,
        })
        text = outcome.text
        deps.journal?.info(
          'dream-refresh-primers',
          `primer ${String(primer.id)}[tool]: ${String(outcome.calls.length)} call(s), `
            + `${String(outcome.text.length)} chars`
            + `${outcome.truncated ? ', hit the step ceiling' : ''}`,
          { primer: primer.id, calls: outcome.calls.length, chars: outcome.text.length },
        )
      } catch (error) {
        deps.journal?.warn(
          'dream-refresh-primers',
          `primer ${String(primer.id)}[tool]: ${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    try {
      // A loop that already answered is not asked twice; anything else falls through to
      // the single shot, which is also the tool-less host's only path.
      if (text.trim().length > 0) {
        // answered above
      } else {
      const deadline = new AbortController()
      const timer = setTimeout(() => deadline.abort(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
      try {
        for await (const raw of deps.llm.stream({
          provider: deps.route.provider,
          model: deps.route.model,
          messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
          maxTokens: MAX_TOKENS,
          signal: deadline.signal,
        })) {
          const event = raw as { type?: unknown; text?: unknown }
          if (event.type === 'text-delta' && typeof event.text === 'string') text += event.text
        }
      } finally {
        clearTimeout(timer)
      }
      }
    } catch (error) {
      deps.journal?.warn(
        'dream-refresh-primers',
        `refresh failed for primer ${String(primer.id)}: ${error instanceof Error ? error.message : String(error)}`,
      )
      failed += 1
      continue
    }

    const answer = text.trim()
    // A too-short answer is a failed investigation, not a new answer: storing it
    // would replace a useful (if stale) answer with "I could not determine that",
    // and the row would then count as fresh and never be retried.
    if (answer.length < minChars) {
      deps.journal?.warn('dream-refresh-primers', `primer ${String(primer.id)} produced ${String(answer.length)} chars; keeping the old answer`)
      failed += 1
      continue
    }
    deps.onRefreshed?.(primer.id, answer)
    refreshed += 1
  }

  deps.journal?.info(
    'dream-refresh-primers',
    `refresh-primers: ${String(refreshed)} refreshed, ${String(failed)} failed, ${String(due.length)} of ${String(primers.length)} due`,
    { due: due.length, refreshed, failed },
  )
  return { due: due.length, refreshed, failed }
}

/** Re-exported so the handler and the tests agree on the candidate shape. */
export type { PrimerCandidate }
