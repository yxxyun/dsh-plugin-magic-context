/**
 * Neutral vocabulary shared by the DSH adapter's core logic.
 *
 * NOTHING in `src/core` may import from `@deepseek-ai/*`. The DSH contact
 * surface lives entirely in `src/dsh/`; translation between the two
 * vocabularies happens there. This is the upgrade-insulation contract:
 * when DSH iterates, only `src/dsh/` changes; when Magic Context core is
 * wired in (Phase 1+), it is consumed through its existing host seams and
 * this package's stores, never through DSH types.
 */

/** Stable message identity inside one session (DSH MessageId today). */
export type NeutralMessageId = string

/** The one error-to-text spelling: every catch that logs or journals a
 * failure composes its message through this, never by re-testing the shape. */
export function errText(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/** Stable tool-call identity inside one session (DSH ToolCallId today). */
export type NeutralCallId = string

/** What a §N§ tag was allocated for. */
export type TagTarget =
  | { kind: 'user-message'; messageId: NeutralMessageId }
  | { kind: 'tool-result'; callId: NeutralCallId }

/** A persisted §N§ tag allocation. */
export interface TagRecord {
  readonly sessionId: string
  readonly tagNumber: number
  readonly target: TagTarget
  readonly createdAt: number
}

/** One recorded provider usage sample (anchored to the durable event). */
export interface UsageRecord {
  readonly sessionId: string
  readonly seq: number
  readonly turn: number
  readonly step: number
  readonly provider: string
  readonly model: string
  readonly inputTokens?: number
  readonly outputTokens?: number
  readonly cacheReadTokens?: number
  readonly cacheWriteTokens?: number
  readonly recordedAt: number
}

/**
 * One content block on an llm-seam message.
 *
 * The tool fields exist because a tool loop has to send the assistant's
 * `tool-call` blocks back and answer them with `tool-result` blocks; a provider
 * rejects a conversation where a call id has no matching result. They were
 * absent while every seam caller was single-shot, and adding them here is what
 * keeps the wire shape in one place instead of letting a loop invent its own.
 */
export interface LlmSeamBlock {
  readonly type: string
  readonly text?: string
  /** `tool-call` / `tool-result`: the provider-issued correlation id. */
  readonly id?: string
  /** The tool's name, echoed on both sides of the pair. */
  readonly name?: string
  /** `tool-call` only: the raw JSON string the model produced. */
  readonly arguments?: string
  /** `tool-result` only: the call failed, and `text` explains how. */
  readonly isError?: boolean
}

/** The message shape the host llm seam accepts: content is a BLOCK ARRAY —
 * the host calls `content.some(...)`, so a bare string throws there
 * ("content.some is not a function"). That is exactly how the maintenance
 * verify lane failed its first six live ticks without any log line; the seam
 * types now refuse that shape at the source. */
export interface LlmSeamMessage {
  readonly role?: unknown
  readonly content: readonly LlmSeamBlock[]
  /**
   * `tool` messages only: the call this message answers.
   *
   * The host's `createToolResultMessage` puts the correlation id HERE, on the
   * message, not on a content block (`dsh-llm/lib/types/message.js:88`), and the
   * adapter reads it from here when it builds `tool_call_id`
   * (`dsh-opencode-go/lib/index.js:4076`). A result block that carries the id
   * inside `content` produces `tool_call_id: undefined` on the wire, and the
   * provider then rejects a conversation whose tool_use has no matching result.
   */
  readonly toolCallId?: string
  /**
   * `tool` messages only: what produced this result.
   *
   * `createToolResultMessage` sets `source: { kind: 'tool', callId }`
   * (`dsh-llm/lib/index.js:102`); it is what marks the message as a tool result rather
   * than a stray user turn in the request the adapter builds.
   */
  readonly source?:
    | { readonly kind: 'tool'; readonly callId: string }
    /**
     * `assistant` messages only: what produced this turn.
     *
     * The runtime reads `message.source.replayState` and `message.source.kind` while
     * serializing history (`dsh-opencode-go/lib/index.js:1326,1573`); an assistant message
     * without it throws during request construction.
     */
    | { readonly kind: 'model'; readonly provider?: string; readonly model?: string }
  /** `tool` messages only: whether the call failed, on the message like the id. */
  readonly isError?: boolean
}
