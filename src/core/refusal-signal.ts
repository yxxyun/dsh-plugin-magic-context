/**
 * Classify a failed model call, so a lane can adapt instead of retrying blind.
 *
 * Every batch-size decision in this adapter so far was made by a human reading a journal
 * line: `empty-answer` at 40 memories meant "halve it", `aborted` meant "the model reasoned
 * past the slice". Upstream makes the same judgement at the HTTP layer
 * (`hooks/magic-context/provider-refusal-count.ts` + `isProviderSizeRefusal`) and reacts by
 * shrinking the next request.
 *
 * The classes below are the ones this adapter can actually distinguish from what the
 * `finish` event carries — `finishKind`, the `LlmFailure`, and the assembled answer:
 *
 *   size-refusal        the provider rejected the request as too large
 *   reasoning-exhausted the output budget went to reasoning and no answer was emitted
 *   timeout             the slice expired before the model stopped
 *   empty               the model finished normally and produced nothing
 *   unknown             a failure with none of the above evidence
 *
 * `undefined` means the call produced an answer — there is nothing to classify.
 */
export type ModelFailureClass =
  | 'size-refusal'
  | 'reasoning-exhausted'
  | 'timeout'
  | 'empty'
  | 'unknown'

export interface ModelFailureInput {
  /** `finish` reason kind: `stop` | `length` | `max-tokens` | `aborted` | `error` | … */
  readonly finishKind?: string | undefined
  /** The `LlmFailure` carried by an `error` finish, if any. */
  readonly failure?: { readonly message?: string } | undefined
  readonly answerChars: number
  readonly reasoningChars?: number
}

/**
 * Phrases providers use when the REQUEST is too large, not when the model misbehaved.
 *
 * Deliberately narrow: a false positive here shrinks the batch for no reason, and a
 * false negative only costs one more failed call.
 */
const SIZE_REFUSAL = /(context (length|window)|prompt is too long|too many tokens|request (is )?too large|maximum context|exceeds? (the )?(model'?s )?context|413)/i

export function classifyModelFailure(input: ModelFailureInput): ModelFailureClass | undefined {
  // An answer means the call worked, whatever the finish reason says: `max-tokens` after a
  // usable answer is a truncated success, and the caller counts characters, not kinds.
  if (input.answerChars > 0) return undefined

  const message = input.failure?.message ?? ''
  if (message.length > 0 && SIZE_REFUSAL.test(message)) return 'size-refusal'

  if (input.finishKind === 'aborted') return 'timeout'

  if (input.finishKind === 'max-tokens' || input.finishKind === 'length') {
    // The two look identical from the outside; what separates them is WHERE the budget
    // went. Reasoning that consumed it is a batch-size problem too, but a different one —
    // the model spent the answer on thinking, so the fix is "fewer items", not "smaller
    // prompt".
    return (input.reasoningChars ?? 0) > 0 ? 'reasoning-exhausted' : 'size-refusal'
  }

  if (input.finishKind === 'error') return message.length > 0 ? 'unknown' : 'unknown'

  // Finished cleanly with nothing to show for it.
  return 'empty'
}

/**
 * The batch size a lane should use next, given its failure streak.
 *
 * Two attempts before shrinking: a single `empty` is often a one-off, and halving on every
 * hiccup would crawl. A `size-refusal` shrinks immediately because the provider already
 * said the request does not fit.
 */
export function batchSizeForStreak(
  base: number,
  streak: { readonly klass: ModelFailureClass | string; readonly count: number } | undefined,
  floor = 5,
): number {
  if (streak === undefined) return base
  if (streak.klass === 'size-refusal') return Math.max(floor, Math.floor(base / 2))
  if (streak.count < 2) return base
  const halved = Math.floor(base / 2 ** Math.min(3, streak.count - 1))
  return Math.max(floor, halved)
}
