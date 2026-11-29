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
  /**
   * Execute a batch. Must resolve every id, including failures.
   *
   * `context.model` is the route this step is running under. The host's step resolution
   * needs it: `web_search` registers with `when: ({ modelSelection }) => …`, so a resolve
   * call without it throws `TypeError` on `undefined.provider`, and `ToolsService.resolve`
   * treats one failing condition as a failure of the WHOLE set. Measured 2026-11-30 00:41
   * — that single tool cost the maintenance lane every tool it had.
   */
  execute(
    calls: readonly ToolCallRequest[],
    signal: AbortSignal,
    context?: { readonly provider?: string; readonly model?: string },
  ): Promise<readonly ToolCallOutcome[]>
}

/**
 * A failure object as one line.
 *
 * `LlmFailure` varies by adapter — a message, a status, a nested cause — so this reads
 * whatever it finds rather than assuming one field.
 */
function describeFailure(failure: unknown): string {
  if (typeof failure === 'string') return failure
  if (typeof failure !== 'object' || failure === null) return String(failure)
  const record = failure as Record<string, unknown>
  for (const key of ['message', 'detail', 'reason', 'code', 'status', 'name']) {
    const value = record[key]
    if (typeof value === 'string' && value.length > 0) return value
    if (typeof value === 'number') return String(value)
  }
  try {
    return JSON.stringify(record).slice(0, 300)
  } catch {
    return 'unserialisable failure'
  }
}

/** `assistant[text,tool-call] tool[text]` — the request as a one-line shape. */
function describeMessages(messages: readonly LlmSeamMessage[]): string {
  return messages.map(message => {
    const role = typeof message.role === 'string' ? message.role : '?'
    const blocks = Array.isArray(message.content)
      ? message.content.map(block => (typeof block?.type === 'string' ? block.type : '?')).join(',')
      : '?'
    return `${role}[${blocks}]`
  }).join(' ')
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
  /**
   * Called once per step with the raw event types that step produced.
   *
   * Added after two consecutive shape mismatches each cost a restart to find: the
   * accumulator did not recognise `block-start`/`tool-call-delta`/`block-end`, and
   * the result message carried its correlation id in a content block instead of on
   * the message. Both were invisible for the same reason — nothing recorded what
   * the provider actually sent. A type sequence answers "did the adapter emit a
   * call at all, and in what shape" without another round of guessing.
   */
  readonly onStep?: (step: {
    readonly index: number
    readonly eventTypes: readonly string[]
    readonly calls: number
    readonly textChars: number
    /** The provider's own stop reason for this step (`stop`, `length`, `max-tokens`, …). */
    readonly finishKind?: string
    /** The provider's refusal message, when `finishKind === 'error'`. */
    readonly finishFailure?: string
    /** Roles and block types of the request that produced this step. */
    readonly requestShape?: string
    /**
     * One entry per executed call: what it was, how much text came back, whether the
     * host flagged it.
     *
     * Measured 2026-11-29 19:05: the tool loop made 2 calls and then the model finished
     * its next step with nothing at all, so the lane fell back to paste mode and the
     * whole tool round trip bought nothing. The journal said `2 call(s)` and
     * `0 text chars` and could not distinguish "the tools returned nothing" from "the
     * model gave up after reading them" — those need different fixes, and this field
     * is what separates them.
     */
    readonly results: readonly {
      readonly name: string
      readonly chars: number
      readonly isError: boolean
      /**
       * The first 120 characters of what came back.
       *
       * Length alone stopped being enough: measured 2026-11-29 22:35 the failing calls
       * reported 26 and 30 characters, which matched none of the messages this code can
       * produce, and diagnosing it by arithmetic is not a method. The text says what the
       * host said.
       */
      readonly head?: string
    }[]
  }) => void
  readonly signal?: AbortSignal
}

export interface ToolLoopOutcome {
  /** The trailing assistant text. Empty when the last step asked for a tool. */
  readonly text: string
  /** Every model call's assistant text, in order — the task may want step 1's. */
  readonly steps: readonly string[]
  /** Calls the model requested and the host executed, in order. */
  readonly calls: readonly { readonly name: string; readonly isError: boolean }[]
  /**
   * How much text each call returned.
   *
   * The pair `calls`/`results` answers different questions: `calls` says what was
   * asked for, `results` says what came back. Measured 2026-11-29 19:05, the verify
   * loop made 2 calls and the model then ended the turn with no text; the journal could
   * not tell "the tools returned nothing" from "the model gave up after reading them".
   */
  readonly results: readonly {
    readonly name: string
    readonly chars: number
    readonly isError: boolean
    /** First 120 characters of the answer, so the journal can show the host's own words. */
    readonly head?: string
  }[]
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
  const toolResults: Array<{ name: string; chars: number; isError: boolean; head?: string }> = []
  const signal = request.signal ?? new AbortController().signal

  for (let step = 0; step < maxSteps; step += 1) {
    const collected = { text: '', calls: [] as ToolCallRequest[] }
    // In-flight tool calls by block index: opened by `block-start`, filled by
    // `tool-call-delta`, closed by `block-end`. Reset per step, because block
    // indices restart at 0 for each assistant turn.
    const pending = new Map<number, { id: string; name: string; arguments: string }>()
    const eventTypes: string[] = []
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
    // Why the step's stream ended. `length`/`max-tokens` with no text is a budget
    // exhaustion, not a model that declined — the same distinction that took several runs
    // to establish for `compress-cues`, and it costs one extraction here.
    let finishKind: string | undefined
    /** What the provider refused, when the step ended in error. */
    let finishFailure: string | undefined
    for await (const raw of stream) {
      // Record the shape before folding it. A type that `accumulate` ignores is
      // exactly the information a diagnosis needs, so the log cannot be derived
      // afterwards from the accumulator's own output.
      if (typeof raw === 'object' && raw !== null) {
        const event = raw as {
          type?: unknown
          reason?: { kind?: unknown; failure?: unknown }
        }
        if (typeof event.type === 'string') eventTypes.push(event.type)
        if (event.type === 'finish' && typeof event.reason?.kind === 'string') {
          finishKind = event.reason.kind
          // The FAILURE, not just its kind.
          //
          // `FinishReasonMap.error = { kind: 'error'; failure: LlmFailure }`
          // (`dsh-llm/lib/typert.host.js:356`). Recording only `kind` produced a log that
          // said `finish=error` for six rounds without ever naming what was rejected.
          if (event.reason.failure !== undefined) finishFailure = describeFailure(event.reason.failure)
        }
      }
      accumulate(raw, collected, pending)
    }
    request.onStep?.({
      index: steps.length,
      eventTypes,
      calls: collected.calls.length,
      textChars: collected.text.length,
      finishKind,
      ...finishFailure === undefined ? {} : { finishFailure },
      // The request shape at the moment it was refused, so one run answers both
      // "what failed" and "was the message we sent well formed".
      requestShape: describeMessages(messages),
      // What the PREVIOUS step's calls returned, so a step that produces nothing can be
      // read against the evidence it just received.
      results: [...toolResults],
    })
    steps.push(collected.text)

    // No tool requested: this is the answer.
    if (collected.calls.length === 0) {
      return { text: collected.text, steps, calls, results: [...toolResults], truncated: false }
    }

    // Record what the model asked for, then answer it.
    messages.push({
      role: 'assistant',
      // `source` is REQUIRED on an assistant message, and its absence is what produced
      // `finish=error` for the whole of this investigation.
      //
      // `dsh-opencode-go/lib/index.js:1573` does `const replay = message.source.replayState`
      // unconditionally, and `foreignAssistant` (`:1326`) reads `message.source.kind`. With
      // no `source`, the first of those throws
      // `Cannot read properties of undefined (reading 'replayState')` — recorded verbatim
      // by `finishFailure` on 2026-11-30 07:53, after six rounds of the lane silently
      // falling back to pasted evidence.
      //
      // No `replayState`: `toPiAssistant` (`:1415`) then takes the `foreignAssistant`
      // path, which converts our blocks without needing provider replay metadata. That is
      // the correct branch for a request we composed ourselves.
      source: {
        kind: 'model',
        provider: request.route.provider,
        model: request.route.model,
      },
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

    const outcomes = await request.tools.execute(collected.calls, signal, {
      provider: request.route.provider,
      model: request.route.model,
    })
    const byId = new Map(outcomes.map(outcome => [outcome.id, outcome]))
    for (const call of collected.calls) {
      // A tool that produced no outcome is reported as an error rather than
      // dropped: the provider needs one result per call id, and a silent gap
      // makes the next request fail in a way that names nothing.
      const outcome = byId.get(call.id)
      calls.push({ name: call.name, isError: outcome?.isError === true || outcome === undefined })
      toolResults.push({
        name: call.name,
        chars: outcome?.text.length ?? 0,
        isError: outcome?.isError === true || outcome === undefined,
        head: (outcome?.text ?? '').slice(0, 120),
      })
      messages.push({
        role: 'tool',
        // The id and the failure flag live on the MESSAGE, not on a content block:
        // the host's `createToolResultMessage` puts them there and the adapter reads
        // `msg.toolCallId` when it builds `tool_call_id`. A block-shaped id reaches
        // the provider as `undefined` and the turn is rejected for answering a
        // tool_use that has no result.
        toolCallId: call.id,
        // `source` is part of the same host shape (`dsh-llm/lib/index.js:102`), and it is
        // what marks the message as a tool result rather than a stray user turn.
        source: { kind: 'tool', callId: call.id },
        ...outcome?.isError === true || outcome === undefined ? { isError: true } : {},
        // TEXT blocks, not a `tool-result` block.
        //
        // Measured 2026-11-30 01:31: after two successful tool calls the next step ended
        // `finish=error` — the provider rejected the follow-up request. The serializer
        // accepts only `text` and `image` inside a user/tool-result message
        // (`dsh-llm-deepseek/lib/index.js`: `unsupported('user/tool-result content …')`),
        // so a `{type:'tool-result'}` block is refused by the request builder, and the
        // refusal surfaces as an empty step with an `error` finish reason rather than as
        // a message.
        content: [{
          type: 'text',
          text: outcome === undefined
            ? `tool '${call.name}' produced no result`
            : outcome.text,
        }],
      })
    }
  }

  // Steps exhausted while the model still wanted tools.
  return { text: steps[steps.length - 1] ?? '', steps, calls, results: [...toolResults], truncated: true }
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
  /**
   * In-flight calls by block index.
   *
   * `block-start` opens one, `tool-call-delta` fills it, `block-end` closes it.
   * The loop owns this map so a single `accumulate` call needs no state of its own.
   */
  pending: Map<number, { id: string; name: string; arguments: string }>,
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
    blockType?: unknown
    argumentsDelta?: unknown
    block?: unknown
  }
  if (event.type === 'text-delta' && typeof event.text === 'string') {
    out.text += event.text
    return
  }

  // The wire shape the DSH adapters actually emit, which is not what this
  // function originally expected.
  //
  // A provider signals a tool call in three chunks (`dsh-llm/lib/types/
  // assembler.js` treats them the same way):
  //
  //   { type: 'block-start',      index, blockType: 'tool-call' }
  //   { type: 'tool-call-delta',  index, id, name?, argumentsDelta }
  //   { type: 'block-end',        index, block: { type:'tool-call', id, name, arguments } }
  //
  // Measured 2026-11-29: `verify` failed six runs in a row with `parse-failed`
  // while the journal showed the model emitting `<｜DSML｜ invoke name="glob">` as
  // TEXT. It was not writing tool syntax instead of calling: the adapter did turn
  // those calls into the chunks above, and this function recognised none of them,
  // so `calls` stayed empty, the loop believed the model wanted no tools, and the
  // leftover text went to the verdict parser. The same model calls tools normally
  // in the main session — the difference was this function, not the model.
  //
  // `block-end` is authoritative: it carries the provider's own parsed arguments.
  // The delta path exists so an interrupted stream still yields what arrived.
  if (event.type === 'block-start') {
    if (event.blockType === 'tool-call' && typeof event.index === 'number') {
      pending.set(event.index, { id: '', name: '', arguments: '' })
    }
    return
  }
  if (event.type === 'tool-call-delta' && typeof event.index === 'number') {
    const slot = pending.get(event.index) ?? { id: '', name: '', arguments: '' }
    if (typeof event.id === 'string' && event.id.length > 0) slot.id = event.id
    if (typeof event.name === 'string' && event.name.length > 0) slot.name = event.name
    if (typeof event.argumentsDelta === 'string') slot.arguments += event.argumentsDelta
    pending.set(event.index, slot)
    return
  }
  if (event.type === 'block-end' && typeof event.block === 'object' && event.block !== null) {
    const block = event.block as { type?: unknown; id?: unknown; name?: unknown; arguments?: unknown }
    // Only tool calls become calls; a text block closing is just the end of prose.
    if (block.type === 'tool-call' && typeof block.name === 'string' && block.name.length > 0) {
      const id = typeof block.id === 'string' && block.id.length > 0
        ? block.id
        : `call-${String(out.calls.length)}`
      out.calls.push({
        id,
        name: block.name,
        arguments: typeof block.arguments === 'string' ? block.arguments : JSON.stringify(block.arguments ?? {}),
      })
    }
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
