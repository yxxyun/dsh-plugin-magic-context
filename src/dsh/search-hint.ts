/**
 * Auto-search hint — proactive recall aligned with upstream opencode Magic
 * Context (`auto-search-diagnostics.ts` + `auto-search-hint.ts` +
 * `auto-search-runner.ts`).
 *
 * When a new user turn arrives, strip plugin/host markup from the prompt,
 * search memories + git commits + past messages (hybrid FTS + stored vectors
 * when available, never counting retrievals), score every candidate with
 * upstream's unboosted `autoSearchRelevance` (against full memory content, not
 * the 220-char preview), gate on `scoreThreshold` (default 0.6), sort survivors
 * by relevance, compress fragments with caveman-ultra, and attach up to 3
 * fragments (~80 chars each, ≤800 chars total). Memory fragments render the
 * 220-char preview, matching upstream's `result.content`.
 *
 * One deliberate difference from upstream:
 *
 * - **Carrier.** Upstream appends the hint to the user message itself; this
 *   adapter never edits the user's text (one durable surface, and the title
 *   derives from the first `source: 'user'` message). The hint instead travels
 *   as its own user-role message INSIDE the admitted batch (`decision.messages`),
 *   which the host persists verbatim after its own system-prompt commits
 *   (2026-10-09 protected-head fix).
 *
 * Fail-open everywhere: a hint is an optimisation, and no turn may fail over it.
 */
import { randomUUID } from 'node:crypto'
import { cavemanCompress, type CavemanWordRules } from '../core/caveman.ts'
import { memoryHintContentOf, type MemorySearchHit } from '../core/memory-search.ts'
import {
  cleanSearchText,
  hintKeywordRelevance,
  matchedSearchSnippet,
  removeNestedBlocks,
} from '../core/search-text.ts'
import type { Journal } from '../core/journal.ts'
import { magicContextSource, type UserMessage } from './seams.ts'

/** Upstream's limits (auto-search-hint.ts / auto-search-runner.ts). */
export const HINT_MAX_FRAGMENTS = 3
export const HINT_FRAGMENT_CHARS = 80
export const HINT_MAX_CHARS = 800
/** Upstream's deadline (`AUTO_SEARCH_TIMEOUT_MS` in `auto-search-deadline.ts`). */
export const HINT_TIMEOUT_MS = 1_000
/** Upstream's default relevance threshold (`memory.auto_search.score_threshold`). */
export const HINT_SCORE_THRESHOLD = 0.6
/** Upstream's default minimum prompt length (`memory.auto_search.min_prompt_chars`). */
export const HINT_MIN_PROMPT_CHARS = 20
/** Upstream's candidate pool size (`auto-search-runner.ts` `limit: 10`). */
export const HINT_SEARCH_LIMIT = 10

const MS_PER_DAY = 24 * 60 * 60 * 1000

export interface GitCommitHintCandidate {
  readonly source: 'git_commit'
  readonly sha: string
  readonly shortSha: string
  readonly message: string
  readonly committedAtMs: number
  readonly score: number
  readonly matchType: 'hybrid' | 'fts' | 'semantic'
  readonly relevanceScore?: number
}

export interface MessageHintCandidate {
  readonly source: 'message'
  readonly seq: number
  readonly type: string
  readonly time: number
  readonly content: string
  readonly score: number
  readonly relevanceScore?: number
}

export type MemoryHintCandidate = MemorySearchHit & {
  readonly source?: 'memory'
  readonly relevanceScore?: number
}

export type SearchHintCandidate =
  | MemoryHintCandidate
  | GitCommitHintCandidate
  | MessageHintCandidate

export interface SearchHintOptions {
  readonly query?: string
  readonly maxFragments?: number
  readonly fragmentChars?: number
  readonly wordRules?: CavemanWordRules
  readonly now?: number
}

function truncate(text: string, limit: number): string {
  const normalized = text.replace(/\s+/g, ' ').trim()
  return normalized.length <= limit ? normalized : `${normalized.slice(0, Math.max(0, limit - 1)).trimEnd()}…`
}

function formatAge(committedAtMs: number, nowMs: number): string {
  const delta = nowMs - committedAtMs
  if (delta < 0) return 'future'
  const days = Math.floor(delta / MS_PER_DAY)
  if (days <= 0) return 'today'
  if (days === 1) return '1d ago'
  if (days < 30) return `${String(days)}d ago`
  const months = Math.floor(days / 30)
  if (months === 1) return '1mo ago'
  if (months < 12) return `${String(months)}mo ago`
  const years = Math.floor(days / 365)
  return years === 1 ? '1y ago' : `${String(years)}y ago`
}

/**
 * Strip plugin-owned injections and XML/HTML markup from a user prompt before
 * length gating and searching (upstream `auto-search-runner.ts:extractUserPromptText`).
 */
export function extractUserPromptText(rawText: string): string {
  return removeNestedBlocks(rawText, ['system-reminder'])
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<\/?[a-zA-Z][^<>]*>/g, '')
    .replace(/§\d+§\s*/g, '')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function hasStackedAugmentation(rawText: string): boolean {
  return rawText.includes('<ctx-search-hint>') || rawText.includes('<ctx-search-auto>')
}

function candidateContent(candidate: SearchHintCandidate): string {
  if (candidate.source === 'git_commit') return candidate.message
  if (candidate.source === 'message') return candidate.content
  return memoryHintContentOf(candidate)
}

/**
 * Unboosted relevance used by the automatic-hint threshold (upstream
 * `auto-search-diagnostics.ts:autoSearchRelevance`).
 *
 * Non-semantic matches (FTS / hybrid / messages) are scored by absolute
 * keyword/CJK-bigram coverage against the FULL content rather than trusting
 * retrieval rank (`1/(rank+1)`). Pure semantic matches keep their cosine score
 * (already scaled by `SINGLE_SOURCE_PENALTY = 0.8`).
 */
export function autoSearchRelevance(query: string, candidate: SearchHintCandidate): number {
  const content = candidateContent(candidate)
  if (cleanSearchText(content).length === 0) return 0
  if (candidate.source === 'message' || candidate.matchType !== 'semantic') {
    return hintKeywordRelevance(query, content)
  }
  return candidate.score
}

/**
 * Filter candidates at or above `threshold` and stably sort survivors by
 * relevance descending (upstream `auto-search-hint.ts:selectAutoSearchResults`).
 *
 * Preserves the original candidate object references (important for the
 * `WeakMap` full-content side table on `MemorySearchHit`).
 */
export function selectAutoSearchResults<T extends SearchHintCandidate>(
  results: readonly T[],
  threshold: number,
  query?: string,
): T[] {
  const relevanceOf = new Map<T, number>()
  const scoreFor = (result: T): number => {
    const cached = relevanceOf.get(result)
    if (cached !== undefined) return cached
    const computed = result.relevanceScore
      ?? (query !== undefined ? autoSearchRelevance(query, result) : result.score)
    relevanceOf.set(result, computed)
    return computed
  }
  return results
    .filter(result => scoreFor(result) >= threshold)
    .sort((left, right) => scoreFor(right) - scoreFor(left))
}

function renderFragment(
  result: SearchHintCandidate,
  charCap: number,
  wordRules: CavemanWordRules,
  query: string,
  nowMs: number,
): string {
  if (result.source === 'git_commit') {
    const firstLine = result.message.split(/\r?\n/)[0] ?? result.message
    const subject = cleanSearchText(firstLine)
    if (subject.length === 0) return ''
    const body = truncate(subject, Math.max(10, charCap - 20))
    return `commit ${result.shortSha} ${formatAge(result.committedAtMs, nowMs)}: ${body}`
  }
  if (result.source === 'message') {
    const passage = query.length > 0
      ? matchedSearchSnippet(result.content, query, charCap)
      : cleanSearchText(result.content)
    const compressed = cavemanCompress(passage, 'ultra', wordRules)
    return truncate(compressed, charCap)
  }
  // Upstream renders `result.content` (the 220-char preview); full content is
  // only for scoring, so long memories keep their preview-derived fragment.
  const compressed = cavemanCompress(cleanSearchText(result.preview), 'ultra', wordRules)
  return truncate(compressed, charCap)
}

/**
 * Render the hint entry, or null when there is nothing worth saying.
 * Does NOT enforce score thresholds or prompt-length gates — callers apply
 * `selectAutoSearchResults` first (matching upstream `buildAutoSearchHint`).
 * @param hits - threshold-filtered search candidates.
 * @param options - fragment count, per-fragment char cap, query and word rules.
 * @returns the `<ctx-search-hint>` block, bounded by {@link HINT_MAX_CHARS}.
 */
export function buildSearchHint(
  hits: readonly SearchHintCandidate[],
  options: SearchHintOptions = {},
): string | null {
  const maxFragments = Math.max(1, options.maxFragments ?? HINT_MAX_FRAGMENTS)
  const fragmentChars = Math.max(20, options.fragmentChars ?? HINT_FRAGMENT_CHARS)
  const wordRules = options.wordRules ?? 'english'
  const query = options.query ?? ''
  const nowMs = options.now ?? Date.now()
  const lines: string[] = []
  for (const hit of hits.slice(0, maxFragments)) {
    const fragment = renderFragment(hit, fragmentChars, wordRules, query, nowMs)
    if (fragment.length === 0) continue
    lines.push(`- ${fragment}`)
  }
  if (lines.length === 0) return null
  const header = lines.length === 1
    ? 'Your memory may contain 1 related fragment:'
    : `Your memory may contain ${String(lines.length)} related fragments:`
  const footer = 'If the fragments above seem relevant to the current request, you may run ctx_search '
    + 'to retrieve full context. Otherwise ignore.'
  const body = [header, ...lines, footer].join('\n')
  const wrapped = `<ctx-search-hint>\n${body}\n</ctx-search-hint>`
  if (wrapped.length <= HINT_MAX_CHARS) return wrapped
  const overflow = wrapped.length - HINT_MAX_CHARS
  const trimmed = body.slice(0, Math.max(0, body.length - overflow - 1)).trimEnd()
  return `<ctx-search-hint>\n${trimmed}…\n</ctx-search-hint>`
}

/**
 * One hint per user turn. preStep runs once per model request, so a turn with
 * tool calls would otherwise append the same hint at every step.
 */
export class SearchHintTracker {
  private readonly turns = new Map<string, string>()

  /**
   * Claim the right to hint for one turn.
   * @param sessionId - the session the turn belongs to.
   * @param turnKey - the newest user message id (stable across this turn's steps).
   * @returns true when this turn has not been hinted yet.
   */
  claim(sessionId: string, turnKey: string): boolean {
    if (this.turns.get(sessionId) === turnKey) return false
    this.turns.set(sessionId, turnKey)
    if (this.turns.size > 64) {
      const oldest = this.turns.keys().next().value
      if (oldest !== undefined) this.turns.delete(oldest)
    }
    return true
  }

  /** Forget a session (its hints restart from scratch). */
  forget(sessionId: string): void {
    this.turns.delete(sessionId)
  }
}

export interface SearchHintDeps {
  /** `lane.searchForSession`; undefined turns the lane off. */
  readonly search: ((
    session: unknown,
    query: string,
    limit: number,
    signal?: AbortSignal,
  ) => Promise<readonly SearchHintCandidate[]>) | undefined
  readonly journal?: Journal
  readonly tracker?: SearchHintTracker
  readonly minChars?: number
  readonly scoreThreshold?: number
  readonly limit?: number
  readonly timeoutMs?: number
  readonly wordRules?: CavemanWordRules
  readonly now?: () => number
}

export type SearchHintOutcome =
  | { readonly action: 'hinted'; readonly hits: number; readonly text: string; readonly message: UserMessage }
  | { readonly action: 'quiet'; readonly reason: 'too-short' | 'not-a-prompt' | 'already-hinted' | 'no-hits' | 'below-threshold' | 'lane-off' }
  | { readonly action: 'failed'; readonly reason: 'timeout' | 'search-failed' }

/**
 * Bound one search by the upstream deadline and abort its in-flight work on
 * expiry, so a slow host index cannot keep running behind later turns.
 */
async function withDeadline<T>(work: (signal: AbortSignal) => Promise<T>, timeoutMs: number): Promise<T | undefined> {
  const controller = new AbortController()
  let timer: ReturnType<typeof setTimeout> | undefined
  try {
    return await Promise.race([
      Promise.resolve()
        .then(() => work(controller.signal))
        .then(result => controller.signal.aborted ? undefined : result),
      new Promise<undefined>(resolve => {
        timer = setTimeout(() => {
          controller.abort()
          resolve(undefined)
        }, timeoutMs)
      }),
    ])
  } finally {
    if (timer !== undefined) clearTimeout(timer)
  }
}

/**
 * Build the hint's durable message delivered inside the admitted batch.
 */
export function buildHintMessage(hint: string, hits: number): UserMessage {
  return {
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text: hint }],
    source: magicContextSource(
      `Magic Context · ${String(hits)} possible memory match(es) — ctx_search for full context`,
    ),
  } as unknown as UserMessage
}

/**
 * Decide whether this turn gets a hint, and build its message when it does.
 * The caller carries the message inside `decision.messages` — the hint never
 * appends to the session directly from here (protected-head incident,
 * 2026-10-09).
 *
 * Every outcome is journaled as `search-hint` so thresholds and near-misses
 * can be audited from telemetry rather than guessed at.
 */
export async function planSearchHint(
  deps: SearchHintDeps,
  input: {
    readonly sessionId: string
    readonly session: unknown
    readonly text: string
    readonly turnKey: string
  },
): Promise<SearchHintOutcome> {
  const now = deps.now ?? Date.now
  const record = (outcome: SearchHintOutcome, detail: Record<string, unknown> = {}): SearchHintOutcome => {
    deps.journal?.info(
      'search-hint',
      `auto-search hint: ${outcome.action === 'quiet' ? outcome.reason : outcome.action}`,
      { action: outcome.action, ...'reason' in outcome ? { reason: outcome.reason } : {}, ...detail, trigger: 'pre-step' },
      input.sessionId,
    )
    return outcome
  }
  if (deps.search === undefined) return record({ action: 'quiet', reason: 'lane-off' })
  const raw = input.text.trim()
  // Stacked augmentation / slash-command check runs on RAW text before
  // stripping, because the stripper removes the exact tags that signal it.
  if (raw.startsWith('/') || hasStackedAugmentation(raw)) {
    return record({ action: 'quiet', reason: 'not-a-prompt' })
  }
  const prompt = extractUserPromptText(input.text)
  const minChars = deps.minChars ?? HINT_MIN_PROMPT_CHARS
  if (prompt.length < minChars) return record({ action: 'quiet', reason: 'too-short' }, { chars: prompt.length })
  if (deps.tracker !== undefined && !deps.tracker.claim(input.sessionId, input.turnKey)) {
    return record({ action: 'quiet', reason: 'already-hinted' })
  }
  const query = prompt
  const threshold = deps.scoreThreshold ?? HINT_SCORE_THRESHOLD
  const started = now()
  let hits: readonly SearchHintCandidate[]
  try {
    const found = await withDeadline(
      signal => deps.search!(input.session, query, deps.limit ?? HINT_SEARCH_LIMIT, signal),
      deps.timeoutMs ?? HINT_TIMEOUT_MS,
    )
    if (found === undefined) return record({ action: 'failed', reason: 'timeout' }, { ms: now() - started })
    hits = found
  } catch (error) {
    return record(
      { action: 'failed', reason: 'search-failed' },
      { detail: error instanceof Error ? error.message : String(error) },
    )
  }
  if (hits.length === 0) return record({ action: 'quiet', reason: 'no-hits' }, { ms: now() - started })

  const relevances = hits.map(hit => hit.relevanceScore ?? autoSearchRelevance(prompt, hit))
  const topRelevance = Number(Math.max(...relevances).toFixed(4))
  const nearMisses = relevances.filter(score => score >= 0.5 && score < threshold).length
  const selected = selectAutoSearchResults(hits, threshold, prompt)
  if (selected.length === 0) {
    return record(
      { action: 'quiet', reason: 'below-threshold' },
      { ms: now() - started, candidates: hits.length, topRelevance, nearMisses, threshold },
    )
  }

  const hint = buildSearchHint(selected, {
    query: prompt,
    wordRules: deps.wordRules,
    now: now(),
  })
  if (hint === null) return record({ action: 'quiet', reason: 'no-hits' }, { ms: now() - started })
  const shown = hint.split('\n').filter(line => line.startsWith('- ')).length
  return record(
    { action: 'hinted', hits: shown, text: hint, message: buildHintMessage(hint, shown) },
    { ms: now() - started, chars: hint.length, hits: shown, candidates: hits.length, topRelevance, threshold },
  )
}
