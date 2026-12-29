/**
 * Upstream v0.49.182 parity suite — verifies every P0/P1/P2 fix landed against
 * upstream v0.49.141..v0.49.182:
 *
 *  - P0-1: Desk prompt (`ctx_note`, full markings list, subagentMode) & tool
 *          descriptions (`ctx_reduce` user-message contradiction removed,
 *          parameter descriptions on `ctx_search` and `ctx_note`).
 *  - P0-2: Historian prompt (`importance="70"`, first-person, `title`,
 *          `HISTORIAN_TRANSCRIPT_GUARD`, `<primer_candidates>` in merge,
 *          `extractionFree` / `memoryEnabled=false`, `<session_references>`).
 *  - P0-3: Chinese `PROJECT_RULES` directive guard (`curate-safety.ts`).
 *  - P0-4: `visibleMemoryIdsBySession` only advances when baseline actually
 *          renders or matches surface (not when deferred by `historianBusy`).
 *  - P1-5: Pre-publish span mutation check (`spanFingerprint` / `stale-span`).
 *  - P1-6: Optimistic concurrency checks in `classify-memories` & `profile-review`.
 *  - P1-7: PTC inner-call bypass (`isProgrammaticToolCall`).
 *  - P2-3: `<project-docs>` loader & m[0] rendering.
 *  - P2-4: Image token estimation (`estimateImageBlockTokens` / `wireTokensOfSurfaceEvent`).
 */
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  compartmentHeader,
  parseHistorianEnvelope,
  renderBaseline,
  type Compartment,
} from '../src/core/compartments.ts'
import { isDirectiveShapedProjectRule } from '../src/core/curate-safety.ts'
import { loadProjectDocs } from '../src/core/project-docs.ts'
import { openStores } from '../src/core/stores.ts'
import { runClassifyTick } from '../src/core/classify-memories.ts'
import { runProfileReview } from '../src/core/profile-review.ts'
import {
  EXTRACTION_FREE_TOGGLE,
  FACT_EXTRACTION_DISABLED_TOGGLE,
  HISTORIAN_INSTRUCTION,
  HISTORIAN_MERGE_INSTRUCTION,
  HISTORIAN_TRANSCRIPT_GUARD,
  historianPromptText,
  renderSessionReferences,
  runHistorian,
  spanFingerprint,
} from '../src/dsh/historian.ts'
import { buildDeskSection } from '../src/dsh/reduce-guidance.ts'
import {
  defineCtxNoteTool,
  defineCtxReduceTool,
  defineCtxSearchTool,
  type LocalToolOptions,
} from '../src/dsh/tool-bridge.ts'
import {
  estimateImageBlockTokens,
  IMAGE_BLOCK_TOKEN_ESTIMATE,
  wireTokensOfSurfaceEvent,
} from '../src/dsh/seams.ts'
import { runManagementPass } from '../src/dsh/management-pass.ts'
import { DEFAULT_POLICY } from '../src/core/policy.ts'
import { isProgrammaticToolCall } from '../src/index.ts'
import { injectReduceGuidance, type PreStepDeps } from '../src/dsh/pre-step.ts'

describe('P0-1 & P2-1: desk prompt, subagent mode, and tool descriptions', () => {
  it('documents ctx_note and all plugin markings in the main desk section', () => {
    const desk = buildDeskSection(true)
    expect(desk).toContain('`ctx_note` is the tray for work you intend to return to')
    expect(desk).toContain('surface_condition')
    for (const marker of [
      '<system-reminder>',
      '<ctx-search-hint>',
      '<magic-context>',
      '<magic-context-delta>',
      '<project-docs>',
      '<user-profile>',
      '<new-user-profile>',
      '<compartment-baseline>',
      '<compartment-delta>',
      '<project-memory>',
      '<mural>',
      '<memory-updates>',
      '<new-memories>',
    ]) {
      expect(desk).toContain(marker)
    }
  })

  it('renders a compact subagent desk section without partner/memory/note prose', () => {
    const sub = buildDeskSection(true, { subagentMode: true })
    expect(sub).toContain('## Magic Context')
    expect(sub).toContain('ctx_reduce')
    expect(sub).toContain('ctx_expand')
    expect(sub).not.toContain('long-term partner on this project')
    expect(sub).not.toContain('ctx_note')
    expect(sub).not.toContain('ctx_memory')
  })

  it('selects subagentMode dynamically in injectReduceGuidance from session header', () => {
    let sectionText: string | ((assembly: unknown) => string) | undefined
    const systemPrompt = {
      section: (def: { text: string | ((assembly: unknown) => string) }) => {
        sectionText = def.text
        return () => {}
      },
      context: () => () => {},
    }
    const scope = { systemPrompt, effect: (fn: () => unknown) => { fn(); return () => {} } }
    const ctx = { inject: (_deps: readonly string[], fn: (s: unknown) => void) => fn(scope) }
    injectReduceGuidance({
      ctx,
      config: {},
      stores: { getTag: () => undefined },
      reduceTracker: { decideChannel2: () => ({ band: 'quiet', fire: false, ordinal: 0 }) },
      lane: { memoryEnabled: true },
    } as unknown as PreStepDeps)

    expect(typeof sectionText).toBe('function')
    const render = sectionText as (assembly: unknown) => string
    const mainText = render({ session: { header: {} } })
    const subByOrigin = render({ session: { header: { origin: 'subagent' } } })
    const subByDepth = render({ session: { header: { delegationDepth: 1 } } })
    expect(mainText).toContain('long-term partner on this project')
    expect(subByOrigin).not.toContain('long-term partner on this project')
    expect(subByDepth).not.toContain('long-term partner on this project')
  })

  it('removes the user-paste contradiction from ctx_reduce and adds parameter descriptions on search/note', () => {
    const capture = <A>(opts: LocalToolOptions<A>): LocalToolOptions<A> => opts
    const reduce = defineCtxReduceTool({
      stores: {} as never,
      defineTool: capture as never,
    }) as LocalToolOptions
    expect(reduce.description).not.toContain('a large block pasted inside a user message')
    expect(reduce.description).toContain('only tagged tool outputs carry §N§ handles here')

    const search = defineCtxSearchTool({
      stores: {} as never,
      defineTool: capture as never,
    }) as LocalToolOptions
    for (const key of ['query', 'limit', 'from', 'to', 'sources']) {
      expect(search.parameters[key]?.description?.length ?? 0).toBeGreaterThan(10)
    }

    const note = defineCtxNoteTool({
      stores: {} as never,
      defineTool: capture as never,
    }) as LocalToolOptions
    for (const key of ['action', 'content', 'note_ids', 'surface_condition', 'filter', 'limit', 'offset']) {
      expect(note.parameters[key]?.description?.length ?? 0).toBeGreaterThan(10)
    }
  })
})

describe('P0-2 & P2-2: historian prompts, title persistence, session references, and toggles', () => {
  it('uses importance=70, first-person framing, transcript guard, and keeps primer_candidates in merge', () => {
    expect(HISTORIAN_INSTRUCTION).toContain('FIRST PERSON')
    expect(HISTORIAN_INSTRUCTION).toContain('importance="70"')
    expect(HISTORIAN_INSTRUCTION).not.toContain('importance="0"')
    expect(HISTORIAN_INSTRUCTION).toContain(HISTORIAN_TRANSCRIPT_GUARD)
    expect(HISTORIAN_MERGE_INSTRUCTION).toContain('<primer_candidates>')
    expect(HISTORIAN_MERGE_INSTRUCTION).toContain('title="short descriptive title"')
  })

  it('supports extractionFree, memoryEnabled=false, and sessionReferences in historianPromptText', () => {
    const sampleCompartment: Compartment = {
      sessionId: 's1',
      compartmentId: 3,
      createdAt: 1000,
      coveredStartSeq: 1,
      coveredEndSeq: 10,
      coveredSeqs: [1, 2],
      coveredTokens: 500,
      importance: 82,
      title: 'Cache prefix split',
      tiers: { p1: 'full', p2: 'mid', p3: 'Split m0 and m1 nodes.', p4: 'Split m0/m1.' },
      facts: [],
      events: [],
      baselineEpoch: 1,
    }
    const refs = renderSessionReferences([sampleCompartment], 4)
    expect(refs).toContain('<session_references>')
    expect(refs).toContain('§C3§ | importance=82 | Cache prefix split | Split m0 and m1 nodes.')

    const recompPrompt = historianPromptText(false, '<project-memory/>', {
      extractionFree: true,
      sessionReferences: refs,
    })
    expect(recompPrompt).toContain(EXTRACTION_FREE_TOGGLE)
    expect(recompPrompt).toContain('<session_references>')

    const noMemPrompt = historianPromptText(true, '<project-memory/>', { memoryEnabled: false })
    expect(noMemPrompt).toContain(FACT_EXTRACTION_DISABLED_TOGGLE)
    expect(noMemPrompt).not.toContain('<project-memory/>')
  })

  it('parses, persists, and renders compartment title in header (schema v24)', () => {
    const draft = parseHistorianEnvelope(
      '<output><compartments><compartment title="Mural budget fix" importance="75">'
        + '<p1>Fixed mural cap.</p1><p2>Mural cap.</p2><p3>Cap.</p3><p4>Cap.</p4>'
        + '</compartment></compartments><facts></facts><events></events></output>',
    )
    expect(draft.title).toBe('Mural budget fix')

    const dir = mkdtempSync(join(tmpdir(), 'mc-title-'))
    try {
      const stores = openStores(dir)
      const stored = stores.allocateCompartment('s1', draft, {
        startSeq: 1,
        endSeq: 4,
        seqs: [1, 2, 3, 4],
        tokens: 200,
      }, 1, Date.now())
      expect(stored.title).toBe('Mural budget fix')
      const reloaded = stores.listCompartments('s1')[0]!
      expect(reloaded.title).toBe('Mural budget fix')
      expect(compartmentHeader(reloaded)).toBe('§C1§ · Mural budget fix')
      stores.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('P0-3: Chinese PROJECT_RULES directive guard', () => {
  it('protects Chinese workflow directives while leaving error messages and non-rule categories open', () => {
    expect(isDirectiveShapedProjectRule('PROJECT_RULES', '提交前，必须运行 npx vitest run')).toBe(true)
    expect(isDirectiveShapedProjectRule('PROJECT_RULES', '不得私自 push 到远端')).toBe(true)
    expect(isDirectiveShapedProjectRule('PROJECT_RULES', '严禁修改宿主配置文件')).toBe(true)
    expect(isDirectiveShapedProjectRule('PROJECT_RULES', '不要在未验证时声称完成')).toBe(true)
    expect(isDirectiveShapedProjectRule('PROJECT_RULES', '用户明确要求后才能创建提交')).toBe(true)
    // Technical subjects and error-prefix facts must NOT be falsely protected
    expect(isDirectiveShapedProjectRule('PROJECT_RULES', '参数必须为整数')).toBe(false)
    expect(isDirectiveShapedProjectRule('PROJECT_RULES', '报错：参数必须为整数')).toBe(false)
    expect(isDirectiveShapedProjectRule('CONSTRAINTS', '不得私自 push 到远端')).toBe(false)
  })
})

describe('P0-4: visibleMemoryIds deferred when historianBusy skips baseline refresh', () => {
  it('omits renderedMemoryIds when refreshBaseline is deferred so new memories stay searchable', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-vis-'))
    try {
      const stores = openStores(dir)
      const events = [
        { seq: 1, type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'hello' }] } },
      ]
      const session = {
        id: 's-vis',
        header: { cwd: dir },
        surface: { nodes: [1], replaceGeneration: 0 },
        snapshotEvents: () => events,
        append: () => ({ seq: 2 }),
      } as never
      const deferred = runManagementPass({
        session,
        sessionId: 's-vis',
        stores,
        policy: DEFAULT_POLICY,
        logger: { info: () => {}, warn: () => {} },
        pass: { kind: 'execute', reason: 'execute-threshold' },
        pressure: 70,
        historianBusy: true,
        memories: {
          digest: 'd1',
          lines: ['#1: fact one'],
          baselineIds: [1],
          newMemoryIds: [2],
          newLines: ['#2: fresh fact'],
        },
      })
      expect(deferred.baselineUpdated).toBe(false)
      expect(deferred.renderedMemoryIds).toBeUndefined()
      stores.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('P1-5: historian pre-publish stale-span guard (#1083)', () => {
  it('skips publishing when a covered surface node mutates while the historian is running', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-stale-'))
    try {
      const stores = openStores(dir)
      let mutableText = 'original tool output before drop'
      const events = () => [
        { seq: 1, type: 'user/message', data: { id: 'u1', role: 'user', content: [{ type: 'text', text: 'first' }] } },
        { seq: 2, type: 'assistant/message', data: { id: 'a1', role: 'assistant', content: [{ type: 'text', text: mutableText }] } },
        { seq: 3, type: 'user/message', data: { id: 'u2', role: 'user', content: [{ type: 'text', text: 'third' }] } },
        { seq: 4, type: 'user/message', data: { id: 'u3', role: 'user', content: [{ type: 'text', text: 'tail' }] } },
      ]
      const session = {
        id: 's-stale',
        header: {},
        surface: { nodes: [1, 2, 3, 4], replaceGeneration: 0 },
        snapshotEvents: events,
      } as never
      const nodes = [
        { seq: 1, role: 'user', text: 'first', hasText: true, isPlaceholder: false },
        { seq: 2, role: 'assistant', text: mutableText, hasText: true, isPlaceholder: false },
        { seq: 3, role: 'user', text: 'third', hasText: true, isPlaceholder: false },
        { seq: 4, role: 'user', text: 'tail', hasText: true, isPlaceholder: false },
      ] as never
      expect(spanFingerprint(nodes)).toBe(spanFingerprint(nodes))

      const journalEntries: Array<{ summary: string; data?: Record<string, unknown> }> = []
      const result = await runHistorian({
        stores,
        policy: { ...DEFAULT_POLICY, historianProtectedNodes: 1, historianMinNodes: 2 },
        logger: { info: () => {}, warn: () => {} },
        journal: {
          info: () => {},
          warn: (_k, summary, data) => { journalEntries.push({ summary, data }) },
          error: () => {},
        } as never,
        route: { provider: 'p', model: 'm' },
        llm: {
          async *stream() {
            // Mutate the covered node while the model is mid-generation.
            mutableText = '[dropped §1§]'
            yield {
              type: 'text-delta',
              index: 0,
              text: '<output><compartments><compartment title="T" importance="60">'
                + '<p1>Done.</p1><p2>Done.</p2><p3>Done.</p3><p4>Done.</p4>'
                + '</compartment></compartments><facts></facts><events></events></output>',
            }
            yield { type: 'finish', reason: { kind: 'stop' } }
          },
        },
      }, {
        sessionId: 's-stale',
        session,
        nodes,
      })

      expect(result).toBeUndefined()
      expect(stores.listCompartments('s-stale')).toHaveLength(0)
      expect(journalEntries.some(e => e.data?.phase === 'stale-span')).toBe(true)
      stores.close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
})

describe('P1-6: optimistic concurrency checks in classify-memories and profile-review', () => {
  it('skips writing stale ratings when a memory was edited while classify was running', async () => {
    let liveContent = 'original content'
    const written: unknown[] = []
    const outcome = await runClassifyTick({
      identity: 'dir:test',
      sessionId: 's-cls',
      staleAfterMs: 1_000,
      journal: { info: () => {}, warn: () => {}, error: () => {} } as never,
      route: { provider: 'p', model: 'm' },
      writer: {
        status: { ok: true, readOnly: false },
        listMemories: () => [
          { id: 10, category: 'ARCHITECTURE', content: 'original content', importance: null, status: 'active' },
          { id: 11, category: 'NAMING', content: 'unchanged content', importance: null, status: 'active' },
        ],
        getMemory: (_id, memId) => memId === 10
          ? { id: 10, category: 'ARCHITECTURE', content: liveContent, status: 'active' }
          : { id: 11, category: 'NAMING', content: 'unchanged content', status: 'active' },
        classifyMemories: (_id, entries) => {
          written.push(...entries)
          return entries.length
        },
      } as never,
      llm: {
        async *stream() {
          liveContent = 'edited by user during classify'
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({
              scores: [
                { id: 10, importance: 85, scope: 'project', shareable: false },
                { id: 11, importance: 40, scope: 'project', shareable: false },
              ],
            }),
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    })
    expect(outcome.skippedStale).toBe(1)
    expect(outcome.scored).toBe(1)
    expect(written).toHaveLength(1)
    expect((written[0] as { id: number }).id).toBe(11)
  })

  it('leaves a modified profile candidate alone if it changed while profile-review was answering', async () => {
    let candidate1Content = 'User prefers terse replies'
    const deleted: number[] = []
    const outcome = await runProfileReview({
      sessionId: 's-prof',
      minSessions: 1,
      threshold: 2,
      journal: { info: () => {}, warn: () => {}, error: () => {} } as never,
      route: { provider: 'p', model: 'm' },
      writer: {
        status: { ok: true },
        expireCandidates: () => 0,
        listCandidatesAfter: () => [
          { id: 1, sessionId: 's1', content: candidate1Content, createdAt: 1000 },
          { id: 2, sessionId: 's1', content: 'User wants Chinese output', createdAt: 1000 },
        ],
        listActiveProfiles: () => [],
        promoteProfile: () => 99,
        deleteCandidates: (ids) => {
          deleted.push(...ids)
          return ids.length
        },
      } as never,
      llm: {
        async *stream() {
          candidate1Content = 'User edited this candidate mid-review'
          yield {
            type: 'text-delta',
            index: 0,
            text: JSON.stringify({
              promote: [{ content: 'User wants Chinese output', consume_candidate_ids: [2] }],
              reject: [1],
            }),
          }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    })
    expect(outcome.skippedStale).toBe(1)
    expect(deleted).toEqual([2])
    expect(deleted).not.toContain(1)
  })
})

describe('P1-7: PTC inner tool call detection', () => {
  it('identifies nested programmatic calls via parent or differing rootCallId', () => {
    expect(isProgrammaticToolCall({ callId: 'c1' })).toBe(false)
    expect(isProgrammaticToolCall({ callId: 'c1', rootCallId: 'c1' })).toBe(false)
    expect(isProgrammaticToolCall({ callId: 'c2', rootCallId: 'c1' })).toBe(true)
    expect(isProgrammaticToolCall({ callId: 'c2', parent: { token: Symbol('t'), host: undefined } })).toBe(true)
  })
})

describe('P2-3 & P2-4: project-docs injection and image token estimation', () => {
  it('loads bounded project docs inside the project root and renders <project-docs> first in m[0]', () => {
    const dir = mkdtempSync(join(tmpdir(), 'mc-docs-'))
    try {
      writeFileSync(join(dir, 'ARCHITECTURE.md'), '# Arch\n\nDurable notes here.')
      mkdirSync(join(dir, 'docs'))
      writeFileSync(join(dir, 'docs', 'guide.md'), '# Guide\n\nDetails.')
      const docs = loadProjectDocs(dir, ['../escape.md', 'ARCHITECTURE.md', 'docs/guide.md'], 2_000)
      expect(docs.map(d => d.path)).toEqual(['ARCHITECTURE.md', 'docs/guide.md'])

      const rendered = renderBaseline({
        now: 0,
        baseline: [],
        delta: [],
        memories: ['#1: mem'],
        profileLines: ['user prefers Chinese'],
        projectDocs: docs,
        budgetTokens: 4_000,
        region: 'm0',
      })
      const docsIdx = rendered.indexOf('<project-docs>')
      const profileIdx = rendered.indexOf('<user-profile>')
      expect(docsIdx).toBeGreaterThan(-1)
      expect(profileIdx).toBeGreaterThan(docsIdx)
      expect(rendered).toContain('<doc path="ARCHITECTURE.md">')
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('prices inline image blocks by 0.70 tok/char and durable refs at the 1590-token tile baseline', () => {
    expect(estimateImageBlockTokens({ type: 'image', attachmentId: 'a1' })).toBe(IMAGE_BLOCK_TOKEN_ESTIMATE)
    expect(estimateImageBlockTokens({ type: 'image', data: 'a'.repeat(5_000) })).toBe(3_500)
    expect(estimateImageBlockTokens({ type: 'image', data: 'a'.repeat(100_000) })).toBe(16_000)
    const event = {
      seq: 1,
      type: 'user/message',
      data: {
        message: {
          role: 'user',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', attachmentId: 'img-1' },
          ],
        },
      },
    } as never
    const tokens = wireTokensOfSurfaceEvent(event, text => text.length)
    expect(tokens).toBe(4 + IMAGE_BLOCK_TOKEN_ESTIMATE)
  })
})
