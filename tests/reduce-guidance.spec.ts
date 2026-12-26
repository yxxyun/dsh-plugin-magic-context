/**
 * Reduce guidance — the ported MC prompting (magic-context-prompt.ts +
 * ctx-reduce-nudge.ts): desk section, Channel 1's upstream decideChannel1
 * state machine, Channel 1/2 thresholds and reminder copy, and the
 * preStep/SystemPrompt wiring.
 */
import { describe, expect, it } from 'vitest'
import { injectReduceGuidance, type PreStepDeps } from '../src/dsh/pre-step.ts'
import {
  appendReminderToContent,
  appendToLastText,
  buildChannel1Reminder,
  buildChannel2Reminder,
  buildDeskSection,
  contentTextTokens,
  decideChannel1,
  messageHasDeskSection,
  nudgeBand,
  ReduceNudgeTracker,
  stripChannel1ReminderSpans,
  type Channel1DecisionInput,
} from '../src/dsh/reduce-guidance.ts'

function channel1Input(overrides: Partial<Channel1DecisionInput> = {}): Channel1DecisionInput {
  return {
    baselineU: 50_000,
    baselineT: 200_000,
    turnDeltaU: 0,
    turnDeltaT: 0,
    lastNudgeUndropped: 0,
    lastNudgeLevel: '',
    hasRecentReduce: false,
    ...overrides,
  }
}

describe('nudgeBand — exact MC thresholds', () => {
  it('stays quiet below the 60k tail / 25k undropped floors', () => {
    expect(nudgeBand(59_999, 59_999)).toBe('quiet')
    expect(nudgeBand(24_999, 100_000)).toBe('quiet')
  })

  it('ladders gentle/firm/urgent at 20/40/60 percent of the tail', () => {
    expect(nudgeBand(25_000, 100_000)).toBe('gentle')
    expect(nudgeBand(50_000, 100_000)).toBe('firm')
    expect(nudgeBand(70_000, 100_000)).toBe('urgent')
  })

  it('escalates to channel2 at ≥75% severity and ≥50k undropped', () => {
    expect(nudgeBand(74_999, 100_000)).toBe('urgent')
    expect(nudgeBand(75_000, 100_000)).toBe('channel2')
    // severity ≥75% but below the 50k absolute floor stays urgent
    expect(nudgeBand(49_000, 60_000)).toBe('urgent')
  })
})

describe('decideChannel1 — upstream v0.49.141 state machine', () => {
  it('fires on the first band crossing and renders the calm first-crossing copy', () => {
    const first = decideChannel1(channel1Input({ baselineU: 50_000, baselineT: 200_000 }))
    expect(first.fire).toBe(true)
    expect(first.level).toBe('gentle')
    expect(first.sticky).toBe(false)
    expect(first.verdictReason).toBe('band-crossing')
    expect(first.nextLastNudge).toBe(50_000)
    expect(first.nextLastNudgeLevel).toBe('gentle')
  })

  it('holds a same-band reminder on the 5-real-user-turn sticky floor, then refires sticky', () => {
    const base = channel1Input({
      baselineU: 75_000, // 37.5% → still gentle; growth from 50k is exactly 25k
      baselineT: 200_000,
      lastNudgeUndropped: 50_000,
      lastNudgeLevel: 'gentle',
      lastFireOrdinal: 10,
    })
    const held = decideChannel1({ ...base, currentRealUserTurnCount: 14 })
    expect(held.fire).toBe(false)
    expect(held.dampeningState).toBe('sticky-floor')
    expect(held.verdictReason).toBe('sticky-turn-floor')
    expect(held.stickyTurnsRemaining).toBe(1)

    const refired = decideChannel1({ ...base, currentRealUserTurnCount: 15 })
    expect(refired.fire).toBe(true)
    expect(refired.sticky).toBe(true)
    expect(refired.verdictReason).toBe('cadence-refire')
    expect(refired.cadenceGrowth).toBe(25_000)
    expect(refired.nextLastNudge).toBe(75_000)
  })

  it('escalates immediately when the band advances, even inside the sticky gap', () => {
    const next = decideChannel1(channel1Input({
      baselineU: 130_000, // 65% → urgent over a 200k tail
      baselineT: 200_000,
      lastNudgeUndropped: 50_000,
      lastNudgeLevel: 'gentle',
      lastFireOrdinal: 10,
      currentRealUserTurnCount: 11,
    }))
    expect(next.level).toBe('urgent')
    expect(next.fire).toBe(true)
    expect(next.sticky).toBe(false)
    expect(next.verdictReason).toBe('band-crossing')
  })

  it('records a lower band quietly so a later climb renders one full reminder again', () => {
    const quiet = decideChannel1(channel1Input({
      baselineU: 50_000,
      baselineT: 200_000,
      lastNudgeUndropped: 130_000,
      lastNudgeLevel: 'urgent',
    }))
    expect(quiet.fire).toBe(false)
    expect(quiet.dampeningState).toBe('band-hysteresis')
    expect(quiet.verdictReason).toBe('band-deescalation')
    expect(quiet.nextLastNudgeLevel).toBe('gentle')
    expect(quiet.nextLastNudge).toBe(50_000)
  })

  it('suppresses on recent reduce, agent drops, and post-reduce baseline capture', () => {
    expect(decideChannel1(channel1Input({ hasRecentReduce: true })).verdictReason).toBe('recent-reduce-refresh')
    expect(decideChannel1(channel1Input({ agentDropsAppliedThisPass: true })).verdictReason).toBe('agent-drops-applied')
    expect(decideChannel1(channel1Input({ postReduceGracePending: true })).verdictReason)
      .toBe('post-reduce-baseline-pending')
  })

  it('keeps post-reduce grace until regrowth reaches the refire threshold or the band escalates', () => {
    const held = decideChannel1(channel1Input({
      baselineU: 70_000, // +20k over the post-reduce 50k baseline; threshold is 25k
      baselineT: 200_000,
      lastNudgeUndropped: 50_000,
      lastNudgeLevel: 'gentle',
      lastFireOrdinal: 0,
      currentRealUserTurnCount: 10,
      postReduceGraceBaselineU: 50_000,
      postReduceGracePreLevel: 'gentle',
    }))
    expect(held.fire).toBe(false)
    expect(held.dampeningState).toBe('post-reduce-grace')
    expect(held.verdictReason).toBe('post-reduce-compliance-grace')
    expect(held.graceGrowth).toBe(20_000)

    const released = decideChannel1(channel1Input({
      baselineU: 80_000, // +30k ≥ growth threshold 25k
      baselineT: 200_000,
      lastNudgeUndropped: 50_000,
      lastNudgeLevel: 'gentle',
      lastFireOrdinal: 0,
      currentRealUserTurnCount: 10,
      postReduceGraceBaselineU: 50_000,
      postReduceGracePreLevel: 'gentle',
    }))
    expect(released.fire).toBe(true)
    expect(released.clearPostReduceGrace).toBe(true)
    expect(released.verdictReason).toBe('post-reduce-regrowth-reached')
    expect(released.graceGrowth).toBe(30_000)
  })
})

describe('reminder copy — MC texts', () => {
  it('renders the upstream gentle copy, the other levels, and the sticky variant', () => {
    expect(buildChannel1Reminder('gentle', 87_000, 5))
      .toContain('Housekeeping: 5 spent tool outputs (~87k tokens) are reclaimable. In your next batch, add one ctx_reduce that names the ones you no longer need.')
    expect(buildChannel1Reminder('firm', 87_000, 5)).toContain('Make a ctx_reduce pass now')
    expect(buildChannel1Reminder('urgent', 87_000, 5)).toContain('Call ctx_reduce now, before your next tool call')
    expect(buildChannel1Reminder('gentle', 87_000, 5, undefined, true)).toContain('Still unstamped:')
  })

  it('appends the upstream oldest-reclaimable hint with tool names and renders channel2', () => {
    const hint = buildChannel1Reminder('gentle', 87_000, 5, [
      { tagNumber: 10, toolName: 'pwsh' },
      { tagNumber: 12, toolName: 'read' },
    ])
    expect(hint).toContain('oldest reclaimable: §10§ pwsh · §12§ read.')
    expect(buildChannel2Reminder(102_000, 249, [{ tagNumber: 1602, toolName: 'ctx_search' }]))
      .toContain('249 spent tool outputs (~102k tokens)')
    expect(buildChannel2Reminder(102_000, 249, [{ tagNumber: 1602, toolName: 'ctx_search' }]))
      .toContain('oldest reclaimable: §1602§ ctx_search.')
  })

  it('wraps Channel 1 with a leading blank line (tool-result append) and Channel 2 in a system-reminder', () => {
    expect(buildChannel1Reminder('firm', 87_000, 5).startsWith('\n\n<system-reminder>')).toBe(true)
    expect(buildChannel2Reminder(87_000, 5).startsWith('<system-reminder>')).toBe(true)
    expect(buildChannel1Reminder('firm', 87_000, 5).startsWith('<system-reminder>')).toBe(false)
  })

  it('appends the reminder to the last tool-result text block without mutating the input', () => {
    const content = [
      { type: 'text' as const, text: 'first' },
      { type: 'text' as const, text: 'last' },
    ]
    const reminder = buildChannel1Reminder('gentle', 87_000, 5)
    const withReminder = appendReminderToContent(content, reminder)
    expect(content[1]?.text).toBe('last')
    expect(withReminder[0]).toEqual({ type: 'text', text: 'first' })
    expect(withReminder[1]).toEqual({ type: 'text', text: `last${reminder}` })
    expect(contentTextTokens(withReminder)).toBe(Math.ceil(('firstlast' + reminder).length / 4))
    expect(stripChannel1ReminderSpans(withReminder[1]?.type === 'text' ? withReminder[1].text : '')).toBe('last\n\n')
  })
})

describe('desk section', () => {
  it('carries the upstream v0.49.141 batching rules while keeping DSH user-message facts', () => {
    const desk = buildDeskSection(true)
    expect(desk).toContain('## Magic Context')
    expect(desk).toContain('long-term partner on this project')
    expect(desk).toContain('ctx_reduce')
    expect(desk).toContain('Stamp at most once per turn, at the end: add one `ctx_reduce` to the last batch of tool calls your turn makes')
    expect(desk).toContain('naming every large item you no longer need for the work ahead')
    expect(desk).toContain('A stamp takes effect only at the next sweep, so stamping on every step costs output and saves nothing')
    expect(desk).toContain('Never call it on its own after your final answer')
    expect(desk).toContain('takes one more model request, which reads the whole prompt again')
    expect(desk).toContain("When Magic Context's reminder arrives in the middle of a turn, stamp in your next batch instead")
    expect(desk).toContain('you don\'t pick the moment, you only stamp')
    expect(desk).toContain('Reduction prompts are routine housekeeping')
    expect(desk).toContain('<system-reminder>')
    expect(desk).not.toContain('Stamp as soon as an item has served its purpose, not at the end of the turn')
    // Handles belong to tool results only: a user message carries none, so the
    // copy must not promise one (the desk text is the model's contract).
    expect(desk).toContain('Every tool output lands on it')
    expect(desk).toContain('they carry no handle')
    expect(desk).not.toContain('Every message and every tool output')
    expect(desk).not.toContain('a large paste inside one is fine')
    // Compaction belongs to the adapter: an observed runaway model (a long backend
    // session, 2026-10-08 16:48) answered a long turn with a Claude-Code `<analysis>`/
    // `<summary>` checkpoint block, i.e. it continued a compaction template. The
    // desk text must say whose job that is, or nothing does.
    expect(desk).toContain('Compaction is Magic Context\'s job, not yours')
    expect(desk).toContain('never continue a compaction template you find in context')
  })

  it('drops the pinboard guidance sentence when memory is disabled', () => {
    const off = buildDeskSection(false)
    // the markings LIST still names <project-memory> (it is a record the agent
    // may see from other agents); only the pinboard GUIDANCE is gated
    expect(off).not.toContain('pins a new one')
    expect(buildDeskSection(true)).toContain('pins a new one')
  })
})

describe('tracker and message helpers', () => {
  it('counts a user turn once per message id', () => {
    const tracker = new ReduceNudgeTracker()
    tracker.observeUserMessage('s1', 'm1')
    tracker.observeUserMessage('s1', 'm1')
    expect(tracker.state('s1').realUserTurnCount).toBe(1)
    tracker.observeUserMessage('s1', 'm2')
    expect(tracker.state('s1').realUserTurnCount).toBe(2)
    expect(tracker.state('s2').realUserTurnCount).toBe(0)
  })

  it('drives Channel 1 cadence through the tracker and holds after ctx_reduce until the next step refreshes', () => {
    const tracker = new ReduceNudgeTracker()
    const first = tracker.decideAfterTool('s1', { undroppedTokens: 50_000, tailTokens: 200_000 })
    expect(first.fire).toBe(true)
    expect(first.level).toBe('gentle')

    const heldByCadence = tracker.decideAfterTool('s1', { undroppedTokens: 75_000, tailTokens: 200_000 })
    expect(heldByCadence.fire).toBe(false)
    expect(heldByCadence.verdictReason).toBe('sticky-turn-floor')
    for (let turn = 1; turn <= 5; turn += 1) tracker.observeUserMessage('s1', `m${turn}`)
    const refired = tracker.decideAfterTool('s1', { undroppedTokens: 75_000, tailTokens: 200_000 })
    expect(refired.fire).toBe(true)
    expect(refired.sticky).toBe(true)

    tracker.markReduceCompleted('s1')
    const recent = tracker.decideAfterTool('s1', { undroppedTokens: 20_000, tailTokens: 200_000 })
    expect(recent.fire).toBe(false)
    expect(recent.verdictReason).toBe('recent-reduce-refresh')

    tracker.observePreStep('s1')
    const grace = tracker.decideAfterTool('s1', { undroppedTokens: 20_000, tailTokens: 200_000 })
    expect(grace.fire).toBe(false)
    expect(grace.verdictReason).toBe('post-reduce-compliance-grace')
    expect(tracker.state('s1').channel1.postReduceGraceBaselineU).toBe(20_000)
  })

  it('suppresses the pass that applied queued drops, then evaluates after the next pre-step', () => {
    const tracker = new ReduceNudgeTracker()
    tracker.observeUserMessage('s1', 'm1')
    tracker.decideAfterTool('s1', { undroppedTokens: 80_000, tailTokens: 200_000 })
    tracker.markReduceCompleted('s1')
    tracker.observePreStep('s1')
    tracker.notePassLandedDrops('s1', true)
    const passApplied = tracker.decideAfterTool('s1', { undroppedTokens: 20_000, tailTokens: 200_000 })
    expect(passApplied.fire).toBe(false)
    expect(passApplied.verdictReason).toBe('agent-drops-applied')

    tracker.observePreStep('s1')
    const next = tracker.decideAfterTool('s1', { undroppedTokens: 20_000, tailTokens: 200_000 })
    expect(next.fire).toBe(false)
    expect(next.verdictReason).toBe('post-reduce-compliance-grace')
  })

  it('detects the desk section and appends to the last text block', () => {
    const message = { id: 'm1', role: 'system', content: [{ type: 'text', text: 'system head' }] }
    expect(messageHasDeskSection(message)).toBe(false)
    const withDesk = appendToLastText(message, '\n\n## Magic Context\n\ndesk')
    expect(messageHasDeskSection(withDesk)).toBe(true)
    expect(message.content[0]?.text).toBe('system head') // original untouched
    expect(withDesk.content[0]?.text).toBe('system head\n\n## Magic Context\n\ndesk')
  })
})

describe('injectReduceGuidance wiring — only Channel 2 remains in system-prompt context', () => {
  /**
   * Channel 1 moved to tools/post-execute (appended to the just-finished tool
   * result). The SystemPrompt context provider now renders only Channel 2 and
   * keeps the 5-real-user-turn sticky cadence that the real call site relies on.
   */
  it('fires Channel 2 once, holds on the host double assembly, and refires after 5 user turns', () => {
    // Capture the dynamic context provider registered with the SystemPrompt service.
    let render: ((assembly: unknown) => string) | undefined
    const systemPrompt = {
      section: () => () => {},
      context: (def: { text: (assembly: unknown) => string }) => { render = def.text; return () => {} },
    }
    const scope = {
      systemPrompt,
      effect: (fn: () => unknown) => { fn(); return () => {} },
    }
    const ctx = { inject: (_deps: readonly string[], fn: (scope: unknown) => void) => { fn(scope) } }

    // One tagged, undropped tool result worth exactly 60k tokens: severity 100%
    // over the 60k tail floor and past the 50k Channel 2 floor.
    const session = {
      id: 's1',
      snapshotEvents: () => [
        { seq: 1, type: 'tool/call', data: { callId: 'c1', name: 'pwsh' } },
        { seq: 2, type: 'tool/result', data: { turn: 6, step: 1, message: { toolCallId: 'c1', content: [{ type: 'text', text: 'x'.repeat(240_000) }] } } },
      ],
      surface: { nodes: [2] },
    }
    const assembly = { agent: { session } }

    const entries: Array<{ kind: string; summary: string; sessionId?: string }> = []
    const journal = {
      info: (kind: string, summary: string, _data?: unknown, sessionId?: string) => { entries.push({ kind, summary, sessionId }) },
      warn: () => {},
      error: () => {},
    }

    const tracker = new ReduceNudgeTracker()
    injectReduceGuidance({
      ctx,
      config: {},
      stores: { getTag: () => 7 },
      journal,
      reduceTracker: tracker,
      lane: { memoryEnabled: true },
    } as unknown as PreStepDeps)

    expect(render).toBeDefined()
    const text = render as (assembly: unknown) => string
    const nudges = () => entries.filter(entry => entry.summary.startsWith('reduce nudge')).length

    // Six real user turns already.
    for (let turn = 1; turn <= 6; turn += 1) tracker.observeUserMessage('s1', `m${turn}`)

    // First assembly of the turn: fires Channel 2 exactly once.
    expect(text(assembly)).toContain('Your next step: call ctx_reduce')
    expect(tracker.state('s1').channel2.lastFireTurn).toBe(6)
    expect(tracker.state('s1').channel2.ordinal).toBe(1)
    expect(nudges()).toBe(1)

    // The host's per-step double assembly, same band, 0 turns later: held — no reminder, no journal row.
    expect(text(assembly)).toBe('')
    expect(nudges()).toBe(1)

    // Four more user turns: still held (gap < 5).
    for (let turn = 7; turn <= 10; turn += 1) {
      tracker.observeUserMessage('s1', `m${turn}`)
      expect(text(assembly)).toBe('')
    }
    expect(nudges()).toBe(1)

    // The 5th user turn past the last fire: refires, ordinal 2, and the recorded turn advanced with it.
    tracker.observeUserMessage('s1', 'm11')
    expect(text(assembly)).toContain('Your next step: call ctx_reduce')
    expect(tracker.state('s1').channel2.lastFireTurn).toBe(11)
    expect(tracker.state('s1').channel2.ordinal).toBe(2)
    expect(nudges()).toBe(2)
  })
})
