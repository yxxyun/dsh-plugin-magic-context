/**
 * Auto-search hint: upstream opencode MC parity for text cleaning, keyword/CJK
 * relevance scoring, caveman compression, threshold filtering, multi-source
 * rendering, per-turn claim, and the searchForSession integration boundary.
 */
import { DatabaseSync } from 'node:sqlite'
import { rmSync } from 'node:fs'
import { afterEach, describe, expect, it } from 'vitest'
import { cavemanCompress } from '../src/core/caveman.ts'
import type { Journal } from '../src/core/journal.ts'
import {
  withMemoryHintContent,
  type MemorySearchHit,
} from '../src/core/memory-search.ts'
import {
  cleanSearchText,
  hintKeywordRelevance,
  keywordRelevance,
  matchedSearchSnippet,
  removeSystemReminders,
} from '../src/core/search-text.ts'
import { openStores } from '../src/core/stores.ts'
import { GIT_COMMIT_DDL } from '../src/core/git-commit-store.ts'
import { openMemoryLane } from '../src/dsh/memory-lane.ts'
import {
  autoSearchRelevance,
  buildSearchHint,
  extractUserPromptText,
  HINT_MAX_CHARS,
  HINT_TIMEOUT_MS,
  planSearchHint,
  SearchHintTracker,
  selectAutoSearchResults,
  type GitCommitHintCandidate,
  type MessageHintCandidate,
  type SearchHintCandidate,
} from '../src/dsh/search-hint.ts'
import { makeMemoryDb } from './helpers/memory-db'

const hit = (
  id: number,
  category: string,
  preview: string,
  score = 0.8,
  matchType: MemorySearchHit['matchType'] = 'fts',
): MemorySearchHit => ({ id, category, score, matchType, preview })

const commitHit = (
  message: string,
  daysAgo = 3,
  score = 0.8,
  matchType: GitCommitHintCandidate['matchType'] = 'fts',
): GitCommitHintCandidate => ({
  source: 'git_commit',
  sha: 'a'.repeat(40),
  shortSha: 'abcd123',
  message,
  committedAtMs: Date.now() - daysAgo * 24 * 60 * 60 * 1000,
  score,
  matchType,
})

const messageHit = (content: string, seq = 12, score = 0.8): MessageHintCandidate => ({
  source: 'message',
  seq,
  type: 'user/message',
  time: Date.now() - 60_000,
  content,
  score,
})

function stubSession(): { appended: Array<{ type: string; text: string }>; session: { append: unknown } } {
  const appended: Array<{ type: string; text: string }> = []
  return {
    appended,
    session: {
      append: (type: string, data: { content: Array<{ text: string }> }) => {
        appended.push({ type, text: data.content[0]?.text ?? '' })
        return appended.length
      },
    },
  }
}

function capturedJournal(kinds: string[]): Journal {
  return {
    info: (kind: string) => kinds.push(kind),
    warn: (kind: string) => kinds.push(kind),
    error: (kind: string) => kinds.push(kind),
  } as unknown as Journal
}

const PROMPT = 'why did the tenant boundary start trusting the org slug header again'
const MATCHING_MEMORY = 'tenant boundary must never start trusting org slug header again; checks fail closed'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0).reverse()) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 })
    } catch {
      /* best effort */
    }
  }
})

describe('search-text (upstream shared/search-text.ts)', () => {
  it('scores space-separated keywords identically to upstream', () => {
    const cases: Array<[string, string, number]> = [
      ['explain historian cache wiring', 'cache icons', 0.2],
      ['historian cache wiring', 'historian cache wiring details', 0.8],
      ['please explain cache wiring to me', 'cache wiring', 0.8 * (2 / 3)],
      ['CACHE cache cache_timeout', 'cache_timeout', 0.4],
      ['how are you', 'how are you', 0],
      ['historian cache', '<task>historian cache</task>', 0],
    ]
    for (const [query, content, expected] of cases) {
      expect(keywordRelevance(query, content)).toBeCloseTo(expected, 10)
      expect(hintKeywordRelevance(query, content)).toBeCloseTo(expected, 10)
    }
  })

  it('matches unspaced CJK clauses with character bigrams and rejects single-token coincidence', () => {
    expect(hintKeywordRelevance('MC_Maze 残差怎样汇总？', 'MC_Maze 残差按种子汇总。')).toBeCloseTo(2 / 3, 10)
    expect(hintKeywordRelevance('MC_Maze 残差怎样汇总？', 'MC_Maze 差旅报销规定。')).toBeLessThan(0.6)
    expect(hintKeywordRelevance('我们可以怎样汇总残差', '我们可以去吃饭')).toBeLessThan(0.6)
    expect(hintKeywordRelevance('残差', '残留')).toBe(0)
    expect(hintKeywordRelevance('差', '残差')).toBeCloseTo(0.8, 10)
    expect(hintKeywordRelevance('cache残差', 'cache残差按种子汇总')).toBeCloseTo(0.8, 10)
    // Real failing prompt from production: single shared token "dsh" must not pass 0.6.
    expect(
      hintKeywordRelevance(
        'dsh-mc根据上下文推荐的记忆内容对吗？ 跟opencode版的mc的行为一致吗？',
        'Any plugin source change requires `npm run build` followed by plugin reload via `plugin_manager set_plugin include:magic-context-dsh`.',
      ),
    ).toBeLessThan(0.6)
  })

  it('strips nested reminder and task blocks cleanly', () => {
    expect(
      removeSystemReminders(
        'before <SYSTEM-REMINDER origin="host">outer <system-reminder>inner</system-reminder> tail</SYSTEM-REMINDER> after',
      ),
    ).toBe('before  after')
    expect(cleanSearchText('<task_cohort><task>hidden</task>status</task_cohort> actual')).toBe('actual')
    expect(cleanSearchText('<task id="cut">truncated…')).toBe('')
  })

  it('picks the densest matching passage for message snippets', () => {
    const content = `Header cache. ${'padding '.repeat(150)}Historian cache wiring uses incremental pools. ${'trailing '.repeat(100)}`
    const snippet = matchedSearchSnippet(content, 'historian cache wiring', 80)
    expect(snippet).toContain('Historian cache wiring')
    expect(snippet).not.toContain('Header')
    expect(matchedSearchSnippet(content, 'unrelated deployment')).toBe('')
  })
})

describe('cavemanCompress (upstream unicode-v2)', () => {
  it('compresses English prose at ultra while preserving paths, inline code, URLs, and CJK', () => {
    const out = cavemanCompress(
      'install fails because Node handles `stdin` differently in src/core/memory-search.ts and 中文保持原样',
      'ultra',
    )
    expect(out).toContain('//')
    expect(out).toContain('`stdin`')
    expect(out).toContain('src/core/memory-search.ts')
    expect(out).toContain('中文保持原样')
  })

  it('skips English word lists when wordRules is none', () => {
    const spanish = 'Voy a revisar si quite la cache'
    expect(cavemanCompress(spanish, 'ultra', 'none')).toBe(spanish)
    expect(cavemanCompress(spanish, 'ultra', 'english')).toBe('Voy revisar si la cache')
  })
})

describe('autoSearchRelevance and selectAutoSearchResults', () => {
  it('scores full memory content via WeakMap independently of preview truncation', () => {
    const full = `${'unrelated '.repeat(40)}historian cache wiring`
    const truncated = hit(1, 'ARCHITECTURE', full.slice(0, 80), 0.8, 'hybrid')
    const attached = withMemoryHintContent(truncated, full)
    expect(autoSearchRelevance('historian cache wiring', attached)).toBeCloseTo(0.8, 10)
    // WeakMap does not pollute serialized MemorySearchHit shape.
    expect(JSON.stringify(attached)).toBe(JSON.stringify({
      id: 1, category: 'ARCHITECTURE', score: 0.8, matchType: 'hybrid', preview: full.slice(0, 80),
    }))
  })

  it('never trusts retrieval rank on hybrid/fts results, and trusts score only for pure semantic', () => {
    const fts = hit(1, 'CONSTRAINTS', 'MC_Maze 差旅报销规定。', 0.95, 'fts')
    const hybrid = hit(2, 'CONSTRAINTS', 'MC_Maze 差旅报销规定。', 0.95, 'hybrid')
    const semantic = hit(3, 'CONSTRAINTS', 'MC_Maze 差旅报销规定。', 0.72, 'semantic')
    expect(autoSearchRelevance('MC_Maze 残差怎样汇总？', fts)).toBeLessThan(0.6)
    expect(autoSearchRelevance('MC_Maze 残差怎样汇总？', hybrid)).toBeLessThan(0.6)
    expect(autoSearchRelevance('MC_Maze 残差怎样汇总？', semantic)).toBe(0.72)
  })

  it('filters by threshold and stably orders survivors by relevance', () => {
    const candidates: SearchHintCandidate[] = [
      { ...messageHit('first-ranked', 1, 1.0), relevanceScore: 0.7 },
      { ...messageHit('below', 2, 0.95), relevanceScore: 0.5 },
      { ...messageHit('most-relevant', 3, 0.9), relevanceScore: 0.95 },
      { ...messageHit('tied', 4, 0.8), relevanceScore: 0.7 },
    ]
    const selected = selectAutoSearchResults(candidates, 0.6)
    expect(selected.map(item => (item as MessageHintCandidate).content)).toEqual([
      'most-relevant',
      'first-ranked',
      'tied',
    ])
  })
})

describe('extractUserPromptText', () => {
  it('strips nested system reminders, HTML comments, XML tags, and §N§ prefixes', () => {
    const raw = '§42§ <system-reminder>outer <system-reminder>inner</system-reminder></system-reminder><!-- +5m --><tag>real question</tag>'
    expect(extractUserPromptText(raw)).toBe('real question')
  })
})

describe('buildSearchHint', () => {
  it('returns null without hits', () => {
    expect(buildSearchHint([])).toBeNull()
  })

  it('renders memory (caveman-ultra), git_commit (sha + age), and message fragments', () => {
    const hint = buildSearchHint(
      [
        hit(1, 'PROJECT_RULES', 'install fails because Node handles stdin differently'),
        commitHit('install: force bun runtime', 5),
        messageHit('Header. Historian cache wiring uses incremental pools.', 9),
      ],
      { query: 'historian cache wiring' },
    )
    expect(hint).toContain('<ctx-search-hint>')
    expect(hint).toContain('Your memory may contain 3 related fragments:')
    expect(hint).toContain('//')
    expect(hint).toContain('commit abcd123 5d ago: install: force bun runtime')
    expect(hint).toContain('Historian cache wiring')
    expect(hint).toContain('run ctx_search')
    expect(hint?.endsWith('</ctx-search-hint>')).toBe(true)
  })

  it('renders memory from the 220-char preview, keeping full content only for scoring', () => {
    const preview = 'short memory preview'
    const attached = withMemoryHintContent(
      hit(1, 'ARCHITECTURE', preview),
      `${preview} ${'hidden-tail-marker '.repeat(20)}`,
    )
    const hint = buildSearchHint([attached], { query: 'short memory preview' }) ?? ''
    expect(hint).toContain('short memory preview')
    expect(hint).not.toContain('hidden-tail-marker')
  })

  it('bounds the fragment count, each fragment, and the whole block', () => {
    const many = Array.from({ length: 6 }, (_unused, index) => hit(index + 1, 'CONSTRAINTS', 'x'.repeat(300)))
    const hint = buildSearchHint(many) ?? ''
    expect(hint.split('\n').filter(line => line.startsWith('- '))).toHaveLength(3)
    for (const line of hint.split('\n').filter(entry => entry.startsWith('- '))) {
      expect(line.length).toBeLessThanOrEqual(82)
      expect(line).toContain('…')
    }
    expect(hint.length).toBeLessThanOrEqual(HINT_MAX_CHARS)
  })
})

describe('SearchHintTracker', () => {
  it('claims one hint per turn and per session', () => {
    const tracker = new SearchHintTracker()
    expect(tracker.claim('s1', 'turn-1')).toBe(true)
    expect(tracker.claim('s1', 'turn-1')).toBe(false)
    expect(tracker.claim('s1', 'turn-2')).toBe(true)
    expect(tracker.claim('s2', 'turn-1')).toBe(true)
    tracker.forget('s1')
    expect(tracker.claim('s1', 'turn-1')).toBe(true)
  })
})

describe('planSearchHint', () => {
  it('uses upstream default limits', () => {
    expect(HINT_TIMEOUT_MS).toBe(1_000)
  })

  const run = async (
    options: {
      text?: string
      hits?: readonly SearchHintCandidate[]
      search?: unknown
      tracker?: SearchHintTracker
      timeoutMs?: number
      scoreThreshold?: number
      kinds?: string[]
    } = {},
  ) => {
    const stub = stubSession()
    const kinds = options.kinds ?? []
    const search = 'search' in options ? options.search : (async () => options.hits ?? [])
    const outcome = await planSearchHint(
      {
        search: search as never,
        journal: capturedJournal(kinds),
        tracker: options.tracker ?? new SearchHintTracker(),
        ...options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs },
        ...options.scoreThreshold === undefined ? {} : { scoreThreshold: options.scoreThreshold },
      },
      {
        sessionId: 's1',
        session: stub.session,
        text: options.text ?? PROMPT,
        turnKey: 'turn-1',
      },
    )
    return { outcome, stub, kinds }
  }

  it('returns the hint as an admitted-batch message when relevance passes threshold', async () => {
    const { outcome, stub, kinds } = await run({ hits: [hit(1, 'PROJECT_RULES', MATCHING_MEMORY)] })
    expect(outcome.action).toBe('hinted')
    expect(stub.appended).toHaveLength(0)
    const message = outcome.action === 'hinted' ? outcome.message : undefined
    expect(message?.role).toBe('user')
    expect(message?.id).toEqual(expect.any(String))
    expect(message?.source).toMatchObject({ kind: 'magic-context', form: 'notice' })
    expect((message?.content as Array<{ text: string }>)[0]?.text).toContain('<ctx-search-hint>')
    expect(kinds).toContain('search-hint')
  })

  it('stays quiet with below-threshold when FTS returns weak/unrelated matches', async () => {
    const weak = [
      hit(1, 'CONSTRAINTS', 'Any plugin source change requires npm run build for dsh', 0.8, 'fts'),
      hit(2, 'CONSTRAINTS', 'tenant checks fail closed', 0.4, 'fts'),
    ]
    const { outcome } = await run({ hits: weak })
    expect(outcome).toEqual({ action: 'quiet', reason: 'below-threshold' })
  })

  it('allows pure semantic matches at or above threshold', async () => {
    const semantic = [hit(1, 'ARCHITECTURE', 'unrelated wording with strong cosine', 0.68, 'semantic')]
    const { outcome } = await run({ hits: semantic })
    expect(outcome.action).toBe('hinted')
  })

  it('searches the full cleaned prompt instead of truncating at 400 characters', async () => {
    const text = `${'-'.repeat(450)} historian cache wiring`
    let observed = ''
    const { outcome } = await run({
      text,
      search: async (_session: unknown, query: string) => {
        observed = query
        return [hit(1, 'CONSTRAINTS', 'historian cache wiring details')]
      },
    })
    expect(observed).toBe(text)
    expect(outcome.action).toBe('hinted')
  })

  it('hints once per turn even though preStep runs per model step', async () => {
    const tracker = new SearchHintTracker()
    const first = await run({ hits: [hit(1, 'CONSTRAINTS', MATCHING_MEMORY)], tracker })
    const second = await run({ hits: [hit(1, 'CONSTRAINTS', MATCHING_MEMORY)], tracker })
    expect(first.outcome.action).toBe('hinted')
    expect(second.outcome).toMatchObject({ action: 'quiet', reason: 'already-hinted' })
    expect(second.stub.appended).toHaveLength(0)
  })

  it('stays quiet for short input (after stripping reminders), slash commands, stacked hints, and empty hits', async () => {
    expect((await run({ text: 'hi' })).outcome).toMatchObject({ action: 'quiet', reason: 'too-short' })
    expect(
      (await run({ text: '<system-reminder>very long injected host context block</system-reminder> hi' })).outcome,
    ).toMatchObject({ action: 'quiet', reason: 'too-short' })
    expect((await run({ text: '/ctx-status now please' })).outcome).toMatchObject({ action: 'quiet', reason: 'not-a-prompt' })
    expect((await run({ text: `${PROMPT}\n<ctx-search-hint>already</ctx-search-hint>` })).outcome).toMatchObject({
      action: 'quiet',
      reason: 'not-a-prompt',
    })
    expect((await run({ hits: [] })).outcome).toMatchObject({ action: 'quiet', reason: 'no-hits' })
    expect((await run({ search: undefined })).outcome).toMatchObject({ action: 'quiet', reason: 'lane-off' })
  })

  it('never lets a slow or failing search reach the turn', async () => {
    const hanging = new Promise<readonly SearchHintCandidate[]>(() => {})
    expect((await run({ search: () => hanging, timeoutMs: 20 })).outcome).toMatchObject({ action: 'failed', reason: 'timeout' })
    const boom = async (): Promise<readonly SearchHintCandidate[]> => { throw new Error('fts exploded') }
    expect((await run({ search: boom })).outcome).toMatchObject({ action: 'failed', reason: 'search-failed' })
  })

  it('aborts the in-flight search signal at the deadline, like the upstream withAutoSearchDeadline', async () => {
    let observed: AbortSignal | undefined
    let onAbort: (() => void) | undefined
    const aborted = new Promise<void>(resolve => { onAbort = resolve })
    const { outcome } = await run({
      timeoutMs: 20,
      search: (_session: unknown, _query: string, _limit: number, signal?: AbortSignal) => {
        observed = signal
        signal?.addEventListener('abort', () => onAbort?.(), { once: true })
        return new Promise<readonly SearchHintCandidate[]>(() => {})
      },
    })
    expect(outcome).toMatchObject({ action: 'failed', reason: 'timeout' })
    await aborted
    expect(observed?.aborted).toBe(true)
  })
})

describe('memory-lane searchForSession integration', () => {
  it('preserves full content for scoring, merges git_commit + message lanes, and does not bump memory_stats hits', async () => {
    const { path: memPath, dir } = makeMemoryDb({
      prefix: 'mc-hint-lane-',
      schemaVersion: 95,
      mutationLog: true,
      projectState: true,
    })
    tempDirs.push(dir)

    const projectIdentity = 'git:1111111111111111111111111111111111111111'
    const longContent = `${'padding '.repeat(45)}historian cache wiring uses incremental pools`
    const db = new DatabaseSync(memPath)
    try {
      db.exec("CREATE VIRTUAL TABLE memories_fts USING fts5(content, content='memories', content_rowid='id')")
      db.exec(GIT_COMMIT_DDL)
      const now = Date.now()
      db.prepare(
        `INSERT INTO memories(
           project_path, category, content, normalized_hash, importance, scope, shareable,
           source_type, seen_count, retrieval_count, first_seen_at, created_at, updated_at,
           last_seen_at, last_retrieved_at, status, verification_status)
         VALUES(?, 'ARCHITECTURE', ?, 'h1', 80, 'project', 0, 'agent', 1, 0, 0, ?, ?, ?, NULL, 'active', 'unverified')`,
      ).run(projectIdentity, longContent, now, now, now)
      db.exec('INSERT INTO memories_fts(rowid, content) SELECT id, content FROM memories')
      db.prepare(
        `INSERT INTO git_commits(project_path, sha, short_sha, message, author, committed_at, indexed_at)
         VALUES(?, ?, 'abc1234', 'fix: historian cache wiring', 'dev', ?, ?)`,
      ).run('D:/work/repo', 'b'.repeat(40), now - 86_400_000, now)
      db.prepare(
        `INSERT INTO git_commits_fts(sha, project_path, message) VALUES(?, ?, ?)`,
      ).run('b'.repeat(40), 'D:/work/repo', 'fix: historian cache wiring')
    } finally {
      db.close()
    }

    const stores = openStores(dir)
    let seenFields: unknown
    let legacyCalled = false
    let sessionSignal: AbortSignal | undefined
    const sessionQuery = {
      searchEvents: async () => {
        legacyCalled = true
        throw new Error('legacy sessionQuery must not run when DSH 0.4 sessionSearch is present')
      },
    }
    const sessionSearch = {
      capabilities: () => ({ enabled: true, maxLimit: 100 }),
      searchSession: async (request: { fields?: unknown }, options?: { signal?: AbortSignal }) => {
        seenFields = request.fields
        sessionSignal = options?.signal
        return {
          items: [{ field: 'prompt', seq: 3, time: Date.now() - 60_000, snippet: 'historian cache wiring details' }],
        }
      },
    }
    const ctx = {
      logger: { info: () => {}, warn: () => {}, error: () => {} },
      get: (service: string) => service === 'sessionSearch'
        ? sessionSearch
        : service === 'sessionQuery' ? sessionQuery : undefined,
    }
    const lane = openMemoryLane(
      ctx as never,
      { memory: { dbPath: memPath, project: projectIdentity } },
      stores,
    )
    try {
      expect(lane.searchForSession).toBeDefined()
      const controller = new AbortController()
      const candidates = await lane.searchForSession!(
        { id: 'ses-1', header: { cwd: 'D:/work/repo' } },
        'historian cache wiring',
        10,
        controller.signal,
      )
      // All three lanes contributed candidates.
      expect(candidates.some(c => c.source === undefined || c.source === 'memory')).toBe(true)
      expect(candidates.some(c => c.source === 'git_commit')).toBe(true)
      expect(candidates.some(c => c.source === 'message')).toBe(true)

      // The long memory's matching terms are past the 220-char preview, yet
      // autoSearchRelevance scores its FULL content via WeakMap and passes 0.6.
      const mem = candidates.find((c): c is MemorySearchHit => c.source === undefined || c.source === 'memory')!
      expect(mem.preview).not.toContain('historian cache wiring')
      expect(autoSearchRelevance('historian cache wiring', mem)).toBeCloseTo(0.8, 10)

      // Auto-search's message lane uses upstream's message scope: only prompt
      // and response, not tool/system events the host also indexes.
      expect(seenFields).toEqual(['prompt', 'response'])
      expect(legacyCalled).toBe(false)
      expect(sessionSignal).toBe(controller.signal)

      // Upstream `countRetrievals: false`: auto-search must NOT record hits in memory_stats.
      expect(stores.listMemoryStats(projectIdentity)).toEqual([])
    } finally {
      lane.memorySearch?.close()
      lane.memoryRecall?.close()
      lane.memoryWriter?.close()
      lane.profileWriter?.close()
      stores.close()
    }
  })
})
