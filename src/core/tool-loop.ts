/**
 * A bounded tool loop over the host llm seam.
 *
 * ## Why this exists
 *
 * Upstream declares five of its twelve dream tasks as
 * `requiresTools: true, transport: "tool-loop"` — `verify`, `curate`,
 * `retrospective`, `maintain-docs`, `refresh-primers` — because each has to
 * READ something before it can decide anything: a memory's claim is checked
 * against the file, not against plausibility. This adapter shipped only
 * `single-shot` and `host-only`, so those tasks could not exist at all.
 *
 * The reason recorded for not porting it was "OpenCode child sessions". That was
 * half right: upstream obtains tools by spawning a hidden child session
 * (`createChildSessionWithFence`, `hiddenCompletionExecutor.capabilities.tools`),
 * because in OpenCode that is the only way. What has to be ported is the LOOP,
 * not the child session. DSH offers the two halves directly:
 *
 *   - `@deepseek-ai/dsh-llm` `GenerateOptions.tools?: ToolSchema[]` — "adapters
 *     map to the provider's `tools` field";
 *   - `@deepseek-ai/dsh-tools` `ToolsService.execute(input: ToolBatchInput)`,
 *     whose `agent` is OPTIONAL ("Undefined for standalone calls outside an
 *     Agent, such as a service invocation").
 *
 * So a maintenance tick can run the loop itself. It builds no child session, and
 * nothing it sends becomes a model-visible message of anyone's conversation.
 *
 * ## What this module deliberately does NOT do
 *
 * It does not decide which tools to expose, does not interpret results, and does
 * not write memories. A task hands in its own request and gets back the final
 * assistant text; the task's host-side code then applies verdicts through the
 * contract actions, exactly as the single-shot versions do today. Keeping the
 * loop this thin is what makes it testable without a provider.
 */

import type { LlmSeamBlock, LlmSeamMessage } from './types.ts'

/** The tool-call the model asks for, in the host's wire shape. */
export interface ToolCallRequest {
  readonly id: string
  readonly name: string
  /** Raw JSON string as the model produced it. */
  readonly arguments: string
}

/** One executed call's outcome, as the host reports it. */
export interface ToolCallOutcome {
  readonly id: string
  readonly name: string
  /** Text the model should see. Never thrown: a failed tool reports its error. */
  readonly text: string
  readonly isError?: boolean
}

/** The schema half of the seam: what the model is told it may call. */
export interface ToolLoopTools {
  /** `ToolSchema`-shaped descriptors, already filtered to what this task may use. */
  schemas(): ReadonlyArray<{ name: string; description: string; parameters: Record<string, unknown> }>
  /** Execute a batch. Must resolve every id, including failures. */
  execute(calls: readonly ToolCallRequest[], signal: AbortSignal): Promise<readonly ToolCallOutcome[]>
}

/** The llm half: `ctx.llm.stream` narrowed to what the loop needs. */
export interface ToolLoopLlm {
  stream(options: {
    readonly provider: string
    readonly model: string
    readonly messages: readonly LlmSeamMessage[]
    readonly system?: string
    readonly tools?: ReadonlyArray<{ name: string; description: string; parameters: Record<string, unknown> }>
    readonly maxTokens: number
    /** Who is asking. The host stamps attribution from this; a loop without one
     *  is an anonymous caller and some providers refuse the request outright. */
    readonly sessionId?: string
    readonly signal?: AbortSignal
  }): AsyncIterable<unknown>
}

export interface ToolLoopRequest {
  readonly llm: ToolLoopLlm
  readonly tools: ToolLoopTools
  readonly route: { readonly provider: string; readonly model: string }
  /** The conversation so far. The loop appends; it never rewrites history. */
  readonly messages: readonly LlmSeamMessage[]
  readonly system?: string
  readonly maxTokens: number
  /**
   * Hard ceiling on model calls, counting the first. A loop that cannot stop is
   * worse than one that stops early: the task gets a partial answer it can
   * journal, instead of a tick that never returns.
   */
  readonly maxSteps?: number
  /** Forwarded to every model call; the host uses it for attribution. */
  readonly sessionId?: string
  readonly signal?: AbortSignal
}

export interface ToolLoopOutcome {
  /** The trailing assistant text. Empty when the last step asked for a tool. */
  readonly text: string
  /** Every model call's assistant text, in order — the task may want step 1's. */
  readonly steps: readonly string[]
  /** Calls the model requested and the host executed, in order. */
  readonly calls: readonly { readonly name: string; readonly isError: boolean }[]
  /** True when `maxSteps` stopped the loop while the model still wanted tools. */
  readonly truncated: boolean
}

/** Default ceiling: enough for locate-then-read, not enough to wander. */
export const TOOL_LOOP_MAX_STEPS = 6

/**
 * Run the loop.
 *
 * The assistant turn that requests tools is appended as an `assistant` message
 * carrying `tool-call` blocks, and each result as a `tool` message — the shape
 * the provider expects back. Doing anything else makes the next request
 * unparseable on the wire while looking fine in a test double.
 */
export async function runToolLoop(request: ToolLoopRequest): Promise<ToolLoopOutcome> {
  const maxSteps = Math.max(1, Math.floor(request.maxSteps ?? TOOL_LOOP_MAX_STEPS))
  const schemas = request.tools.schemas()
  const messages: LlmSeamMessage[] = [...request.messages]
  const steps: string[] = []
  const calls: Array<{ name: string; isError: boolean }> = []
  const signal = request.signal ?? new AbortController().signal

  for (let step = 0; step < maxSteps; step += 1) {
    const collected = { text: '', calls: [] as ToolCallRequest[] }
    const stream = request.llm.stream({
      provider: request.route.provider,
      model: request.route.model,
      messages,
      ...request.system === undefined ? {} : { system: request.system },
      ...schemas.length === 0 ? {} : { tools: schemas },
      maxTokens: request.maxTokens,
      ...request.sessionId === undefined ? {} : { sessionId: request.sessionId },
      signal,
    })
    for await (const raw of stream) {
      accumulate(raw, collected)
    }
    steps.push(collected.text)

    // No tool requested: this is the answer.
    if (collected.calls.length === 0) {
      return { text: collected.text, steps, calls, truncated: false }
    }

    // Record what the model asked for, then answer it.
    messages.push({
      role: 'assistant',
      content: [
        ...collected.text.length === 0 ? [] : [{ type: 'text', text: collected.text }],
        ...collected.calls.map(call => ({
          type: 'tool-call',
          id: call.id,
          name: call.name,
          arguments: call.arguments,
        })),
      ],
    })

    const outcomes = await request.tools.execute(collected.calls, signal)
    const byId = new Map(outcomes.map(outcome => [outcome.id, outcome]))
    for (const call of collected.calls) {
      // A tool that produced no outcome is reported as an error rather than
      // dropped: the provider needs one result per call id, and a silent gap
      // makes the next request fail in a way that names nothing.
      const outcome = byId.get(call.id)
      calls.push({ name: call.name, isError: outcome?.isError === true || outcome === undefined })
      messages.push({
        role: 'tool',
        content: [{
          type: 'tool-result',
          id: call.id,
          name: call.name,
          text: outcome === undefined
            ? `tool '${call.name}' produced no result`
            : outcome.text,
          ...outcome?.isError === true || outcome === undefined ? { isError: true } : {},
        }],
      })
    }
  }

  // Steps exhausted while the model still wanted tools.
  return { text: steps[steps.length - 1] ?? '', steps, calls, truncated: true }
}

/**
 * Fold one stream event into the accumulator.
 *
 * Tolerant on purpose: adapters differ in how they split text, and a shape this
 * function does not recognise must not abort a run that is otherwise fine. It
 * therefore ignores unknown events rather than throwing, which is the opposite
 * of `LlmSeamMessage`'s strict block-array rule — that one guards a WRITE the
 * host would reject, this one reads a READ the host already produced.
 */
function accumulate(
  raw: unknown,
  out: { text: string; calls: ToolCallRequest[] },
): void {
  if (typeof raw !== 'object' || raw === null) return
  const event = raw as {
    type?: unknown
    index?: unknown
    text?: unknown
    id?: unknown
    name?: unknown
    arguments?: unknown
    toolCall?: unknown
  }
  if (event.type === 'text-delta' && typeof event.text === 'string') {
    out.text += event.text
    return
  }
  // Two shapes reach here: a flat `tool-call` event, and a nested `toolCall`
  // carried on a step event. Both are reduced to the same request record.
  const nested = typeof event.toolCall === 'object' && event.toolCall !== null
    ? event.toolCall as { id?: unknown; name?: unknown; arguments?: unknown }
    : undefined
  const id = nested?.id ?? event.id
  const name = nested?.name ?? event.name
  const args = nested?.arguments ?? event.arguments
  if (typeof id === 'string' && typeof name === 'string') {
    out.calls.push({
      id,
      name,
      arguments: typeof args === 'string' ? args : JSON.stringify(args ?? {}),
    })
  }
}

/** The block list for a plain user message — the loop's own first input. */
export function userMessage(text: string): LlmSeamMessage {
  const content: LlmSeamBlock[] = [{ type: 'text', text }]
  return { role: 'user', content }
}
