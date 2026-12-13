/**
 * The read-only dashboard: one HTML page plus the JSON routes behind it.
 *
 * Why this exists at all: upstream Magic Context ships
 * `packages/dashboard` — a Tauri desktop app whose Rust half opens the SQLite
 * files directly. That shape does not transplant into DSH (a plugin cannot ship
 * a window, and the harness already owns a web server), but the *information* it
 * shows is exactly what this adapter's operator needs: which Sessions are
 * compacting, what the historian has digested, how much of the corpus is
 * verified, and what the journal has been doing. So the same data surface is
 * served from a route we own, as plain HTML + JSON, with no build step and no
 * new dependency — the same contract `src/client/index.js` keeps.
 *
 * Read-only by construction.
 *
 * Every route is a GET that calls only the store's `list*`/`get*` readers.
 * Upstream lets the dashboard write memories and edit config; doing that from a
 * page with no authentication (see below) would hand anyone on the loopback
 * interface a corpus editor, so the corpus editor is out of scope on purpose.
 *
 * The pressure thresholds are NOT editable here. They live in `config.policy`,
 * which the Plugins page's own config card already edits — that card writes
 * through the host's `configEditor.edit` and applies without a remount. An
 * earlier version of this file added a second, plugin-owned overlay file for the
 * same two numbers; it was removed because two writable copies of one preference
 * can disagree, and nothing then says which one the pass used.
 *
 * Authentication: like `/mc-telemetry`, this route has none beyond the loopback
 * bind — the web server's own cookie gate sits in front of `/` and `/api`, and a
 * plugin prefix route is not behind it. The consequence is a hard rule this file
 * keeps: NO message content, NO memory content, NO file contents. Counts,
 * timestamps, kinds, identities, and compartment tier headers only. The journal
 * already stores no message text by construction; the corpus rows are never
 * serialized here.
 */
import { sessionOf } from './telemetry.ts'

// Re-exported: `sessionOf` lived here before it was de-duplicated, and callers
// (including the dashboard's own tests) import it from this module's surface.
export { sessionOf }
import type { AdapterStores, SessionSummaryRow } from '../core/stores.ts'
import { scanSessionWorkspaces } from '../core/session-sweep.ts'
import { SCHEMA_VERSION } from '../core/stores.ts'
import type { Journal, JournalLevel } from '../core/journal.ts'
import type { MemoryWriter } from '../core/memory-write.ts'
import type { PressurePolicy } from '../core/policy.ts'

/** The slice of the harness request/response we use (structural, no imports). */
export interface DashboardRequest {
  readonly url?: string
  readonly method?: string
  readonly headers?: Record<string, string | string[] | undefined>
  /** Body events, for the one POST route. Absent on a plain GET double. */
  on?(event: 'data' | 'end' | 'error', listener: (chunk?: unknown) => void): unknown
}
export interface DashboardResponse {
  writeHead(status: number, headers?: Record<string, string>): unknown
  write?(chunk: string): unknown
  end(chunk?: string): unknown
  readonly writableEnded?: boolean
  on?(event: string, listener: () => void): unknown
}

export interface DashboardDeps {
  readonly stores: AdapterStores
  readonly journal?: Journal
  /**
   * The corpus writer, for the project list and the memory tallies. Optional:
   * an install whose `memories.db` is missing still gets the session half, and
   * the projects panel renders an explicit "corpus unavailable" instead of an
   * empty list that would read as "no memories".
   */
  readonly memoryWriter?: MemoryWriter
  /**
   * The user-directive pool, metadata only.
   *
   * Deliberately narrower than `ProfileWriter`: the dashboard is unauthenticated
   * beyond the loopback bind, and candidate rows ARE prose the user wrote about
   * themselves. This slice can count, date and attribute them; it cannot read a
   * word of them, so the page cannot leak what it never receives.
   */
  /**
   * The host's live model registry, for the settings card's provider/model
   * pickers.
   *
   * Why the Host answers this instead of the card calling an RPC: the client
   * RPC that used to serve the directory was renamed between host versions
   * (`session.modelCatalog` -> `models.catalog`), and a card that reads the
   * wrong name does not fail — it silently renders empty text boxes. This
   * process always has the registry, so one route makes the picker independent
   * of which client RPC a given shell exposes.
   */
  readonly llmCatalog?: {
    groupIds(): readonly string[]
    modelsOf(groupId: string): Promise<readonly { id: string; name: string }[]>
  }
  readonly directivePool?: {
    countCandidates(): number
    listCandidates(limit: number): readonly {
      readonly id: number
      readonly sessionId?: string
      readonly compartmentStart?: number
      readonly compartmentEnd?: number
      readonly createdAt?: number
    }[]
  }
  /**
   * Session id → workspace key. Injectable so a test never touches the filesystem;
   * absent means "scan the host's sessions directory".
   */
  readonly sessionWorkspaces?: () => Map<string, string>
  /** Live adapter state for the header. */
  readonly meta: () => {
    readonly engine?: string
    readonly memory?: string
    readonly memoryWrite?: string
    readonly toolsMode?: string
  }
  readonly startedAt?: number
  readonly now?: () => number
  /** Session ids the process currently serves, newest first. */
  readonly liveSessions?: () => readonly string[]
}

export interface DashboardService {
  handle(req: DashboardRequest, res: DashboardResponse): void
  /** The JSON payloads, also used by the tests. */
  sessions(): Record<string, unknown>
  overview(): Record<string, unknown>
  session(sessionId: string): Record<string, unknown> | undefined
  /** The cache page: 24h economy, the misses behind it, and the rebuilds that caused them. */
  cache(): Record<string, unknown>
  /** The user-directive pool: counted and dated, never quoted. */
  directives(): Record<string, unknown>
  /** 24h pressure and cache-hit series, 15-minute buckets. */
  trend(): Record<string, unknown>
  /**
   * Provider groups and their models, straight from this process's registry.
   *
   * The settings card's pickers read this route instead of a client RPC: the
   * RPC moved between host versions and a card that reads the wrong name
   * renders empty boxes without failing.
   */
  models(): Promise<{ groups: Array<{ id: string; models: Array<{ id: string; name: string }> }>; unavailable?: string }>
  journalTail(limit: number, sessionId?: string): Record<string, unknown>
  projects(): Record<string, unknown>
  /** The page itself (one string; cheap to rebuild, no template engine). */
  html(options?: { readonly embed?: boolean }): string
  close(): void
}

const DAY_MS = 24 * 60 * 60_000

/**
 * Normalize a `?session=` query value.
 * @param raw - the request URL's first `session` parameter.
 * @returns the Session id, or undefined for absent/empty.
 */
/**
 * Clamp a `?limit=` query value to a sane page size.
 * @param raw - the raw query parameter.
 * @param fallback - used when absent or unparsable.
 * @param max - the hard ceiling; a page that big is never useful and can be slow.
 */
export function limitOf(raw: string | null | undefined, fallback: number, max: number): number {
  if (raw === null || raw === undefined) return fallback
  const value = Number.parseInt(raw, 10)
  if (!Number.isFinite(value) || value <= 0) return fallback
  return Math.min(value, max)
}

export function createDashboardService(deps: DashboardDeps): DashboardService {
  const now = deps.now ?? Date.now

  const safe = <T>(read: () => T, fallback: T): T => {
    try {
      return read()
    } catch {
      /* a locked or missing table must degrade, not 500 */
      return fallback
    }
  }

  /** 24h window start, resolved per call so a long-lived service stays correct. */
  const since24h = (): number => now() - DAY_MS

  const rollup = (): Record<string, number> => {
    const since = now() - DAY_MS
    const counts: Record<string, number> = {}
    let errors = 0
    for (const row of safe(() => deps.stores.journalByKind(since), [])) {
      counts[row.kind] = (counts[row.kind] ?? 0) + row.count
      if (row.level === 'error') errors += row.count
    }
    return { ...counts, errors }
  }

  const sessions = (): Record<string, unknown> => {
    // One two-level readdir per request. Cheap next to the aggregate query it
    // joins against, and the only source that knows a session's workspace.
    const workspaces = deps.sessionWorkspaces?.() ?? safe(() => scanSessionWorkspaces(), new Map<string, string>())
    const rows: readonly SessionSummaryRow[] = safe(() => deps.stores.listSessions(500), [])
    const live = new Set(safe(() => deps.liveSessions?.() ?? [], []))
    return {
      generatedAt: now(),
      schemaVersion: SCHEMA_VERSION,
      dbPath: safe(() => deps.stores.dbPath, ''),
      // The workspace key comes from the host's own directory layout, because
      // nothing in the adapter records a cwd: see `scanSessionWorkspaces`.
      sessions: rows.map(row => {
        const workspace = workspaces.get(row.sessionId)
        return {
          ...row,
          live: live.has(row.sessionId),
          ...workspace === undefined ? {} : { workspace },
        }
      }),
    }
  }

  const overview = (): Record<string, unknown> => {
    const rows = safe(() => deps.stores.listSessions(500), [])
    const bounds = safe(() => deps.stores.journalBounds(), { rows: 0 })
    const projects = safe(() => deps.memoryWriter?.listProjects(500) ?? [], [])
    const corpus = safe(() => deps.memoryWriter?.status, undefined)
    // Computed once: the rollup walks every journal row of the window.
    const rollup24h = rollup()
    return {
      generatedAt: now(),
      adapter: {
        schemaVersion: SCHEMA_VERSION,
        uptimeMs: deps.startedAt === undefined ? undefined : now() - deps.startedAt,
        ...deps.meta(),
      },
      store: {
        dbPath: safe(() => deps.stores.dbPath, ''),
        corpusPath: safe(() => deps.memoryWriter?.dbPath, undefined),
        journalRows: bounds.rows,
        journalOldest: bounds.oldest,
        journalNewest: bounds.newest,
        corpus: corpus === undefined ? undefined : {
          ok: corpus.ok,
          ...corpus.detail === undefined ? {} : { detail: corpus.detail },
          ...corpus.corpusVersion === undefined ? {} : { corpusVersion: corpus.corpusVersion },
        },
      },
      totals: {
        sessions: rows.length,
        liveSessions: safe(() => deps.liveSessions?.() ?? [], []).length,
        compartments: rows.reduce((sum, row) => sum + row.compartments, 0),
        landedCompartments: rows.reduce((sum, row) => sum + row.landedCompartments, 0),
        pendingDrops: rows.reduce((sum, row) => sum + row.pendingDrops, 0),
        notes: rows.reduce((sum, row) => sum + row.notes, 0),
        projects: projects.length,
        memories: projects.reduce((sum, row) => sum + row.memories, 0),
        activeMemories: projects.reduce((sum, row) => sum + row.active, 0),
        unverifiedMemories: projects.reduce((sum, row) => sum + row.unverified, 0),
      },
      rollup24h: rollup24h,
      // The reclaim lane's real yield. `rollup24h['drop-landed']` counts ROWS,
      // and one row batches every queued stamp of a pass (measured 2026-11-09:
      // 165 tags in a single row), so the count reads as "1" and the lane looks
      // idle. Serve the batched payload too: tags actually landed and their
      // token estimate.
      reclaim24h: {
        rows: rollup24h['drop-landed'] ?? 0,
        tags: safe(() => deps.stores.journalSumField('drop-landed', 'count', since24h()), 0),
        estTokens: safe(() => deps.stores.journalSumField('drop-landed', 'estTokens', since24h()), 0),
      },
      // Cache accounting over the same 24h window, and the shape of the misses.
      // The hit rate answers "how much did we lose"; the buckets answer "when",
      // which is the only part a reader can act on: measured 2026-11-19, 59 of
      // 1,118 request pairs accounted for 92% of the miss tokens and all of them
      // were gaps past the provider's 5-minute cache TTL.
      // What pressure is at RIGHT NOW, so the first screen answers "is it tight"
      // before any 24h aggregate does. Newest reading only; journal rows are
      // newest-first, so the first match wins without a sort.
      pressureNow: (() => {
        const entry = safe(() => deps.stores.listJournal({ limit: 120 }), [])
          .find(row => row.kind === 'context-pressure')
        if (entry === undefined || entry.data === undefined) return undefined
        const tokens = typeof entry.data.projectedTokens === 'number' ? entry.data.projectedTokens : undefined
        const window = typeof entry.data.contextWindow === 'number' ? entry.data.contextWindow : undefined
        if (tokens === undefined || window === undefined || window <= 0) return undefined
        return { at: entry.at, tokens, window, percent: tokens / window * 100 }
      })(),
      cache24h: cacheWindow(),
      // What the newest pass did to the cacheable prefix, and why the newest
      // baseline folded. Both are single-row reads: the panel already renders
      // one-line summaries, so the dashboard mirrors that shape.
      servedLast: servedLast(),
    }
  }

  /**
   * Cache usage over the window, split by the gap since the previous request.
   *
   * The gap is the diagnostic: a miss inside a burst is our own doing (a pass
   * edited history it had no permission to touch), while a miss after a gap is
   * the provider expiring its cache and costs nothing we could have avoided.
   * Reporting one number would blur exactly the distinction this card exists for.
   */
  const cacheWindow = (): Record<string, unknown> => {
    const rows = safe(() => deps.stores.listUsageSince(since24h()), [])
    const bySession = new Map<string, Array<{ at: number; read: number; input: number; write: number }>>()
    for (const row of rows) {
      const list = bySession.get(row.sessionId) ?? []
      list.push({
        at: row.recordedAt,
        read: row.cacheReadTokens ?? 0,
        input: row.inputTokens ?? 0,
        write: row.cacheWriteTokens ?? 0,
      })
      bySession.set(row.sessionId, list)
    }
    let read = 0
    let input = 0
    let write = 0
    let reported = false
    let requests = 0
    let missTokens = 0
    let totalMiss = 0
    let partialMiss = 0
    const buckets: Record<string, { miss: number; total: number }> = {
      'lt1m': { miss: 0, total: 0 },
      '1to5m': { miss: 0, total: 0 },
      '5to15m': { miss: 0, total: 0 },
      'gt15m': { miss: 0, total: 0 },
    }
    for (const list of bySession.values()) {
      list.sort((left, right) => left.at - right.at)
      for (let index = 0; index < list.length; index += 1) {
        const row = list[index] as { at: number; read: number; input: number; write: number }
        if (row.read <= 0 && row.write <= 0) continue
        reported = true
        requests += 1
        read += row.read
        input += row.input
        write += row.write
        missTokens += row.input
        // Same three states as the panel: a zero read is the provider's TTL, a
        // small read against a large input is a prefix we changed. One counter
        // would blur the only distinction this card exists to draw.
        if (row.read === 0) totalMiss += 1
        else if (row.input > 0) partialMiss += 1
        const previous = index === 0 ? undefined : list[index - 1]
        if (previous === undefined) continue
        const gap = row.at - previous.at
        const key = gap < 60_000 ? 'lt1m' : gap < 300_000 ? '1to5m' : gap < 900_000 ? '5to15m' : 'gt15m'
        const bucket = buckets[key] as { miss: number; total: number }
        bucket.miss += row.input
        bucket.total += row.input + row.read + row.write
      }
    }
    const total = read + input + write
    return {
      reported,
      requests,
      readTokens: read,
      inputTokens: input,
      writeTokens: write,
      missTokens,
      totalMissRequests: totalMiss,
      partialMissRequests: partialMiss,
      ...reported && total > 0 ? { hitRate: read / total } : {},
      buckets,
    }
  }

  /** The newest pass's served comparison and the newest HARD rebuild's reason. */
  const servedLast = (): Record<string, unknown> => {
    let served: Record<string, unknown> | undefined
    let hardRebuild: Record<string, unknown> | undefined
    for (const entry of safe(() => deps.stores.listJournal({ limit: 200 }), [])) {
      if (served === undefined && entry.kind === 'pass' && entry.data !== undefined) {
        const view = entry.data.served
        if (view !== null && typeof view === 'object') {
          const record = view as Record<string, unknown>
          served = record.known === false
            ? { known: false }
            : {
              known: true,
              prefixIntact: record.prefixIntact === true,
              rewroteInPlace: record.rewroteInPlace === true,
              previousWasFirst: record.previousWasFirst === true,
              ...typeof record.firstChangeIndex === 'number' ? { firstChangeIndex: record.firstChangeIndex } : {},
              ...typeof record.appended === 'number' ? { appended: record.appended } : {},
              at: entry.at,
            }
        }
      }
      if (hardRebuild === undefined && entry.kind === 'baseline' && entry.data !== undefined && entry.data.mode === 'hard') {
        const reasons = Array.isArray(entry.data.hardReasons)
          ? entry.data.hardReasons.filter((item): item is string => typeof item === 'string')
          : []
        hardRebuild = {
          at: entry.at,
          ...typeof entry.data.hardReason === 'string' ? { reason: entry.data.hardReason } : {},
          ...reasons.length === 0 ? {} : { reasons },
          ...typeof entry.data.epoch === 'number' ? { epoch: entry.data.epoch } : {},
        }
      }
      if (served !== undefined && hardRebuild !== undefined) break
    }
    return {
      ...served === undefined ? {} : { served },
      ...hardRebuild === undefined ? {} : { hardRebuild },
    }
  }

  /**
   * The cache page: what a request costs, and why it stopped being free.
   *
   * The pill already answers "is the prefix intact right now" in two letters. This
   * route answers the questions those two letters cannot: WHEN the misses happened
   * (the buckets — a gap past the provider's cache TTL is a different fix from a
   * prefix we rewrote), WHICH rebuilds forced them, and what the passes decided in
   * between. Measured 2026-11-19 the panel could show a 12% hit rate and give no
   * way to tell an idle-gap miss from a rewrite, which are opposite problems.
   *
   * Every read is a bounded journal scan (`limit`), never a full-table walk.
   */
  const cachePage = (): Record<string, unknown> => {
    const entries = safe(() => deps.stores.listJournal({ limit: 600 }), [])
    const hardRebuilds: Record<string, unknown>[] = []
    const recentPasses: Record<string, unknown>[] = []
    for (const entry of entries) {
      if (entry.kind === 'baseline' && entry.data !== undefined && entry.data.mode === 'hard') {
        if (hardRebuilds.length >= 40) continue
        const reasons = Array.isArray(entry.data.hardReasons)
          ? entry.data.hardReasons.filter((item): item is string => typeof item === 'string')
          : typeof entry.data.hardReason === 'string' ? [entry.data.hardReason] : []
        hardRebuilds.push({
          at: entry.at,
          reasons,
          ...typeof entry.data.epoch === 'number' ? { epoch: entry.data.epoch } : {},
          ...typeof entry.data.estSurfaceTokens === 'number' ? { surfaceTokens: entry.data.estSurfaceTokens } : {},
        })
        continue
      }
      if (entry.kind === 'pass' && recentPasses.length < 24) {
        const data = entry.data ?? {}
        recentPasses.push({
          at: entry.at,
          decision: typeof data.decision === 'string' ? data.decision : undefined,
          band: typeof data.band === 'string' ? data.band : undefined,
          ...entry.sessionId === undefined ? {} : { sessionId: entry.sessionId },
        })
      }
      if (hardRebuilds.length >= 40 && recentPasses.length >= 24) break
    }
    return {
      generatedAt: now(),
      window24h: cacheWindow(),
      ...servedLast(),
      hardRebuilds,
      recentPasses,
    }
  }

  /**
   * The user-directive pool, counted and dated — never quoted.
   *
   * The review lane judges these candidates one batch at a time, so the questions
   * worth answering are "how big is the backlog", "how old is its oldest row" and
   * "which sessions produced it" — all of which are metadata. The prose stays in
   * the corpus; this route has no auth beyond the loopback bind.
   */
  const directives = (): Record<string, unknown> => {
    const pool = deps.directivePool
    if (pool === undefined) {
      return { generatedAt: now(), available: false, total: 0, candidates: [] }
    }
    const total = safe(() => pool.countCandidates(), 0)
    const rows = safe(() => pool.listCandidates(500), [])
    const bySession = new Map<string, number>()
    let oldest: number | undefined
    let newest: number | undefined
    for (const row of rows) {
      const key = row.sessionId ?? '(unknown session)'
      bySession.set(key, (bySession.get(key) ?? 0) + 1)
      if (typeof row.createdAt === 'number') {
        if (oldest === undefined || row.createdAt < oldest) oldest = row.createdAt
        if (newest === undefined || row.createdAt > newest) newest = row.createdAt
      }
    }
    return {
      generatedAt: now(),
      available: true,
      total,
      // The page shows `total` when the pool is bigger than one read, so the two
      // numbers must not silently disagree.
      listed: rows.length,
      oldest,
      newest,
      sessions: [...bySession.entries()]
        .map(([sessionId, count]) => ({ sessionId, count }))
        .sort((left, right) => right.count - left.count),
      candidates: rows.map(row => ({
        id: row.id,
        ...row.sessionId === undefined ? {} : { sessionId: row.sessionId },
        ...row.compartmentStart === undefined ? {} : { compartmentStart: row.compartmentStart },
        ...row.compartmentEnd === undefined ? {} : { compartmentEnd: row.compartmentEnd },
        ...row.createdAt === undefined ? {} : { createdAt: row.createdAt },
      })),
    }
  }

  /**
   * 24h series, bucketed to 15 minutes.
   *
   * A snapshot cannot answer "getting better or worse", which is the only question
   * a trend exists for. Two series, both already recorded: pressure from the
   * `context-pressure` rows, cache hit rate from the per-request usage rows. Empty
   * buckets are `null`, never zero — a quiet hour is not an hour at 0% pressure.
   */
  const trend = (): Record<string, unknown> => {
    const since = since24h()
    const buckets = 96
    const step = DAY_MS / buckets
    const pressure = new Array<number | null>(buckets).fill(null)
    const pressureSum = new Array<number>(buckets).fill(0)
    const pressureSeen = new Array<number>(buckets).fill(0)
    const hitSum = new Array<number>(buckets).fill(0)
    const hitSeen = new Array<number>(buckets).fill(0)
    const hit = new Array<number | null>(buckets).fill(null)
    const indexOf = (at: number): number => Math.min(buckets - 1, Math.max(0, Math.floor((at - since) / step)))

    for (const entry of safe(() => deps.stores.listJournal({ limit: 2_000 }), [])) {
      if (entry.at < since) break
      if (entry.kind !== 'context-pressure' || entry.data === undefined) continue
      const tokens = entry.data.projectedTokens
      const window = entry.data.contextWindow
      if (typeof tokens !== 'number' || typeof window !== 'number' || window <= 0) continue
      const index = indexOf(entry.at)
      pressureSum[index] = (pressureSum[index] ?? 0) + tokens / window * 100
      pressureSeen[index] = (pressureSeen[index] ?? 0) + 1
    }
    for (const row of safe(() => deps.stores.listUsageSince(since), [])) {
      const read = row.cacheReadTokens ?? 0
      const input = row.inputTokens ?? 0
      if (read <= 0 && input <= 0) continue
      const index = indexOf(row.recordedAt)
      const total = read + input
      if (total <= 0) continue
      hitSum[index] = (hitSum[index] ?? 0) + read / total
      hitSeen[index] = (hitSeen[index] ?? 0) + 1
    }
    for (let index = 0; index < buckets; index += 1) {
      const seenPressure = pressureSeen[index] ?? 0
      if (seenPressure > 0) pressure[index] = (pressureSum[index] ?? 0) / seenPressure
      const seenHit = hitSeen[index] ?? 0
      if (seenHit > 0) hit[index] = (hitSum[index] ?? 0) / seenHit * 100
    }
    return { generatedAt: now(), since, bucketMs: step, buckets, pressure, cacheHit: hit }
  }

  const session = (sessionId: string): Record<string, unknown> | undefined => {
    const row = safe(() => deps.stores.listSessions(500), []).find(entry => entry.sessionId === sessionId)
    if (row === undefined) return undefined
    const compartments = safe(() => deps.stores.listCompartments(sessionId), [])
    const tags = safe(() => deps.stores.listTags(sessionId), [])
    const pendingDrops = safe(() => deps.stores.listPendingDrops(sessionId), [])
    const notes = safe(() => deps.stores.listNotes({ sessionId, limit: 100 }), [])
    return {
      generatedAt: now(),
      session: row,
      // Tier headers only: the bodies are the digests themselves, which is
      // exactly the content this route must not serve. `tier+p1` is the
      // one-line header the historian writes, so it is safe and it is the part
      // that tells an operator what the compartment is about.
      compartments: compartments.map(entry => ({
        compartmentId: entry.compartmentId,
        createdAt: entry.createdAt,
        coveredStartSeq: entry.coveredStartSeq,
        coveredEndSeq: entry.coveredEndSeq,
        coveredNodes: entry.coveredSeqs.length,
        coveredTokens: entry.coveredTokens,
        importance: entry.importance,
        header: entry.tiers.p1,
        facts: entry.facts.length,
        events: entry.events.length,
        baselineEpoch: entry.baselineEpoch,
        landed: entry.landedEventSeq !== undefined,
        ...entry.landedReason === undefined ? {} : { landedReason: entry.landedReason },
      })),
      tags: tags.map(entry => ({
        tagNumber: entry.tagNumber,
        targetKind: entry.target.kind,
        createdAt: entry.createdAt,
      })),
      pendingDrops,
      notes: notes.map(note => ({
        id: note.id,
        status: note.status,
        // Notes ARE content (`ctx_note` writes prose). The list route serves the
        // first line only, truncated: enough to identify the note, not enough to
        // be a content leak.
        preview: firstLine(note.content),
        createdAt: note.createdAt,
        updatedAt: note.updatedAt,
      })),
    }
  }

  const journalTail = (limit: number, sessionId?: string): Record<string, unknown> => {
    const rows = safe(() => deps.stores.listJournal({
      limit,
      ...sessionId === undefined ? {} : { sessionId },
    }), [])
    return {
      generatedAt: now(),
      entries: rows.map(entry => ({
        at: entry.at,
        level: entry.level as JournalLevel,
        kind: entry.kind,
        summary: entry.summary,
        ...entry.sessionId === undefined ? {} : { sessionId: entry.sessionId },
        ...entry.data === undefined ? {} : { data: entry.data },
      })),
    }
  }

  const projects = (): Record<string, unknown> => {
    const writer = deps.memoryWriter
    if (writer === undefined) {
      return { generatedAt: now(), available: false, projects: [] }
    }
    const rows = safe(() => writer.listProjects(500), [])
    return {
      generatedAt: now(),
      available: true,
      dbPath: safe(() => writer.dbPath, ''),
      projects: rows,
    }
  }


  const sendJson = (res: DashboardResponse, status: number, payload: unknown): void => {
    const body = JSON.stringify(payload)
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(Buffer.byteLength(body)),
    })
    res.end(body)
  }

  const sendHtml = (res: DashboardResponse, body: string): void => {
    res.writeHead(200, {
      'content-type': 'text/html; charset=utf-8',
      'cache-control': 'no-store',
      'content-length': String(Buffer.byteLength(body)),
      // The page is self-contained (inline style + script, no fetch to a third
      // origin), so the strictest policy that still allows inline works.
      'content-security-policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'; connect-src 'self'",
      'x-content-type-options': 'nosniff',
    })
    res.end(body)
  }

  /**
   * Provider groups and their models, read from the host registry.
   *
   * `modelsOf` is awaited per provider: the registry resolves models lazily (a
   * provider may enumerate over the network), so a sync read returns the last
   * cached answer or nothing at all.
   */
  const catalogGroups = async (): Promise<{ groups: Array<{ id: string; models: Array<{ id: string; name: string }> }>; unavailable?: string }> => {
    const catalog = deps.llmCatalog
    if (catalog === undefined) return { groups: [], unavailable: 'no-llm-registry' }
    const groups: Array<{ id: string; models: Array<{ id: string; name: string }> }> = []
    for (const id of catalog.groupIds()) {
      let models: Array<{ id: string; name: string }> = []
      try {
        models = [...await catalog.modelsOf(id)]
      } catch {
        // One failing provider must not empty the whole directory: the picker
        // can still offer the others, and an empty group reads as "no models".
        continue
      }
      if (models.length > 0) groups.push({ id, models })
    }
    return { groups }
  }

  return {
    sessions,
    overview,
    session,
    cache: cachePage,
    directives,
    trend,
    journalTail,
    projects,
    /**
     * Provider groups and their models, read from the host registry.
     *
     * `modelsOf` is awaited per provider: the registry resolves models lazily
     * (a provider may enumerate over the network), so a sync read would return
     * the last cached answer or nothing at all.
     */
    models: catalogGroups,
    html: () => PAGE,
    close: () => undefined,
    handle: (req, res) => {
      const requestUrl = new URL(req.url ?? '/', 'http://dashboard.invalid')
      const base = '/mc-dashboard'
      const path = requestUrl.pathname.startsWith(base)
        ? requestUrl.pathname.slice(base.length) || '/'
        : requestUrl.pathname
      // Every route is a read. The method check comes first so a POST anywhere is
      // a 405 rather than falling through to a reader.
      if (req.method !== 'GET' && req.method !== 'HEAD') {
        sendJson(res, 405, { error: 'read-only surface', allow: ['GET', 'HEAD'] })
        return
      }
      const sessionId = sessionOf(requestUrl.searchParams.get('session'))
      if (path === '/' || path === '' || path === '/index.html') {
        // `?embed=1` is the shell's iframe: the page keeps its own header, but
        // drops the outer padding it does not need inside a panel.
        sendHtml(res, requestUrl.searchParams.get('embed') === '1' ? EMBED_PAGE : PAGE)
        return
      }
      if (path === '/api/overview') {
        sendJson(res, 200, overview())
        return
      }
      if (path === '/api/sessions') {
        sendJson(res, 200, sessions())
        return
      }
      if (path === '/api/projects') {
        sendJson(res, 200, projects())
        return
      }
      if (path === '/api/cache') {
        sendJson(res, 200, cachePage())
        return
      }
      if (path === '/api/directives') {
        sendJson(res, 200, directives())
        return
      }
      if (path === '/api/trend') {
        sendJson(res, 200, trend())
        return
      }
      if (path === '/api/journal') {
        sendJson(res, 200, journalTail(
          limitOf(requestUrl.searchParams.get('limit'), 200, 2_000),
          sessionId,
        ))
        return
      }
      if (path === '/api/models') {
        // The one route with an async body: the registry resolves models lazily.
        Promise.resolve(catalogGroups()).then(
          (value) => sendJson(res, 200, value),
          (error) => sendJson(res, 500, { groups: [], error: error instanceof Error ? error.message : String(error) }),
        )
        return
      }
      if (path === '/api/session') {
        if (sessionId === undefined) {
          sendJson(res, 400, { error: 'session parameter required' })
          return
        }
        const payload = session(sessionId)
        if (payload === undefined) {
          sendJson(res, 404, { error: 'unknown session', sessionId })
          return
        }
        sendJson(res, 200, payload)
        return
      }
      sendJson(res, 404, {
        error: 'unknown dashboard route',
        routes: ['/', '/api/overview', '/api/sessions', '/api/projects', '/api/cache', '/api/directives', '/api/trend', '/api/journal', '/api/session?session=<id>'],
      })
    },
  }
}

/** The first non-empty line of a note, clipped: an identifier, not a library. */
function firstLine(content: string): string {
  const line = content.split('\n').map(part => part.trim()).find(part => part !== '') ?? ''
  return line.length <= 120 ? line : `${line.slice(0, 119)}…`
}

/**
 * The page.
 *
 * One string, no build, no framework: it renders the four tabs an operator
 * actually opens (overview, sessions, one session, projects) and polls the JSON
 * routes. Everything is escaped before it reaches `innerHTML` — the numbers and
 * identities here are store-controlled, but a Session id or a project path is
 * host input and must not become markup.
 */
const PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Magic Context · Dashboard</title>
<style>
  :root {
    color-scheme: dark light;
    --bg: #14161a; --panel: #1c1f26; --line: #2b3038;
    --fg: #e6e8ec; --dim: #98a0ae; --accent: #6ea8fe;
    --ok: #4ec9a5; --warn: #e0b341; --bad: #e06c75;
  }
  @media (prefers-color-scheme: light) {
    :root {
      --bg: #f6f7f9; --panel: #fff; --line: #e2e5ea;
      --fg: #1d2026; --dim: #5c6472; --accent: #2f6fe4;
    }
  }
  * { box-sizing: border-box; }
  body {
    margin: 0; background: var(--bg); color: var(--fg);
    font: 13px/1.55 ui-sans-serif, system-ui, "Segoe UI", "Microsoft YaHei", sans-serif;
  }
  header {
    position: sticky; top: 0; z-index: 2; background: var(--bg);
    border-bottom: 1px solid var(--line); padding: 12px 20px;
    display: flex; gap: 16px; align-items: baseline; flex-wrap: wrap;
  }
  h1 { font-size: 15px; margin: 0; font-weight: 600; letter-spacing: .2px; }
  nav { display: flex; gap: 4px; margin-left: auto; }
  nav button {
    background: none; border: 1px solid transparent; color: var(--dim);
    padding: 4px 10px; border-radius: 6px; cursor: pointer; font: inherit;
  }
  nav button[aria-current="page"] { color: var(--fg); border-color: var(--line); background: var(--panel); }
  nav button:hover { color: var(--fg); }
  main { padding: 18px 20px 60px; max-width: 1180px; }
  section { display: none; overflow-x: auto; }
  section.active { display: block; }
  .grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(170px, 1fr)); gap: 10px; margin-bottom: 18px; }
  .card { background: var(--panel); border: 1px solid var(--line); border-radius: 8px; padding: 11px 13px; }
  .card .k { color: var(--dim); font-size: 11px; text-transform: uppercase; letter-spacing: .4px; }
  .card .v { font-size: 20px; font-variant-numeric: tabular-nums; margin-top: 2px; }
  h2 { font-size: 12px; text-transform: uppercase; letter-spacing: .5px; color: var(--dim);
       margin: 22px 0 8px; font-weight: 600; }
  table { width: 100%; border-collapse: collapse; background: var(--panel);
          border: 1px solid var(--line); border-radius: 8px; overflow: hidden; }
  th, td { text-align: left; padding: 7px 10px; border-bottom: 1px solid var(--line); white-space: nowrap; }
  th { font-size: 11px; text-transform: uppercase; letter-spacing: .4px; color: var(--dim); font-weight: 600; }
  tr:last-child td { border-bottom: none; }
  td.num { font-variant-numeric: tabular-nums; text-align: right; }
  tbody tr.row { cursor: pointer; }
  tbody tr.group td { padding-top: 14px; border-bottom: none; }
tbody tr.group strong { font-weight: 600; }
  tbody tr.row:hover { background: #ffffff08; }
  .mono { font-family: ui-monospace, "Cascadia Mono", Consolas, monospace; font-size: 12px; }
  .dim { color: var(--dim); }
  .pill { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11px; border: 1px solid var(--line); }
  .pill.live { color: var(--ok); border-color: #4ec9a555; }
  .pill.err { color: var(--bad); border-color: #e06c7555; }
  .bar { height: 6px; background: var(--line); border-radius: 3px; overflow: hidden; min-width: 60px; }
  .bar > i { display: block; height: 100%; background: var(--accent); }
  .bar.warn > i { background: var(--warn); }
  .bar.bad > i { background: var(--bad); }
  .log { background: var(--panel); border: 1px solid var(--line); border-radius: 8px;
         max-height: 62vh; overflow: auto; }
  .log div { padding: 4px 10px; border-bottom: 1px solid var(--line); display: flex; gap: 9px; }
  .log div:last-child { border-bottom: none; }
  .log .t { color: var(--dim); flex: 0 0 auto; font-variant-numeric: tabular-nums; }
  .log .k { flex: 0 0 148px; color: var(--accent); }
  .log .s { flex: 1 1 auto; overflow-wrap: anywhere; }
  .log .err .s { color: var(--bad); }
  .empty { color: var(--dim); padding: 16px; text-align: center; }
  .toolbar { display: flex; gap: 8px; align-items: center; margin-bottom: 10px; flex-wrap: wrap; }
  .toolbar input[type=search] {
    background: var(--panel); border: 1px solid var(--line); color: var(--fg);
    border-radius: 6px; padding: 5px 9px; font: inherit; min-width: 220px;
  }
  a { color: var(--accent); }
  .trend { background: var(--panel); border: 1px solid var(--line); border-radius: 8px;
    padding: 10px 12px; margin-bottom: 14px; }
  .trend svg { display: block; width: 100%; height: auto; overflow: visible; }
  .trend .legend { display: flex; gap: 14px; font-size: 11px; color: var(--dim); margin-top: 6px; }
  .trend .swatch { display: inline-block; width: 9px; height: 2px; vertical-align: middle; margin-right: 4px; }
  footer { color: var(--dim); font-size: 11px; padding: 0 20px 24px; max-width: 1180px; }
</style>
</head>
<body>
<header>
  <h1>Magic Context</h1>
  <span class="dim" id="stamp"></span>
  <nav>
    <button data-tab="overview" aria-current="page">概览</button>
    <button data-tab="sessions">会话</button>
    <button data-tab="projects">项目记忆</button>
    <button data-tab="cache">缓存</button>
    <button data-tab="directives">用户指令</button>
    <button data-tab="journal">日志</button>
  </nav>
</header>
<main>
  <section id="overview" class="active">
    <h2>现在</h2>
    <div class="grid" id="ov-now"></div>
    <h2>存量</h2>
    <div class="grid" id="ov-cards"></div>
    <h2>24 小时活动</h2>
    <div class="grid" id="ov-rollup"></div>
    <h2>适配器</h2>
    <table><tbody id="ov-adapter"></tbody></table>
  </section>

  <section id="sessions">
    <div class="toolbar">
      <input type="search" id="sess-filter" placeholder="按 session id 过滤…">
      <span class="dim" id="sess-count"></span>
    </div>
    <table>
      <thead><tr>
        <th>会话</th><th>状态</th><th class="num">压力</th><th class="num">快照</th>
        <th class="num">日志</th><th class="num">用量</th><th class="num">待落地</th><th class="num">笔记</th><th>最后活动</th>
      </tr></thead>
      <tbody id="sess-body"></tbody>
    </table>
  </section>

  <section id="projects">
    <div class="grid" id="proj-cards"></div>
    <table>
      <thead><tr>
        <th>项目标识</th><th class="num">总计</th><th class="num">生效</th><th class="num">已归档</th>
        <th class="num">已验证</th><th class="num">待验证</th><th class="num">类别</th><th>最后更新</th>
      </tr></thead>
      <tbody id="proj-body"></tbody>
    </table>
  </section>

  <section id="cache">
    <div class="grid" id="cache-cards"></div>
    <h2>24 小时走势</h2>
    <div id="trend-chart" class="trend"></div>
    <h2>未命中出现在什么时候</h2>
    <p class="dim" style="margin:0 0 8px">
      同一个命中率背后是两种完全相反的问题：<strong>间隔太久</strong>是空闲把 provider 的 5 分钟缓存放凉了，能靠 TTL 折叠挽回；
      <strong>前缀被改</strong>是我们自己重写了开头，只能靠不再重写来解决。
    </p>
    <table>
      <thead><tr>
        <th>距上一次请求</th><th class="num">未命中 tokens</th><th class="num">占全部未命中</th><th class="num">区间 tokens 合计</th>
      </tr></thead>
      <tbody id="cache-buckets"></tbody>
    </table>
    <h2>最近硬重建</h2>
    <table>
      <thead><tr>
        <th>时间</th><th>原因</th><th class="num">epoch</th><th class="num">surface tokens</th>
      </tr></thead>
      <tbody id="cache-rebuilds"></tbody>
    </table>
    <h2>最近的决策</h2>
    <table>
      <thead><tr><th>时间</th><th>决策</th><th>band</th><th>会话</th></tr></thead>
      <tbody id="cache-passes"></tbody>
    </table>
  </section>


  <section id="directives">
    <div class="grid" id="dir-cards"></div>
    <p class="dim" style="margin:0 0 8px">
      这里只显示<strong>元数据</strong>：候选条目的正文是用户自己写的判断，不经过这个只认证 loopback 的只读面。
      要看正文用 <span class="mono">ctx_memory</span> 的 review 通道。
    </p>
    <h2>候选来源</h2>
    <table>
      <thead><tr><th>会话</th><th class="num">条数</th></tr></thead>
      <tbody id="dir-sessions"></tbody>
    </table>
  </section>

  <section id="journal">
    <div class="toolbar">
      <input type="search" id="log-filter" placeholder="按 kind / summary 过滤…">
      <span class="dim" id="log-count"></span>
    </div>
    <div class="log" id="log-body"></div>
  </section>
</main>
<footer>只读面板 · 数据来自本机 magic-context 双库 · 不含任何消息或记忆正文</footer>
<script>
(function () {
  'use strict'
  // ── helpers ──────────────────────────────────────────────────────────────
  var esc = function (value) {
    return String(value == null ? '' : value).replace(/[&<>"']/g, function (ch) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[ch]
    })
  }
  var num = function (value) {
    if (value == null) return '—'
    if (typeof value !== 'number') return esc(value)
    return value.toLocaleString('en-US')
  }
  // Compact token counts: 12.4k / 1.2M. The rollup cards have a fixed width and
  // raw six-digit numbers wrap.
  var kfmt = function (value) {
    if (typeof value !== 'number' || !isFinite(value)) return '—'
    if (value >= 1e6) return (value / 1e6).toFixed(1).replace(/\\.0$/, '') + 'M'
    if (value >= 1e3) return (value / 1e3).toFixed(1).replace(/\\.0$/, '') + 'k'
    return String(Math.round(value))
  }
  var ago = function (at) {
    if (typeof at !== 'number') return '—'
    var d = Date.now() - at
    if (d < 0) d = 0
    var s = Math.round(d / 1000)
    if (s < 60) return s + 's'
    if (s < 3600) return Math.round(s / 60) + 'm'
    if (s < 86400) return Math.round(s / 3600) + 'h'
    return Math.round(s / 86400) + 'd'
  }
  var clock = function (at) {
    if (typeof at !== 'number') return '—'
    var d = new Date(at)
    return d.toLocaleString('zh-CN', { hour12: false })
  }
  var bar = function (pct) {
    if (typeof pct !== 'number' || !isFinite(pct)) return '<span class="dim">—</span>'
    var v = Math.max(0, Math.min(100, pct))
    var cls = v >= 85 ? 'bar bad' : v >= 65 ? 'bar warn' : 'bar'
    return '<div style="display:flex;gap:7px;align-items:center;justify-content:flex-end">'
      + '<div class="' + cls + '" style="width:64px"><i style="width:' + v.toFixed(1) + '%"></i></div>'
      + '<span class="mono" style="min-width:44px">' + v.toFixed(1) + '%</span></div>'
  }
  var card = function (label, value, extra) {
    return '<div class="card"><div class="k">' + esc(label) + '</div>'
      + '<div class="v">' + value + '</div>'
      + (extra ? '<div class="dim" style="font-size:11px">' + extra + '</div>' : '')
      + '</div>'
  }
  var getJson = function (url) {
    return fetch(url, { headers: { accept: 'application/json' } }).then(function (r) {
      if (!r.ok) throw new Error(url + ' → ' + r.status)
      return r.json()
    })
  }
  var write = function (id, html) {
    var node = document.getElementById(id)
    if (node) node.innerHTML = html
  }

  // ── state ────────────────────────────────────────────────────────────────
  var state = { tab: 'overview', sessions: [], journal: [], loaded: {} }

  // ── overview ─────────────────────────────────────────────────────────────
  function renderOverview(data) {
    var t = data.totals || {}
    // The cache card leads: it is the one figure the other numbers explain.
    var cache = data.cache24h || {}
    var cacheValue = cache.reported !== true || typeof cache.hitRate !== 'number'
      ? '—'
      : Math.round(cache.hitRate * 100) + '%'
    var cacheHint = cache.reported !== true
      // Never print 0% for "the provider reported nothing": that reads as a
      // total miss and sends the reader hunting a problem that may not exist.
      ? 'provider 未上报缓存用量'
      : num(cache.missTokens) + ' miss · ' + num(cache.requests) + ' 次请求'
    // The first strip answers "is it tight right now", which is why anyone opens
    // this page; the stock cards below answer "how much is there".
    var now = data.pressureNow || {}
    var servedNow = data.servedLast || {}
    var servedView = servedNow.served || {}
    var pct = typeof now.percent === 'number' ? now.percent : undefined
    var pctText = pct === undefined ? '—' : pct.toFixed(2) + '%'
    var pctTone = pct === undefined ? '' : pct >= 85 ? ' color:#e5484d' : pct >= 60 ? ' color:#d08700' : ' color:#22a06b'
    write('ov-now',
      '<div class="card"><div class="k">压力</div><div class="v" style="font-size:20px' + pctTone + '">' + pctText + '</div>'
        + '<div class="dim" style="font-size:11px">'
        + (typeof now.tokens === 'number' ? num(now.tokens) + ' / ' + kfmt(now.window) + ' tok · ' + ago(now.at) + ' 前' : 'provider 未上报窗口')
        + '</div></div>' +
      card('缓存命中', cacheValue, cacheHint) +
      // "未知" read like a failure. known:false is the adapter saying the last
      // request had no comparable baseline (first request after a restart, or a
      // surface whose predecessor is gone) — a state, not an error.
      card('前缀', servedView.known === false ? '未比较'
        : servedView.known === true ? (servedView.prefixIntact ? '完整' : '被改写')
          : '—',
        servedView.known === false ? '上次请求没有可比的基线'
          : servedView.known === true && servedView.at ? ago(servedView.at) + ' 前检查' : '') +
      card('待落地回收', num(t.pendingDrops)))

    // The cache figure and the pending-drop count moved up to the "now" strip,
    // where they answer a question; repeating them here would just be two cards
    // saying the same thing one line apart.
    write('ov-cards',
      card('压缩快照', num(t.compartments), '已落地 ' + num(t.landedCompartments)) +
      card('笔记', num(t.notes)) +
      card('项目', num(t.projects)) +
      card('记忆', num(t.memories), '生效 ' + num(t.activeMemories) + ' · 待验证 ' + num(t.unverifiedMemories)))

    var roll = data.rollup24h || {}
    var order = ['pass', 'compartment-published', 'drop-landed', 'emergency-reclaim',
                 'memory-promote', 'memory-recall', 'context-pressure', 'errors']
    var labels = {
      'pass': '管理轮', 'compartment-published': '快照发布', 'drop-landed': '回收落地',
      'emergency-reclaim': '应急回收', 'memory-promote': '记忆写入', 'memory-recall': '记忆召回',
      'context-pressure': '压力读数', 'errors': '错误'
    }
    write('ov-rollup', order.map(function (key) {
      // The reclaim lane reports its yield, not its row count: a single row can
      // batch every stamp of a pass, so "1" both hides and misstates the work.
      if (key === 'drop-landed') {
        var rec = data.reclaim24h || {}
        return card(labels[key], num(rec.tags || 0),
          (rec.estTokens ? '≈' + kfmt(rec.estTokens) + ' tokens · ' : '') + num(rec.rows || 0) + ' 次落地')
      }
      return card(labels[key] || key, num(roll[key] || 0))
    }).join(''))

    var a = data.adapter || {}
    var s = data.store || {}
    var rows = [
      ['Schema 版本', num(a.schemaVersion)],
      ['进程运行', typeof a.uptimeMs === 'number' ? ago(Date.now() - a.uptimeMs) : '—'],
      ['压缩引擎', esc(a.engine || '—')],
      ['记忆桥', esc(a.memory || '—')],
      ['记忆写入', esc(a.memoryWrite || '—')],
      ['工具模式', esc(a.toolsMode || '—')],
      ['适配器库', '<span class="mono">' + esc(s.dbPath || '—') + '</span>'],
      ['语料库', '<span class="mono">' + esc(s.corpusPath || '（不可用）') + '</span>'],
      ['日志行数', num(s.journalRows)],
      ['日志时间跨度', clock(s.journalOldest) + ' → ' + clock(s.journalNewest)],
      ['语料状态', s.corpus ? (s.corpus.ok ? '<span class="pill live">ok</span>' : '<span class="pill err">' + esc(s.corpus.detail || 'unavailable') + '</span>') : '—']
    ]
    write('ov-adapter', rows.map(function (row) {
      return '<tr><td class="dim" style="width:170px">' + row[0] + '</td><td class="mono">' + row[1] + '</td></tr>'
    }).join(''))
    write('stamp', '更新于 ' + new Date(data.generatedAt).toLocaleTimeString('zh-CN', { hour12: false }))
  }

  // ── sessions ─────────────────────────────────────────────────────────────
  function renderSessions() {
    var filter = (document.getElementById('sess-filter').value || '').trim().toLowerCase()
    var rows = state.sessions.filter(function (row) {
      return filter === '' || row.sessionId.toLowerCase().indexOf(filter) !== -1
    })
    write('sess-count', rows.length + ' / ' + state.sessions.length + ' 个会话')
    if (rows.length === 0) {
      write('sess-body', '<tr><td colspan="9" class="empty">没有会话</td></tr>')
      return
    }
    // Grouped by workspace, because a flat list of 200 sessions from 15 workspaces
    // answers no question: the row an operator wants is the one in the workspace
    // they are working in, and nothing in the session id says which that is. The
    // host's directory layout is the only source (see scanSessionWorkspaces in core/session-sweep.ts).
    var groups = {}
    var order = []
    rows.forEach(function (row) {
      var key = row.workspace || '(未知工作区)'
      if (groups[key] === undefined) {
        groups[key] = { label: key, rows: [], live: 0, last: 0 }
        order.push(key)
      }
      var group = groups[key]
      group.rows.push(row)
      if (row.live) group.live += 1
      if (typeof row.lastAt === 'number' && row.lastAt > group.last) group.last = row.lastAt
    })
    // Newest workspace first; within a group the server's own recency order holds.
    order.sort(function (a, b) { return groups[b].last - groups[a].last })
    write('sess-body', order.map(function (key) {
      var group = groups[key]
      var head = '<tr class="group"><td colspan="9">'
        + '<strong>' + esc(group.label) + '</strong>'
        + '<span class="dim"> · ' + group.rows.length + ' 个会话'
        + (group.live > 0 ? ' · ' + group.live + ' 在线' : '')
        + (group.last > 0 ? ' · 最后活动 ' + ago(group.last) + ' 前' : '')
        + '</span></td></tr>'
      var body = group.rows.map(function (row) {
        return '<tr class="row" data-session="' + esc(row.sessionId) + '">'
          + '<td class="mono">' + esc(row.sessionId) + '</td>'
          + '<td>' + (row.live ? '<span class="pill live">在线</span>' : '<span class="dim">历史</span>') + '</td>'
          + '<td class="num">' + bar(row.latestPressure) + '</td>'
          + '<td class="num">' + num(row.landedCompartments) + ' / ' + num(row.compartments) + '</td>'
          + '<td class="num">' + num(row.journalRows) + '</td>'
          + '<td class="num">' + num(row.usageRows) + '</td>'
          + '<td class="num">' + num(row.pendingDrops) + '</td>'
          + '<td class="num">' + num(row.notes) + '</td>'
          + '<td><span title="' + esc(clock(row.lastAt)) + '">' + ago(row.lastAt) + ' 前</span></td>'
          + '</tr>'
      }).join('')
      return head + body
    }).join(''))
  }

  // ── projects ─────────────────────────────────────────────────────────────
  function renderProjects(data) {
    if (!data.available) {
      write('proj-cards', '<div class="card"><div class="k">语料库</div><div class="v" style="font-size:14px">不可用</div>'
        + '<div class="dim" style="font-size:11px">memories.db 未挂载，记忆面板无数据</div></div>')
      write('proj-body', '<tr><td colspan="8" class="empty">语料库不可用</td></tr>')
      return
    }
    var rows = data.projects || []
    var total = rows.reduce(function (s, r) { return s + r.memories }, 0)
    var active = rows.reduce(function (s, r) { return s + r.active }, 0)
    var pending = rows.reduce(function (s, r) { return s + r.unverified }, 0)
    write('proj-cards',
      card('项目', num(rows.length)) + card('记忆总计', num(total)) +
      card('生效', num(active)) + card('待验证', num(pending)))
    if (rows.length === 0) {
      write('proj-body', '<tr><td colspan="8" class="empty">语料库为空</td></tr>')
      return
    }
    write('proj-body', rows.map(function (row) {
      return '<tr>'
        + '<td class="mono">' + esc(row.identity) + '</td>'
        + '<td class="num">' + num(row.memories) + '</td>'
        + '<td class="num">' + num(row.active) + '</td>'
        + '<td class="num">' + num(row.archived) + '</td>'
        + '<td class="num">' + num(row.verified) + '</td>'
        + '<td class="num">' + num(row.unverified) + '</td>'
        + '<td class="num">' + num(row.categories) + '</td>'
        + '<td><span title="' + esc(clock(row.lastUpdatedAt)) + '">' + ago(row.lastUpdatedAt) + ' 前</span></td>'
        + '</tr>'
    }).join(''))
  }

  // ── cache ─────────────────────────────────────────────────────────────────
  /**
   * The cache page.
   *
   * A hit rate alone cannot be acted on: the same 60% means "the machine idled"
   * (a TTL problem, and the idle fold already recovers it) or "we keep rewriting
   * the prefix" (a policy problem, and nothing recovers it). So the buckets lead,
   * the rebuilds explain them, and the pass decisions show what the adapter did
   * about it — in that order, because that is the order an operator asks.
   */
  function renderCache(data) {
    var w = data.window24h || {}
    var reported = w.reported === true
    var served = data.served || {}
    // The card and the table must agree. data.hardRebuild comes from a 200-row
    // scan, rebuilds from 600, so in a busy session the card said "—" above a
    // table with rows in it. The table is the wider read; it wins.
    var rebuilds = data.hardRebuilds || []
    var passes = data.recentPasses || []
    var last = rebuilds.length > 0 ? rebuilds[0] : (data.hardRebuild || {})

    var hit = reported && typeof w.hitRate === 'number' ? Math.round(w.hitRate * 100) + '%' : '—'
    var servedText = served.known !== true ? '未比较'
      : served.prefixIntact === true ? '完整'
        : served.previousWasFirst === true ? '首次请求'
          : '被改写'
    write('cache-cards',
      card('24h 命中率', hit, reported ? num(w.requests) + ' 次请求' : 'provider 未上报缓存用量') +
      card('未命中 tokens', reported ? num(w.missTokens) : '—',
        reported ? '整段 ' + num(w.totalMissRequests || 0) + ' 次 · 部分 ' + num(w.partialMissRequests || 0) + ' 次' : '') +
      card('前缀', servedText, served.known === true && served.at ? ago(served.at) + ' 前检查' : '上次请求没有可比的基线') +
      card('最近硬重建', last.at ? ago(last.at) + ' 前' : '—',
        (last.reasons || (last.reason ? [last.reason] : [])).join(' + ') || ''))

    var buckets = w.buckets || {}
    var order = ['lt1m', '1to5m', '5to15m', 'gt15m']
    var labels = {
      lt1m: '不到 1 分钟（缓存还在）',
      '1to5m': '1–5 分钟（仍在 5 分钟窗口内）',
      '5to15m': '5–15 分钟（大概率过了 TTL）',
      gt15m: '15 分钟以上（几乎必然过 TTL）',
    }
    var missTotal = order.reduce(function (sum, key) {
      return sum + ((buckets[key] && buckets[key].miss) || 0)
    }, 0)
    write('cache-buckets', order.map(function (key) {
      var bucket = buckets[key] || {}
      var share = missTotal > 0 ? Math.round((bucket.miss || 0) / missTotal * 100) + '%' : '—'
      return '<tr>'
        + '<td>' + esc(labels[key] || key) + '</td>'
        + '<td class="num">' + num(bucket.miss || 0) + '</td>'
        + '<td class="num">' + share + '</td>'
        + '<td class="num">' + num(bucket.total || 0) + '</td>'
        + '</tr>'
    }).join(''))

    write('cache-rebuilds', rebuilds.length === 0
      ? '<tr><td colspan="4" class="empty">最近没有硬重建</td></tr>'
      : rebuilds.map(function (row) {
        return '<tr>'
          + '<td><span title="' + esc(clock(row.at)) + '">' + ago(row.at) + ' 前</span></td>'
          + '<td>' + esc((row.reasons || []).join(' + ') || '—') + '</td>'
          + '<td class="num">' + num(row.epoch) + '</td>'
          + '<td class="num">' + num(row.surfaceTokens) + '</td>'
          + '</tr>'
      }).join(''))

    write('cache-passes', passes.length === 0
      ? '<tr><td colspan="4" class="empty">最近没有管理轮</td></tr>'
      : passes.map(function (row) {
        return '<tr>'
          + '<td><span title="' + esc(clock(row.at)) + '">' + ago(row.at) + ' 前</span></td>'
          + '<td>' + esc(row.decision || '—') + '</td>'
          + '<td>' + esc(row.band || '—') + '</td>'
          + '<td class="mono">' + esc((row.sessionId || '').slice(0, 18)) + '</td>'
          + '</tr>'
      }).join(''))
  }

  // ── directives ─────────────────────────────────────────────────────────────
  /**
   * The user-directive backlog: how big, how old, and where it came from.
   *
   * The review lane walks this pool a batch at a time, so the operator question is
   * never "what does candidate 412 say" but "is this pool growing faster than the
   * lane drains it". Counts answer that; the prose does not.
   */
  function renderDirectives(data) {
    if (!data.available) {
      write('dir-cards', '<div class="card"><div class="k">候选池</div><div class="v" style="font-size:14px">不可用</div>'
        + '<div class="dim" style="font-size:11px">未挂载 profile writer，没有评审通道</div></div>')
      write('dir-sessions', '<tr><td colspan="2" class="empty">不可用</td></tr>')
      return
    }
    var total = data.total || 0
    var oldest = typeof data.oldest === 'number' ? data.oldest : undefined
    var newest = typeof data.newest === 'number' ? data.newest : undefined
    var sessions = data.sessions || []
    write('dir-cards',
      card('候选总数', num(total), data.listed !== undefined && data.listed !== total
        ? '本次读取 ' + num(data.listed) + ' 条'
        : '') +
      card('最老一条', oldest === undefined ? '—' : ago(oldest) + ' 前', oldest ? clock(oldest) : '') +
      card('最新一条', newest === undefined ? '—' : ago(newest) + ' 前', newest ? clock(newest) : '') +
      card('来源会话', num(sessions.length)))
    write('dir-sessions', sessions.length === 0
      ? '<tr><td colspan="2" class="empty">候选池为空</td></tr>'
      : sessions.map(function (row) {
        return '<tr><td class="mono">' + esc(row.sessionId) + '</td>'
          + '<td class="num">' + num(row.count) + '</td></tr>'
      }).join(''))
  }

  // ── trend ──────────────────────────────────────────────────────────────────
  /**
   * One SVG polyline per series, 0–100 on the y axis, 24h on the x axis.
   *
   * Gaps (a null) break the line rather than drop to zero: an hour with no request
   * is not an hour at 0% cache hit, and joining across it would invent a cliff that
   * never happened. No axes, no library, one SVG element — the shape is the message.
   */
  function sparkline(series, colour) {
    var width = 720
    var height = 90
    var stepX = width / (series.length - 1)
    var segments = []
    var current = []
    for (var i = 0; i < series.length; i += 1) {
      var value = series[i]
      if (value === null || value === undefined) {
        if (current.length > 1) segments.push(current)
        current = []
        continue
      }
      var clamped = Math.max(0, Math.min(100, value))
      current.push((i * stepX).toFixed(1) + ',' + (height - clamped / 100 * height).toFixed(1))
    }
    if (current.length > 1) segments.push(current)
    return segments.map(function (points) {
      return '<polyline fill="none" stroke="' + colour + '" stroke-width="1.6" '
        + 'stroke-linejoin="round" stroke-linecap="round" points="' + points.join(' ') + '"/>'
    }).join('')
  }

  function renderTrend(data) {
    var pressure = data.pressure || []
    var hit = data.cacheHit || []
    var states = pressure.filter(function (v) { return v !== null && v !== undefined }).length
    var hits = hit.filter(function (v) { return v !== null && v !== undefined }).length
    var lines = ''
    if (states > 1) lines += sparkline(pressure, '#4a8cff')
    if (hits > 1) lines += sparkline(hit, '#22a06b')
    if (lines === '') {
      write('trend-chart', '<div class="dim" style="font-size:11px">24 小时内没有压力或缓存读数</div>')
      return
    }
    write('trend-chart',
      '<svg viewBox="0 0 720 90" preserveAspectRatio="none" role="img" aria-label="24h 走势">'
        // The 85% force band, drawn as a reference line so a spike reads as
        // "near the band" rather than as an abstract height.
        + '<line x1="0" y1="' + (90 - 0.85 * 90).toFixed(1) + '" x2="720" y2="' + (90 - 0.85 * 90).toFixed(1)
        + '" stroke="#e5484d" stroke-width="0.6" stroke-dasharray="3 3" opacity="0.5"/>'
        + lines
        + '</svg>'
        + '<div class="legend">'
        + '<span><span class="swatch" style="background:#4a8cff"></span>压力 %（有读数的 ' + states + ' 个 15 分钟桶）</span>'
        + '<span><span class="swatch" style="background:#22a06b"></span>缓存命中 %（' + hits + ' 个桶）</span>'
        + '<span><span class="swatch" style="background:#e5484d"></span>85% force 线</span>'
        + '</div>')
  }

  // ── journal ─────────────────────────────────────────────────────────────
  // ── journal ──────────────────────────────────────────────────────────────
  function renderJournal() {
    var filter = (document.getElementById('log-filter').value || '').trim().toLowerCase()
    var rows = state.journal.filter(function (row) {
      if (filter === '') return true
      return (row.kind + ' ' + row.summary).toLowerCase().indexOf(filter) !== -1
    })
    write('log-count', rows.length + ' / ' + state.journal.length + ' 条')
    if (rows.length === 0) {
      write('log-body', '<div class="empty">没有日志</div>')
      return
    }
    write('log-body', rows.map(function (row) {
      return '<div class="' + (row.level === 'error' ? 'err' : '') + '">'
        + '<span class="t">' + esc(clock(row.at)) + '</span>'
        + '<span class="k">' + esc(row.kind) + '</span>'
        + '<span class="s">' + esc(row.summary) + '</span>'
        + '</div>'
    }).join(''))
  }

  // ── loaders ──────────────────────────────────────────────────────────────
  // Absolute, prefixed paths — not a bare relative one. The page is served at
  // /mc-dashboard (no trailing slash), so a relative "api/overview" resolves
  // against the parent and becomes /api/overview: the shell's own route, which
  // answers 401 behind its cookie gate. That is exactly how the panel went blank.
  var API = '/mc-dashboard/api/'
  function loadOverview() { return getJson(API + 'overview').then(renderOverview) }
  function loadSessions() {
    return getJson(API + 'sessions').then(function (data) {
      state.sessions = data.sessions || []
      renderSessions()
    })
  }
  function loadProjects() { return getJson(API + 'projects').then(renderProjects) }
  function loadCache() {
    // One tab, two reads: the cards and tables come from /cache, the series
    // from /trend. Independent so a slow journal scan cannot blank the chart.
    getJson(API + 'trend').then(renderTrend).catch(function () { })
    return getJson(API + 'cache').then(renderCache)
  }
  function loadDirectives() { return getJson(API + 'directives').then(renderDirectives) }
  function loadJournal() {
    return getJson(API + 'journal?limit=400').then(function (data) {
      state.journal = (data.entries || []).slice().reverse()
      renderJournal()
    })
  }

  function refresh() {
    var job = state.tab === 'overview' ? loadOverview()
      : state.tab === 'sessions' ? loadSessions()
      : state.tab === 'projects' ? loadProjects()
      : state.tab === 'cache' ? loadCache()
      : state.tab === 'directives' ? loadDirectives()
      : loadJournal()
    job.catch(function (error) {
      write('stamp', '读取失败：' + esc(error.message))
    })
  }

  // ── wiring ───────────────────────────────────────────────────────────────
  var tabs = Array.prototype.slice.call(document.querySelectorAll('nav button'))
  tabs.forEach(function (button) {
    button.addEventListener('click', function () {
      var tab = button.getAttribute('data-tab')
      state.tab = tab
      tabs.forEach(function (other) {
        if (other === button) other.setAttribute('aria-current', 'page')
        else other.removeAttribute('aria-current')
      })
      Array.prototype.slice.call(document.querySelectorAll('section')).forEach(function (section) {
        section.classList.toggle('active', section.id === tab)
      })
      refresh()
    })
  })

  var sessFilter = document.getElementById('sess-filter')
  if (sessFilter) sessFilter.addEventListener('input', renderSessions)
  var logFilter = document.getElementById('log-filter')
  if (logFilter) logFilter.addEventListener('input', renderJournal)

  document.getElementById('sess-body').addEventListener('click', function (event) {
    var row = event.target.closest('tr[data-session]')
    if (!row) return
    var id = row.getAttribute('data-session')
    // The session detail is a JSON read; opening it in a new tab keeps this page
    // stateless and gives a URL an operator can paste into a bug report.
    window.open(API + 'session?session=' + encodeURIComponent(id), '_blank', 'noopener')
  })

  refresh()
  setInterval(function () { if (state.tab === 'overview' || state.tab === 'sessions') refresh() }, 5000)
})()
</script>
</body>
</html>
`

export { PAGE as DASHBOARD_PAGE }

/**
 * The same document, tuned for the in-shell iframe (`?embed=1`).
 *
 * Derived from {@link PAGE} rather than kept as a second copy: there is exactly
 * one document, and embedding only changes the outer breathing room (the panel
 * already supplies the shell's margins). Keeping two literals in sync by hand is
 * how a page starts disagreeing with itself.
 */
const EMBED_PAGE = PAGE.replace(
  'main { padding: 18px 20px 60px; max-width: 1180px; }',
  'main { padding: 10px 12px 40px; max-width: none; }',
).replace(
  'header {\n    position: sticky; top: 0; z-index: 2; background: var(--bg);\n    border-bottom: 1px solid var(--line); padding: 12px 20px;',
  'header {\n    position: sticky; top: 0; z-index: 2; background: var(--bg);\n    border-bottom: 1px solid var(--line); padding: 8px 12px;',
).replace(
  'footer { color: var(--dim); font-size: 11px; padding: 0 20px 24px; max-width: 1180px; }',
  'footer { color: var(--dim); font-size: 11px; padding: 0 12px 16px; max-width: none; }',
)

export { EMBED_PAGE as DASHBOARD_EMBED_PAGE }
