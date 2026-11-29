/**
 * `compress-cues`: one mnemonic anchor per memory.
 *
 * ## What a cue is, and what it is not
 *
 * Upstream is explicit: "a compact pidgin anchor that lets a reader recall the
 * full memory at a glance — NOT a sentence, NOT a summary". The difference
 * matters. A summary restates the memory in fewer words; a cue is a set of
 * distinctive tokens whose whole job is to make the reader recall the rest. It
 * is allowed to be ungrammatical and is expected to look like
 *
 *     director.py:707 aspect ← 16/9 constant
 *     ⊘cache write (ABI break)
 *
 * ## Where the text goes
 *
 * Into `memories.mural_cue`, next to the row it summarises, keyed by
 * `mural_cue_hash` = sha256 of the RAW content the cue was compressed from.
 * Deliberately not the normalized hash used for dedup: a cue must die on every
 * edit, including the whitespace and case changes normalization erases.
 *
 * ## What this adapter does NOT port
 *
 * Upstream renders the cues into a PNG (`render-mural.ts`, 4.4k lines across the
 * mural package: a three-column grid, font glyph coverage, vision-token
 * budgeting). That is a presentation layer, and it needs `supportsVision` on the
 * routed model. Here the cues render as a `<mural>` text block in the m[0]
 * sequence whose slot already exists. Same information, no image.
 */

import { createHash } from 'node:crypto'
import type { Journal } from './journal.ts'
import type { MemoryWriter } from './memory-write.ts'

/** One cue's hard budget in codepoints; load-bearing rules get more room. */
export const CUE_BUDGET_HIGH = 90
export const CUE_BUDGET_LOW = 50

export function cueBudgetFor(importance: number): number {
  return importance >= 70 ? CUE_BUDGET_HIGH : CUE_BUDGET_LOW
}

/**
 * The staleness key: sha256 of the raw content the cue was compressed FROM.
 *
 * Passed to the writer with the cue so a memory edited mid-run keeps a hash that
 * no longer matches, and is re-compressed next time — rather than a cue being
 * stored against content it never saw.
 */
export function cueContentHash(content: string): string {
  return createHash('sha256').update(content).digest('hex')
}

export interface CompressCuesLlm {
  stream(options: {
    readonly provider: string
    readonly model: string
    readonly messages: ReadonlyArray<{ readonly role?: string; readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }> }>
    readonly maxTokens: number
    readonly signal?: AbortSignal
  }): AsyncIterable<unknown>
}

export interface CompressCuesDeps {
  readonly writer?: MemoryWriter
  readonly identity?: string
  readonly llm?: CompressCuesLlm
  readonly route?: { readonly provider: string; readonly model: string }
  readonly journal?: Journal
  readonly now?: () => number
  readonly batchSize?: number
  readonly timeoutMs?: number
}

export interface CompressCuesOutcome {
  readonly pool: number
  readonly scanned: number
  readonly written: number
  /** Cues rejected for exceeding the budget or repeating the id. */
  readonly rejected: number
  readonly reason?:
    | 'writer-unavailable' | 'read-only' | 'no-route' | 'empty-pool' | 'llm-failed' | 'parse-failed'
    /**
     * The model was asked and produced no text at all.
     *
     * Distinct from `parse-failed` because the remedy differs: an empty answer means
     * the output budget went somewhere else (reasoning), while a malformed manifest
     * means the prompt produced the wrong shape.
     */
    | 'empty-answer'
    /**
     * The stream ended because the output budget ran out, with no text produced.
     *
     * Upstream's `length-capped` (`hidden-single-shot.ts:154`). Distinct from
     * `empty-answer` because the cause is known and the fix is a number, not a prompt.
     */
    | 'length-capped'
}

const DEFAULT_BATCH = 30
/**
 * Output budget for one batch.
 *
 * 4000 was too small, and the failure it produced was invisible: the model spends
 * budget on `reasoning-delta` events before writing a single `text-delta`, and only
 * the latter is accumulated. Measured 2026-11-29 19:06: the lane reported
 * `parse-failed` with `answerChars: 0` — the model answered nothing at all, because
 * 30 cues over a dense grammar is comfortably more than 4000 tokens of thinking.
 *
 * 16000 was still not enough: measured 2026-11-29 19:41 with that budget,
 * `reasoningChars: 31443` and `answerChars: 0` — roughly 15,700 tokens of thinking,
 * which consumed the whole allowance before the first cue was written.
 *
 * Upstream names this condition explicitly (`hidden-single-shot.ts:154`): "ran out of
 * output budget while reasoning (length-capped at N tokens, no text) — set
 * dreamer.maxTokens or use a low-reasoning model". 32000 doubles the headroom while
 * staying far below the routed model's own ceiling.
 */
const MAX_TOKENS = 32_000
/**
 * Per-call deadline, matching upstream's `CHUNK_TIMEOUT_FLOOR_MS` (240 000).
 *
 * 90 000 was ours and it is short for a model that reasons for ~31 000 characters
 * before writing; a call cut at 90 s reports nothing about where it stopped. Still
 * under the 5-minute dream lease, so a slow call cannot stack behind the next one.
 */
const DEFAULT_TIMEOUT_MS = 240_000

/**
 * The prompt, kept close to upstream's wording.
 *
 * Every rule here earns its place: the budget because an overrun cue is unusable
 * rather than merely long; the verbatim-identifier rule because the identifiers
 * ARE the anchor; the prohibition form because `⊘thing (mechanism)` survives
 * compression while "must not do X because Y" does not.
 */
export const COMPRESS_CUES_PROMPT_HEAD = [
  'You compress project memories into mnemonic mural cues. Each cue is a compact pidgin anchor that lets a reader recall the full memory at a glance — NOT a sentence, NOT a summary. You do not select, rank, group, merge, or reword the underlying facts; you compress each supplied memory into one cue, independently.',
  '',
  '### Cue grammar',
  '- A cue is mnemonic shorthand, not prose. Prefer one to three distinctive tokens plus a relation. Symbols → ← ⊘ ∵ ≺ ≻ ∅ ∀ are allowed when shorter than words.',
  '- Preserve exact identifiers, paths, commands, flags, versions, filenames, hashes, and code tokens VERBATIM. These are the anchor — never abbreviate or paraphrase them.',
  // The number is stated here, not only on each pool line.
  //
  // Upstream puts it in this sentence (`compress-cues-prompt.ts:47`): "hard budget
  // (in characters): 90 when importance >= 70, else 50". Our version said only that
  // the budget was "shown beside each memory", and measured 2026-11-29 the model
  // overran all thirty cues in one run and then produced no manifest at all in the
  // next — a rule the model has to infer from a per-line annotation is a rule it
  // can miss.
  `- Per-cue hard budget (in characters): ${String(CUE_BUDGET_HIGH)} when importance >= 70, else ${String(CUE_BUDGET_LOW)}. Exceeding the budget makes the cue unusable, so compress harder rather than overrun.`,
  '- Never put a source memory id (e.g. #7863) in a cue.',
  '- XML-escape &, <, >, and quotes in cue text (&amp; &lt; &gt; &quot;).',
  '- A PROHIBITION marks the excluded thing as ⊘thing followed IMMEDIATELY by a terse parenthesised mechanism, e.g. ⊘cache write (ABI break). Keep parentheses balanced. Positive facts must be phrased WITHOUT trigger words (must not / never / without / instead of / exclude).',
  '- Do not invent facts, add commentary, or restate the category. Compress only what the memory says.',
  '',
  '### Output contract',
  'Output ONE XML manifest at the very end and NOTHING else — no narration, no reasoning:',
  '<cues>',
  '<cue id="7863">terse anchor → relation</cue>',
  '</cues>',
  '',
  'Emit exactly one <cue> per memory below, using its id. Close the root. Do not wrap it in a Markdown fence.',
].join('\n')

export interface ParsedCue {
  readonly id: number
  readonly cue: string
}

function unescapeXml(value: string): string {
  return value
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&amp;/g, '&')
}

/**
 * Parse the `<cues>` manifest.
 *
 * Fail-closed on a missing root: a reply truncated by a token cap must never
 * apply a partial prefix, or the last memories in a chunk reliably get a cue
 * that is actually a fragment. Per-cue validation happens on the write path —
 * one bad cue must not reject the chunk.
 */
export function parseCuesManifest(text: string): ParsedCue[] | null {
  const open = text.lastIndexOf('<cues>')
  const close = text.lastIndexOf('</cues>')
  if (open < 0 || close < open) return null
  const body = text.slice(open + 6, close)
  const out: ParsedCue[] = []
  const seen = new Set<number>()
  for (const match of body.matchAll(/<cue id="(\d+)">([\s\S]*?)<\/cue>/g)) {
    const id = Number(match[1])
    if (!Number.isInteger(id) || seen.has(id)) continue
    const cue = unescapeXml((match[2] as string).trim())
    if (cue.length === 0) continue
    seen.add(id)
    out.push({ id, cue })
  }
  return out
}

/** One memory's pool line: category and budget travel with it so the model applies the right shape. */
function renderPoolLine(memory: { id: number; category: string; importance: number; content: string }): string {
  return `[${String(memory.id)}] ${memory.category} importance=${String(memory.importance)} (budget ${String(cueBudgetFor(memory.importance))})\n${memory.content}`
}

export async function runCompressCuesTick(deps: CompressCuesDeps): Promise<CompressCuesOutcome> {
  const now = (deps.now ?? Date.now)()
  const base = { pool: 0, scanned: 0, written: 0, rejected: 0 }
  const writer = deps.writer
  const identity = deps.identity
  if (writer === undefined || identity === undefined || identity.length === 0) {
    return { ...base, reason: 'writer-unavailable' }
  }
  if (writer.status.readOnly === true) return { ...base, reason: 'read-only' }
  if (deps.llm === undefined || deps.route === undefined) return { ...base, reason: 'no-route' }

  // No window, for the reason `map-memories` documents at length: the pool ordering is
  // stable, so a fixed ceiling can never advance past its own edge and the tail is
  // unreachable forever. Measured 2026-11-29 on the second-largest project: a 400-row
  // window held 0 unmapped-but-uncued rows while the project had 913 active memories,
  // so the task reported "every cue is current" about 44% of it.
  const pool = writer.listMemories(identity, { now })
  if (pool.length === 0) return { ...base, reason: 'empty-pool' }

  const cues = writer.muralCueState(identity, pool.map(row => row.id))
  const due = pool
    .filter(row => {
      const state = cues.get(row.id)
      const hash = cueContentHash(row.content)
      // A cue that already failed validation for THIS content is not retried: the
      // same prompt over the same text produces the same unusable answer. The
      // hash is compared so an edited row is eligible again — a latch keyed only
      // on a count would freeze the row against text it never saw.
      if (state !== undefined && (state.rejectionCount ?? 0) >= 2 && state.hash === hash) return false
      // No cue yet, or the cue describes text that has since changed.
      if (state === undefined || state.cue === null || state.hash === null) return true
      return state.hash !== hash
    })
    .slice(0, deps.batchSize ?? DEFAULT_BATCH)
  if (due.length === 0) {
    deps.journal?.info('dream-compress-cues', 'compress-cues: every cue is current', { pool: pool.length })
    return { ...base, pool: pool.length }
  }

  const prompt = COMPRESS_CUES_PROMPT_HEAD
    + `\n\n### Memory pool to compress\n${due.map(renderPoolLine).join('\n\n')}`

  let text = ''
  let reasoningChars = 0
  let finishKind: string | undefined
  try {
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
        // Counted, not accumulated. A run that reasons for thousands of tokens and
        // then stops has produced no answer, and without this number the journal could
        // not tell it apart from a model that returned a fenced or truncated manifest
        // — all three used to read as `parse-failed`.
        else if (event.type === 'reasoning-delta' && typeof event.text === 'string') reasoningChars += event.text.length
        else if (event.type === 'finish') {
          // The provider's own verdict on why the stream ended. `length` with no text
          // is upstream's `length-capped` case: the budget went into reasoning.
          const reason = (event as { reason?: { kind?: unknown } }).reason
          finishKind = typeof reason?.kind === 'string' ? reason.kind : undefined
        }
      }
    } finally {
      clearTimeout(timer)
    }
  } catch (error) {
    deps.journal?.warn('dream-compress-cues', `compress-cues: call failed: ${error instanceof Error ? error.message : String(error)}`)
    return { ...base, pool: pool.length, reason: 'llm-failed' }
  }

  const parsed = parseCuesManifest(text)
  if (parsed === null) {
    // Record what came back, not just that it did not parse.
    //
    // Measured 2026-11-29: the same build wrote 30/30 cues for one project and then
    // failed twice in a row for another — once with every cue over budget, once with
    // no manifest at all. "no complete <cues> manifest" cannot tell a truncated
    // answer from a fenced one from a model that narrated instead, and those need
    // different fixes. `answerHead` is the evidence that decides which.
    // An empty answer is its own failure, not a parse failure: the model was asked,
    // consumed budget, and produced nothing. Measured 2026-11-29 19:06 — 0 answer
    // chars with 30 cues in the prompt — which is the signature of the token budget
    // being spent on reasoning before any visible output.
    deps.journal?.warn(
      'dream-compress-cues',
      text.length === 0
        ? 'compress-cues: the model returned no text at all, nothing applied'
        : 'compress-cues: no complete <cues> manifest, nothing applied',
      {
      batch: due.length,
      answerChars: text.length,
      reasoningChars,
      answerHead: text.slice(0, 500),
      tail: text.slice(-200),
      hasOpenTag: text.includes('<cues>'),
      hasCloseTag: text.includes('</cues>'),
      hasFence: text.includes('```'),
      maxTokens: MAX_TOKENS,
      finishKind,
      },
    )
    // `length` with no text is the diagnosis upstream spells out: the whole output
    // budget went into reasoning. Naming it separately means the next reader does not
    // have to infer it from a character count.
    return {
      ...base,
      pool: pool.length,
      scanned: due.length,
      reason: text.length > 0
        ? 'parse-failed'
        : finishKind === 'length' ? 'length-capped' : 'empty-answer',
    }
  }

  const byId = new Map(due.map(row => [row.id, row]))
  let written = 0
  let rejected = 0
  // The over-budget cues themselves, so a run that rejects the whole batch says HOW
  // far over it went. Without this the summary `30 over budget` cannot distinguish
  // "the model wrote sentences" from "the budget is too small for this corpus".
  const overBudget: { id: number; budget: number; length: number; head: string }[] = []
  for (const cue of parsed) {
    const row = byId.get(cue.id)
    // A cue for an id that was not in the pool is dropped: the model must not
    // reach rows it was not shown.
    if (row === undefined) continue
    const budget = cueBudgetFor(row.importance)
    // Over-budget is a rejection, not a truncation: a cue cut to fit loses
    // exactly the tail that made it recallable.
    if ([...cue.cue].length > budget) {
      writer.recordCueRejection({ identity, memoryId: row.id, contentHash: cueContentHash(row.content) })
      rejected += 1
      // Keep the first few so the journal shows the shape of the miss.
      if (overBudget.length < 5) {
        overBudget.push({ id: row.id, budget, length: [...cue.cue].length, head: cue.cue.slice(0, 80) })
      }
      continue
    }
    writer.setMuralCue({
      identity,
      memoryId: row.id,
      cue: cue.cue,
      // The hash of the content that was ACTUALLY compressed. If the row was
      // edited during this run, storing the prompt-time hash leaves it unequal to
      // the current content, so the cue is treated as stale and redone.
      contentHash: cueContentHash(row.content),
      now,
    })
    written += 1
  }

  deps.journal?.info(
    'dream-compress-cues',
    `compress-cues: ${String(written)} cues written, ${String(rejected)} over budget, `
      + `${String(due.length)} of ${String(pool.length)} examined`,
    { pool: pool.length, scanned: due.length, written, rejected, ...overBudget.length === 0 ? {} : { overBudget } },
  )
  return { pool: pool.length, scanned: due.length, written, rejected }
}
