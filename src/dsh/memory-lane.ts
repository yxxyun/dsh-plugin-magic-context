/**
 * The memory lane: everything between `config.memory` and the shared store —
 * the enabled gate, the read bridge, the writer, the search lane with its
 * shared-vector-space gate, the B4 backfill toggle, and the closures the
 * ctx_memory tool consumes. Moved verbatim out of index.ts; `apply` now calls
 * {@link openMemoryLane} once and threads the returned lane to the preStep,
 * the tools registration and the dispose list.
 *
 * Distribution semantics (0.9.0): the gate defaults ON. `dsh plugin add`
 * mounts the bundle without any `memory` key — "installed" must mean
 * "working". The explicit opt-out is `memory.enabled: false`; the corpus
 * defaults to beside the adapter store in the profile's dataDir.
 */
import { DatabaseSync } from 'node:sqlite'
import type { Context } from '@deepseek-ai/cordis'
import { dirname, join } from 'node:path'
import type { AdapterStores } from '../core/stores.ts'
import type { Journal } from '../core/journal.ts'
import { errText } from '../core/types.ts'
import type { PressurePolicy } from '../core/policy.ts'
import { machineDomainConfigOf } from './machine-domain-config.ts'
import { openMemoryBridge, DEFAULT_SHARE_CATEGORIES, resolveIdentitySpec, type ActivePeerDomain } from '../core/memory-bridge.ts'
import { openMemoryWriter, type MemoryWriter } from '../core/memory-write.ts'
import { ensureOwnCorpusStore } from '../core/corpus-store.ts'
import { GIT_COMMIT_DDL } from '../core/git-commit-store.ts'
import { searchGitCommits, type GitCommitHit } from '../core/git-commit-search.ts'
import { indexCommitsForProject } from '../core/git-commit-indexer.ts'
import { updatePrimerCandidateEmbedding, getPrimerCandidatesForProject, insertPrimerCandidates, getActivePrimers, updatePrimerAnswer, type Primer, PRIMER_DDL } from '../core/primer-store.ts'
import { promotePrimerClusters, searchPrimers as searchPrimersImpl } from '../core/primer-search.ts'
import { syncMachineDomain } from '../core/machine-domain.ts'
import { openProfileWriter, type ProfileWriter } from '../core/profile-write.ts'
import { coldStartModelId, planBackfill } from '../core/vector-lane.ts'
import { runVectorBackfill, type VectorBackfillOutcome } from '../core/vector-backfill.ts'
import { openMemorySearch, type MemorySearch } from '../core/memory-search.ts'
import {
  searchMessageHistory,
  type SessionQueryLike,
  type SessionSearchLike,
} from '../core/message-search.ts'
import {
  cosineSimilarity,
  defaultEmbeddingCacheDir,
  hasCachedEmbeddingAssets,
  openLocalEmbedder,
} from '../core/embedding-local.ts'
import { defineCtxMemoryTool, type LocalDefineTool } from './tool-bridge.ts'
import type { MagicContextDshConfig, MagicContextDshConfigDefineTool } from './config.ts'
import { enumerateSurfaceNodes, type Session } from './seams.ts'
import type { SearchHintCandidate } from './search-hint.ts'
import { liveBoolean, liveValue } from './volatile.ts'
import { DEFAULT_MEMORY_SCORING, type MemoryRecallScoring, type MemoryScoringConfig } from '../core/memory-scoring.ts'

/** The `ctx_memory` search closure's contract (tool-bridge's search seam). */
export interface MemoryToolSearch {
  (request: {
    query: string
    limit?: number
    identity: string
    visibleMemoryIds?: ReadonlySet<number>
  }): Promise<{ ok: true; text: string; hits: Array<{ id: number }> } | { ok: false; reason: string }>
}

/** What the composition root threads to the preStep, the tools and dispose. */
export interface MemoryLane {
  memoryEnabled: boolean
  /** The raw config reference — live reads go through it, never a copy. */
  memorySettings: MagicContextDshConfig['memory']
  memoryRecall: ReturnType<typeof openMemoryBridge> | undefined
  memoryWriter: MemoryWriter | undefined
  /**
   * WP5: the `user` domain's candidate sink, opened beside the memory writer
   * (same contract database, different table and different fence). `undefined`
   * when the contract has no candidate table or the store is unreadable — the
   * collection lane is best-effort by design.
   */
  profileWriter: ProfileWriter | undefined
  /**
   * WP11: fill the vector lane (dominant space only). `undefined` result means
   * the lane is not usable; the caller must not treat it as "nothing to do".
   */
  vectorBackfill: (limit: number, journal: Journal) => Promise<VectorBackfillOutcome | undefined>
  memorySearch: MemorySearch | undefined
  /** A2: per-session memory ids the injected block currently renders. */
  visibleMemoryIdsBySession: Map<string, Set<number>>
  /**
   * Own-corpus fresh-machine bootstrap outcome (undefined = lane off or the
   * corpus already existed). Surfaced by the boot row so a tgz-only
   * install's first mount shows exactly what was laid down.
   */
  corpusBootstrap: string | undefined
  memorySearchForTool: MemoryToolSearch | undefined
  /**
   * The auto-search hint lane's unified search (memory + git_commit + message,
   * hybrid when vectors are ready, `countRetrievals: false`). `undefined` when
   * the memory lane is off.
   */
  searchForSession: ((
    session: unknown,
    query: string,
    limit: number,
    signal?: AbortSignal,
  ) => Promise<readonly SearchHintCandidate[]>) | undefined
  /**
   * The S(t) scoring input for one resolved identity (live config + sidecar
   * stats), or an all-disabled/empty one when the lane is off. The stats are
   * ALWAYS returned (shadow collection); `config.enabled` gates the ranking.
   */
  memoryScoring(identity: string): MemoryRecallScoring
  /** One wording for the writer's state (boot log + telemetry meta). */
  describeMemoryWrite(): string
  /**
   * Git commit search over the indexed history of one project.
   *
   * `undefined` when the corpus is unavailable — the `ctx_search` lane then
   * reports that this deployment has no commit index, rather than returning an
   * empty result that reads as "no such commit".
   */
  searchCommits:
    | ((input: {
      readonly projectPath: string
      readonly query: string
      readonly limit: number
      readonly from?: number
      readonly to?: number
    }) => Promise<readonly GitCommitHit[]> | readonly GitCommitHit[])
    | undefined
  /**
   * Index a project's git history. Returns undefined when the corpus is
   * unavailable. Called from the maintenance tick, never from the request path:
   * a `git log` over a long history would otherwise delay the turn.
   */
  indexCommits:
    | ((input: {
      readonly projectPath: string
      readonly embedLimit?: number
      readonly readLimit?: number
    }) => Promise<import('../core/git-commit-indexer.ts').IndexCommitsResult | undefined>)
    | undefined
  /** Primer search over the active primers of one project. */
  searchPrimers:
    | ((input: {
      readonly projectPath: string
      readonly query: string
      readonly limit: number
    }) => Promise<readonly import('../core/primer-search.ts').PrimerHit[]> | readonly import('../core/primer-search.ts').PrimerHit[])
    | undefined
  /**
   * Record one observed user question as primer evidence.
   *
   * Cheap by design (one upsert, no embedding on the request path): the vector is
   * filled later by whoever can afford it. A question is only recorded when it
   * LOOKS like one — the caller decides, because "is this a question" needs the
   * surrounding text and this lane only sees the string.
   */
  recordQuestion:
    | ((input: {
      readonly projectPath: string
      readonly sessionId: string
      readonly question: string
      readonly sourceMessageTime: number
      readonly sourceStartMessageId: string
      readonly sourceEndMessageId: string
      readonly sourceCompartmentStart?: number | null
      readonly sourceCompartmentEnd?: number | null
    }) => number | undefined)
    | undefined
  /**
   * Cluster this project's observed questions and promote the ones that recur.
   * Returns undefined when the corpus is unavailable.
   */
  /** The primer side table for `refresh-primers` (list + answer). */
  primerStore: (() => {
    activePrimers: (projectPath: string) => readonly Primer[]
    updateAnswer: (primerId: number, answer: string, at: number) => void
  } | undefined)
  promotePrimers:
    | ((input: {
      readonly projectPath: string
    }) => Promise<{
      readonly created: readonly number[]
      readonly refreshed: readonly number[]
      /** Candidates in the age window. */
      readonly candidates: number
      /** Of those, how many had no vector to cluster with. */
      readonly withoutVector: number
      /** Vectors filled in by this run. */
      readonly embedded: number
    } | undefined>)
    | undefined
  /** The `defineCtxMemoryTool` deps object (identity resolution + recall + search). */
  ctxMemoryRegistration(input: {
    activePolicy: () => PressurePolicy
    defineTool: MagicContextDshConfigDefineTool
    journal: Journal | undefined
    reviewGlobal?: Parameters<typeof defineCtxMemoryTool>[0]['reviewGlobal']
    promoteGlobal?: Parameters<typeof defineCtxMemoryTool>[0]['promoteGlobal']
  }): Parameters<typeof defineCtxMemoryTool>[0]
}

/**
 * WP3 — THE activation function, exported so the lane and its tests cannot drift
 * apart. Answers which domains a reader is inside, reading the adapter's own
 * tables; `undefined` means "nothing is configured yet" (no enabled domain at
 * all). Since the 2026-10-13 corpus cutover that answer simply resolves no
 * peers — cross-project sharing is exclusively domain-driven.
 */
export function makeDomainResolver(
  stores: AdapterStores,
): (identity: string) => readonly ActivePeerDomain[] | undefined {
  return (identity: string) => {
    const domains = stores.activeDomainIdentities(identity)
    // Nothing configured yet: answer `undefined` (distinct from `[]`).
    if (stores.listDomains().every(domain => !domain.enabled)) return undefined
    return domains.map(domain => ({
      identity: domain.identity,
      members: domain.members,
      shareCategories: stores.getDomain(domain.domainId)?.shareCategories ?? [],
      kind: domain.kind,
    }))
  }
}

export function openMemoryLane(
  ctx: Context,
  config: MagicContextDshConfig,
  stores: AdapterStores,
): MemoryLane {
  const memorySettings = config.memory
  // 0.9.0: the gate defaults ON — the old `memorySettings !== undefined &&`
  // conservative presence gate predates the distribution defaults and made a
  // fresh `dsh plugin add` install boot with ctx_memory silently missing.
  // The explicit opt-out is `memory.enabled: false`.
  const memoryEnabled = liveBoolean(memorySettings?.enabled, true)
  // The corpus defaults to BESIDE the adapter store (the profile's dataDir),
  // not a fixed homedir path: per-profile isolation for distribution installs,
  // and the same directory as before wherever a profile already points dataDir
  // at ~/.local/share/cortexkit/magic-context-dsh-poc. The bridge's own
  // `defaultMemoryDbPath()` (fixed homedir path) remains only as the
  // direct-caller fallback; the lane always resolves explicitly so the bridge
  // never guesses.
  const fallbackCorpusPath = (): string => join(dirname(stores.dbPath), 'memories.db')
  // WP3: ONE activation source for every consumer inside the bridge (recall, the
  // visibility watermark, the search space, the mutation lane, the epoch
  // fingerprint). The domain resolver reads the adapter's own tables
  // (design v2: no workspace takeover; the `contract` source lever was retired
  // with the 2026-10-13 corpus cutover).
  // D1, post-cutover: without this bootstrap a fresh machine has NO corpus
  // file, and every opener below would silently degrade (0-byte file, no
  // schema_migrations, dead lane). Lay the OWN corpus schema down FIRST; an
  // existing store — valid, foreign-shaped, or fenced — is never touched
  // ('exists'), and the openers' refusals keep guarding whatever it is.
  let corpusBootstrap: string | undefined
  if (memoryEnabled) {
    const target = memorySettings?.dbPath ?? fallbackCorpusPath()
    const boot = ensureOwnCorpusStore(target)
    if (boot.outcome !== 'exists') {
      corpusBootstrap = boot.detail === undefined ? boot.outcome : `${boot.outcome} (${boot.detail})`
      ctx.logger.info(`magic-context dsh adapter: own corpus ${corpusBootstrap} at ${target}`)
      try {
        stores.setMeta('corpus_bootstrap', JSON.stringify({ outcome: boot.outcome, detail: boot.detail, at: Date.now() }))
      } catch {
        // best effort only — the meta row is observability, not a gate
      }
    }
  }
  // WP10 projection at MOUNT: the machine domain row's existence and enabled
  // flag are a CONFIG projection, not a pass artifact — the pre-step sync sits
  // inside the execute band, so a freshly flipped switch stayed invisible until
  // pressure crossed the threshold (measured 2026-10-12: enabled at 12:31, row
  // still absent at 40% pressure 12:32). Membership still syncs per execute
  // pass, where the identities the process has actually served are known.
  if (memoryEnabled) {
    try {
      syncMachineDomain(stores, {
        identities: [],
        // ONE reading of the switch, default OFF — the pre-step sync uses the
        // same helper, so mount and execute pass can never disagree again
        // (2026-11-12: they did, and the domain row was created enabled here
        // and disabled there on every pass).
        config: machineDomainConfigOf(config),
        now: Date.now(),
      })
    } catch {
      // projection only — the pre-step sync self-heals on the next execute pass
    }
  }
  const memoryRecall = !memoryEnabled
    ? undefined
    : openMemoryBridge({
      dbPath: memorySettings?.dbPath ?? fallbackCorpusPath(),
      logger: ctx.logger,
      domainResolver: makeDomainResolver(stores),
    })
  if (memoryRecall !== undefined) {
    ctx.logger.info(
      `magic-context dsh adapter: memory bridge at ${memoryRecall.dbPath} `
        + `(${memoryRecall.status.ok ? `schema v${String(memoryRecall.status.schemaVersion)}` : `unavailable: ${String(memoryRecall.status.detail)}`})`,
    )
  }
  // The writer opens alongside the reader so facts can become durable
  // memories. Magic Context's default is auto-promote ON; ours follows it,
  // and every write still passes the authority guard (module-managed projects
  // are never written directly).
  const memoryWriter: MemoryWriter | undefined =
    memoryRecall === undefined || (memorySettings?.autoPromote === false && memorySettings?.write === false)
      ? undefined
      : openMemoryWriter({
        // The writer has no default of its own (it must never guess a database
        // to write into), so the caller resolves the shared path here.
        dbPath: memoryRecall.dbPath,
        logger: ctx.logger,
      })
  if (memoryWriter !== undefined) {
    const status = memoryWriter.status
    ctx.logger.info(
      `magic-context dsh adapter: memory writer at ${memoryWriter.dbPath} `
        + `(${status.ok ? (status.readOnly === true ? 'read-only' : 'read-write') : `unavailable: ${String(status.detail)}`})`,
    )
  }

  // WP5: the `user` domain's candidate sink. Opened whenever the memory lane is
  // usable at all — whether candidates are actually RECORDED is a live config
  // decision (`memory.global.user.collect`, default off) read per pass, so the
  // switch can be flipped without reopening the store.
  const profileWriter: ProfileWriter | undefined =
    memoryRecall === undefined
      ? undefined
      : openProfileWriter({
        dbPath: memoryRecall.dbPath,
        logger: ctx.logger,
      })
  if (profileWriter !== undefined) {
    ctx.logger.info(
      `magic-context dsh adapter: profile candidate writer at ${profileWriter.dbPath} `
        + `(${profileWriter.status.ok ? 'read-write' : `unavailable: ${String(profileWriter.status.detail)}`})`,
    )
  }

  // ── The memory search lane (ctx_memory action `search`) ───────────────────
  // A read-only twin of MC ctx_search's memory half: FTS5 + stored-vector
  // cosine with MC's 0.7/0.3 fusion (memory-search.ts). The embedder loads
  // lazily on first use; any failure degrades the lane to FTS-only instead of
  // failing the tool call.
  const memorySearch: MemorySearch | undefined =
    memoryEnabled && memoryRecall?.status.ok === true
      ? openMemorySearch({ dbPath: memorySettings?.dbPath ?? memoryRecall.dbPath, logger: ctx.logger })
      : undefined
  if (memorySearch !== undefined) {
    ctx.logger.info('magic-context dsh adapter: memory search lane open (FTS + local MiniLM)')
  }
  // B4 gates only the BACKFILL lane below; the embedder itself stays available
  // for the query-side embedding that scores the STORED vectors.
  // The fill lane is on by default since the WASM embedding stack ships with
  // the package (0.3.0): the runtime cost is bounded by memory-search's
  // MAX_IN_MEMORY_EMBEDDINGS cap, and persistence is untouched (the lane fills
  // in-memory scores only — the store's rows are never written).
  const embedBackfill = liveBoolean(config.memory?.embedBackfill, true)
  const embedCacheDir = defaultEmbeddingCacheDir(stores.dbPath)
  const embedder = memorySearch === undefined
    ? undefined
    : openLocalEmbedder({
      cacheDir: embedCacheDir,
      logger: { info: (message) => ctx.logger.info(message), warn: (message) => ctx.logger.warn(message) },
    })

  /**
   * Shared-vector-space state, discovered once and memoized: the query-side
   * embedder must prove cosine parity against a stored vector before the lane
   * reads shared vectors. Magic Context fences vectors per model identity
   * (embedding-identity.ts) and the store's dominant identity is whichever
   * configuration produced most rows — parity is verified, never assumed.
   */
  let sharedSpacePromise: Promise<{ modelId: string | null }> | undefined
  // Captured when the tool registration hands over the journal (this closure is
  // only ever reached through the tool, so that always happens first). Keeping
  // it here avoids widening openMemoryLane's signature for one log line.
  let laneJournal: Journal | undefined
  const resolveSharedSpace = (): Promise<{ modelId: string | null }> => {
    if (memorySearch === undefined || embedder === undefined) return Promise.resolve({ modelId: null })
    // The gate's outcome used to be observable ONLY through ctx.logger,
    // which does not reach the journal — so whether the semantic lane is
    // live, degraded or dead was unknowable from the store. Every exit is
    // journaled now: `vector-lane` answers the question permanently, and a
    // silent permanent degradation (the failure this lane is most prone to)
    // shows up as a repeated parity-fail/embed-failed.
    const record = (
      outcome: string,
      modelId: string | null,
      detail: Record<string, unknown> = {},
    ): { modelId: string | null } => {
      laneJournal?.info('vector-lane', `shared-space gate: ${outcome}`, { outcome, ...detail })
      return { modelId }
    }
    // COLD START (2026-11-13), deliberately OUTSIDE the memo below. A store with
    // no vectors has no dominant space, so the stored-vector parity proof is
    // unsatisfiable, not failed — and the lane stayed shut for the life of the
    // install (measured: 0 rows, `backfill-parity-unproven` every 30 minutes).
    // The first writer decides the space; re-measured on EVERY call so that the
    // moment a row exists the strict proof below takes over, even in this
    // process. Memoizing a bootstrap decision is how a cold start becomes a
    // permanent self-declared space the store never agreed to.
    const dominantNow = memorySearch.dominantEmbeddingModel()
    if (dominantNow === undefined) {
      const bootstrap = coldStartModelId(undefined, embedder.modelId)
      if (bootstrap !== undefined) {
        return Promise.resolve(record('bootstrap-space', bootstrap, {
          reason: 'no dominant embedding space — the first writer decides the space',
          dims: embedder.dims,
        }))
      }
    }
    if (sharedSpacePromise === undefined) {
      sharedSpacePromise = (async () => {
        const dominant = dominantNow
        if (dominant === undefined || dominant.dims !== embedder.dims) {
          return record('gate-closed', null, {
            reason: dominant === undefined ? 'no dominant embedding space' : 'dims mismatch',
            ...dominant === undefined ? {} : { dominantDims: dominant.dims, embedderDims: embedder.dims },
          })
        }
        const sample = memorySearch.paritySample(dominant.modelId)
        if (sample === undefined) {
          // Dims agree and there is nothing to compare against: the lane is used
          // on the strength of the dimension match alone, and that is recorded.
          return record('no-sample', dominant.modelId, { modelId: dominant.modelId })
        }
        try {
          const [vector] = await embedder.embed([sample.content])
          if (vector === undefined) return record('embed-empty', null, { modelId: dominant.modelId })
          const parity = cosineSimilarity(vector, sample.embedding)
          ctx.logger.info(
            `magic-context memory search: shared-space parity ${parity.toFixed(4)} `
              + `against ${dominant.modelId.slice(0, 48)}`,
          )
          return parity >= 0.99
            ? record('parity-pass', dominant.modelId, { modelId: dominant.modelId, parity: Number(parity.toFixed(6)) })
            : record('parity-fail', null, { modelId: dominant.modelId, parity: Number(parity.toFixed(6)) })
        } catch (error) {
          return record('embed-failed', null, { modelId: dominant.modelId, error: errText(error) })
        }
      })()
    }
    return sharedSpacePromise
  }

  /** A2: per-session memory ids the injected block currently renders
   *  (MC getVisibleMemoryIds, in-memory: absent = don't filter). */
  const visibleMemoryIdsBySession = new Map<string, Set<number>>()

  /**
   * WP11: fill the vector lane. `undefined` when the lane cannot be filled at
   * all (no reader, no embedder, no writable writer) — the caller then does
   * nothing rather than guessing why.
   *
   * The shared-space gate is consulted HERE, through the same memoized
   * `resolveSharedSpace` the query side uses, so there is exactly one answer to
   * "can this adapter reproduce the store's vector space" for reading and
   * writing alike.
   */
  const vectorBackfill = async (
    limit: number,
    journal: Journal,
  ): Promise<VectorBackfillOutcome | undefined> => {
    if (memorySearch === undefined || embedder === undefined || memoryRecall === undefined) return undefined
    if (memoryWriter === undefined || memoryWriter.status.ok !== true) return undefined
    laneJournal = journal
    const space = await resolveSharedSpace()
    return runVectorBackfill({
      plan: () => {
        // Cold start: seed the space with the identity the gate would write into.
        const plan = planBackfill(memoryRecall.dbPath, { limit, ...space.modelId === null ? {} : { spaceWhenEmpty: space.modelId } })
        return plan === undefined
          ? undefined
          : { modelId: plan.modelId, candidates: plan.candidates, total: plan.total }
      },
      contents: (ids) => memoryWriter.readContents(ids),
      embed: (texts) => embedder.embed(texts),
      dims: embedder.dims,
      store: (input) => memoryWriter.storeEmbedding(input),
      journal,
      limit,
      parityModelId: space.modelId,
    })
  }

  /** The ctx_memory `search` closure: bridge space + shared-space gate. */
  const memorySearchForTool: MemoryToolSearch | undefined = memorySearch === undefined
    ? undefined
    : async (request) => {
      const bridge = memoryRecall
      if (bridge === undefined) return { ok: false as const, reason: 'memory search is not available' }
      const space = bridge.searchSpace(request.identity)
      if (space === undefined) {
        return { ok: false as const, reason: 'no project identity could be resolved for this session' }
      }
      const { modelId } = await resolveSharedSpace()
      let queryEmbedding: Float32Array | null = null
      if (embedder !== undefined && modelId !== null) {
        try {
          const [vector] = await embedder.embed([request.query])
          queryEmbedding = vector ?? null
        } catch {
          queryEmbedding = null
        }
      }
      const outcome = await memorySearch.search({
        query: request.query,
        ...request.limit === undefined ? {} : { limit: request.limit },
        now: Date.now(),
        space: {
          ownIdentities: space.ownIdentities,
          foreignIdentities: space.foreignIdentities,
          shareCategories: space.shareCategories ?? [...DEFAULT_SHARE_CATEGORIES],
        },
        queryEmbedding,
        queryModelId: modelId,
        ...request.visibleMemoryIds === undefined ? {} : { visibleMemoryIds: request.visibleMemoryIds },
        // The in-memory fill lane scores candidates lacking stored vectors;
        // default on (the WASM stack ships in-package), bounded by the
        // search lane's MAX_IN_MEMORY_EMBEDDINGS cap. `memory.embedBackfill:
        // false` turns it off for latency-sensitive setups.
        ...embedBackfill && embedder !== undefined ? {
          embedTexts: async (texts: readonly string[]) => {
            const vectors = await embedder.embed(texts)
            return vectors.length === texts.length ? vectors : null
          },
        } : {},
      })
      if (!outcome.ok) return { ok: false as const, reason: outcome.reason }
      // S(t) sidecar: a search hit strengthens the row for future injection
      // (mon3stera's recordMemoryHit on the ctx_search path). Fail-open —
      // scoring stats are advisory and must never fail the tool call.
      try {
        const now = Date.now()
        for (const hit of outcome.hits) stores.recordMemoryEvent(request.identity, hit.id, 'hit', now)
      } catch {
        /* scoring stats are advisory */
      }
      return { ok: true as const, text: outcome.text, hits: outcome.hits.map(hit => ({ id: hit.id })) }    }

  /**
   * One wording for the writer's state, used by both the boot log and the
   * `memory_write` meta the GUI (plugin page / telemetry badge) reads.
   * A contract-version fence keeps `status.ok === true` because reads still
   * work, so `readOnly` must be checked explicitly — otherwise a fully
   * read-only writer would advertise itself as `read-write` (measured on a
   * real-store copy whose schema_migrations was raised to v95).
   */
  const describeMemoryWrite = (): string => {
    const status = memoryWriter?.status
    if (status === undefined) {
      return memoryEnabled ? 'off' : 'disabled-by-config'
    }
    if (!status.ok) return `unavailable: ${String(status.detail)}`
    if (status.readOnly === true) {
      return `read-only: ${String(status.detail ?? 'corpus version is newer than the adapter understands')}`
    }
    return `read-write${memorySettings?.autoPromote === false ? ' (promotion off)' : ' auto-promote'}`
  }

  /** Upstream `AUTO_SEARCH_VECTOR_TIMEOUT_MS`: late vectors yield to stored
   *  keyword results instead of consuming the whole 1s hint deadline. */
  const HINT_EMBED_BUDGET_MS = 200

  const embedQueryBounded = async (
    query: string,
    includeCommits: boolean,
    signal?: AbortSignal,
  ): Promise<{ vector: Float32Array; memoryModelId: string | null; commitModelId: string | null } | null> => {
    const isAborted = (): boolean => signal?.aborted === true
    // Never trigger a cold 90MB model download from the turn-latency-sensitive
    // hint path; explicit `ctx_search` and background `vectorBackfill` populate
    // the local cache, after which hints use it immediately (~10ms warm).
    if (isAborted() || embedder === undefined || !hasCachedEmbeddingAssets(embedCacheDir)) return null
    let timer: ReturnType<typeof setTimeout> | undefined
    try {
      return await Promise.race([
        (async () => {
          const { modelId } = await resolveSharedSpace()
          if (isAborted()) return null
          if (modelId === null && !includeCommits) return null
          const [vector] = await embedder.embed([query])
          if (isAborted()) return null
          if (vector === undefined) return null
          return {
            vector,
            memoryModelId: modelId,
            commitModelId: includeCommits ? embedder.modelId : null,
          }
        })().catch(() => null),
        new Promise<null>(resolve => {
          timer = setTimeout(() => { resolve(null) }, HINT_EMBED_BUDGET_MS)
        }),
      ])
    } finally {
      if (timer !== undefined) clearTimeout(timer)
    }
  }

  /**
   * The auto-search hint lane's search (upstream `auto-search-runner.ts` +
   * `search.ts`): searches `memory` + `git_commit` + `message` (leaving primers
   * out, matching upstream), embeds the query once against stored vectors when
   * available within budget (no in-memory candidate backfill on the turn path),
   * excludes already-visible memories and live surface messages, and NEVER
   * bumps retrieval/hit stats (`countRetrievals: false`).
   */
  const searchForSession: MemoryLane['searchForSession'] = memorySearch === undefined || memoryRecall === undefined
    ? undefined
    : async (session, query, limit, signal) => {
      const isAborted = (): boolean => signal?.aborted === true
      if (isAborted()) return []
      const sessionView = session as { id?: string; header?: { cwd?: string } }
      const cwd = sessionView.header?.cwd
      const spec = config.memory?.project ?? cwd
      if (spec === undefined) return []
      const identity = resolveIdentitySpec(spec)
      if (identity === undefined) return []
      const space = memoryRecall.searchSpace(identity)
      if (space === undefined) return []
      const sessionId = sessionView.id
      const visible = sessionId === undefined ? undefined : visibleMemoryIdsBySession.get(sessionId)
      const commitsActive = memoryWriter !== undefined
        && liveBoolean(config.memory?.indexCommits, true)
        && cwd !== undefined
      const now = Date.now()

      // Start the single query embedding and the host message-history search
      // together (matching upstream `search.ts`: never embed twice, and let
      // message FTS run while embedding is in flight).
      const embedPromise = embedQueryBounded(query, commitsActive, signal)
      const messagePromise: Promise<SearchHintCandidate[]> = (async () => {
        if (sessionId === undefined) return []
        let sessionQuery: SessionQueryLike | undefined
        let sessionSearch: SessionSearchLike | undefined
        try {
          const get = (ctx as unknown as { get?: (name: string) => unknown }).get
          sessionQuery = get?.('sessionQuery') as SessionQueryLike | undefined
          sessionSearch = get?.('sessionSearch') as SessionSearchLike | undefined
        } catch {
          sessionQuery = undefined
          sessionSearch = undefined
        }
        if (sessionQuery === undefined && sessionSearch === undefined) return []
        const live = new Set<number>()
        try {
          for (const node of enumerateSurfaceNodes(session as Session)) {
            if (node.isPlaceholder) continue
            live.add(node.seq as unknown as number)
          }
        } catch {
          /* no surface view: proceed without live-seq exclusion */
        }
        const outcome = await searchMessageHistory(
          sessionQuery,
          {
            sessionId,
            query,
            limit,
            // Upstream's auto-search message lane is the message index
            // (user/assistant turns); tool/system events are not recall candidates.
            eventTypes: ['user/message', 'assistant/message'],
            ...live.size === 0 ? {} : { liveSeqs: live },
            ...signal === undefined ? {} : { signal },
          },
          sessionSearch,
        )
        if (!outcome.ok || outcome.hits.length === 0) return []
        return outcome.hits.map((hit, index): SearchHintCandidate => ({
          source: 'message',
          seq: hit.seq,
          type: hit.type,
          time: hit.time,
          content: hit.snippet,
          // Upstream `linearDecayScore(rank, filtered.length)`.
          score: Math.max(0, 1 - index / outcome.hits.length),
        }))
      })().catch(() => [])

      const [embedded, messageHits] = await Promise.all([embedPromise, messagePromise])
      if (isAborted()) return []
      const queryEmbedding = embedded?.vector ?? null
      const memoryModelId = embedded?.memoryModelId ?? null
      const commitModelId = embedded?.commitModelId ?? null

      // Memory lane: preserve the returned MemorySearchHit objects directly
      // (without cloning) so their WeakMap full-content entries stay attached
      // for `autoSearchRelevance`; rendering still uses the preview.
      const memoryOutcome = await memorySearch.search({
        query,
        limit,
        now,
        space: {
          ownIdentities: space.ownIdentities,
          foreignIdentities: space.foreignIdentities,
          shareCategories: space.shareCategories ?? [...DEFAULT_SHARE_CATEGORIES],
        },
        queryEmbedding,
        queryModelId: memoryModelId,
        ...visible === undefined || visible.size === 0 ? {} : { visibleMemoryIds: visible },
      })
      if (isAborted()) return []
      const memoryHits: readonly SearchHintCandidate[] = memoryOutcome.ok ? memoryOutcome.hits : []

      // Git commit lane: reuse the same query vector, fail-open if index table
      // is absent or corpus unavailable.
      let commitHits: SearchHintCandidate[] = []
      if (!isAborted() && commitsActive && cwd !== undefined) {
        try {
          const db = commitDb()
          if (db !== undefined) {
            commitHits = searchGitCommits(db, cwd, query, {
              limit,
              queryEmbedding,
              queryModelId: commitModelId,
            }).map((hit): SearchHintCandidate => ({
              source: 'git_commit',
              sha: hit.sha,
              shortSha: hit.shortSha,
              message: hit.message,
              committedAtMs: hit.committedAtMs,
              score: hit.score,
              matchType: hit.matchType,
            }))
          }
        } catch {
          commitHits = []
        }
      }

      // Upstream `auto-search-runner.ts` passes `countRetrievals: false`:
      // automatic surfacing must NOT inflate `memory_stats.hits` because the
      // model may ignore the hint (and low-relevance candidates are filtered
      // downstream anyway).
      return [...memoryHits, ...commitHits, ...messageHits]
        .sort((left, right) => right.score - left.score)
        .slice(0, limit)
    }
  /**
   * The volatile `memory.scoring` overrides, unwrapped at every read (nested
   * schemastery references wrap each level — see volatile.ts's measured
   * double-unwrap note). Unknown keys fall back to the mon3stera defaults.
   */
  const resolveScoringConfig = (): MemoryScoringConfig => {
    const raw = memorySettings?.scoring as Record<string, unknown> | undefined
    const numberOf = (value: unknown, fallback: number): number => {
      const resolved = liveValue(value)
      return typeof resolved === 'number' && Number.isFinite(resolved) ? resolved : fallback
    }
    const halfLives: Record<string, number | null> = { ...DEFAULT_MEMORY_SCORING.halfLives }
    const rawHalfLives = liveValue(raw?.halfLives)
    if (rawHalfLives !== null && typeof rawHalfLives === 'object') {
      for (const [category, value] of Object.entries(rawHalfLives as Record<string, unknown>)) {
        const resolved = liveValue(value)
        if (resolved === null) halfLives[category] = null
        else if (typeof resolved === 'number' && Number.isFinite(resolved) && resolved > 0) {
          halfLives[category] = resolved
        }
      }
    }
    const enabled = liveValue(raw?.enabled)
    return {
      enabled: typeof enabled === 'boolean' ? enabled : DEFAULT_MEMORY_SCORING.enabled,
      alpha: numberOf(raw?.alpha, DEFAULT_MEMORY_SCORING.alpha),
      beta: numberOf(raw?.beta, DEFAULT_MEMORY_SCORING.beta),
      archiveThreshold: numberOf(raw?.archiveThreshold, DEFAULT_MEMORY_SCORING.archiveThreshold),
      halfLives,
    }
  }

  const memoryScoring = (identity: string): MemoryRecallScoring => {
    let stats: ReturnType<AdapterStores['listMemoryStats']> = []
    try {
      stats = stores.listMemoryStats(identity)
    } catch {
      // A closed store mid-remount degrades to no stats (cold start favored).
    }
    return {
      config: resolveScoringConfig(),
      statsById: new Map(stats.map(row => [row.memoryId, {
        hits: row.hits,
        ...row.lastHitAt === undefined ? {} : { lastHitAt: row.lastHitAt },
        localArchived: row.localArchived,
      }])),
    }
  }

  // ── git commit lane ───────────────────────────────────────────────────────
  // Both entry points need the corpus database, which the writer already holds.
  // They are undefined when the writer is unavailable: a commit lane without a
  // writable corpus could read but never index, which would report stale hits as
  // if they were current.
  // The commit lane opens its OWN connection to the corpus rather than reaching
  // into the writer's handle: `MemoryWriter` deliberately exposes only `dbPath`,
  // and widening that interface to hand out a raw database would let any caller
  // bypass the writer's fence checks. One extra connection to a WAL database is
  // cheap and keeps the fence surface unchanged.
  let commitDbHandle: import('node:sqlite').DatabaseSync | undefined
  let commitDbPath: string | undefined
  const commitDb = (): import('node:sqlite').DatabaseSync | undefined => {
    if (memoryWriter === undefined) return undefined
    const path = memoryWriter.dbPath
    if (commitDbHandle !== undefined && commitDbPath === path) return commitDbHandle
    try {
      commitDbHandle?.close()
    } catch {
      /* the previous handle is already gone */
    }
    try {
      commitDbHandle = new DatabaseSync(path)
      commitDbHandle.exec('PRAGMA busy_timeout = 5000')
      commitDbPath = path
      return commitDbHandle
    } catch {
      commitDbHandle = undefined
      commitDbPath = undefined
      return undefined
    }
  }

  const searchCommits = memoryWriter === undefined
    ? undefined
    : async (input: {
      readonly projectPath: string
      readonly query: string
      readonly limit: number
      readonly from?: number
      readonly to?: number
    }): Promise<readonly GitCommitHit[]> => {
      const db = commitDb()
      if (db === undefined) return []
      // The vector lane is best-effort: a query without an embedding still gets
      // the FTS and LIKE lanes, which is what makes a short or symbol-heavy query
      // work at all.
      let queryEmbedding: Float32Array | null = null
      try {
        if (embedder !== undefined) {
          const [vector] = await embedder.embed([input.query])
          queryEmbedding = vector ?? null
        }
      } catch {
        queryEmbedding = null
      }
      return searchGitCommits(db, input.projectPath, input.query, {
        limit: input.limit,
        ...input.from === undefined ? {} : { from: input.from },
        ...input.to === undefined ? {} : { to: input.to },
        queryEmbedding,
        queryModelId: queryEmbedding === null ? null : embedder?.modelId ?? null,
      })
    }

  const indexCommits = memoryWriter === undefined
    ? undefined
    : async (input: {
      readonly projectPath: string
      readonly embedLimit?: number
      readonly readLimit?: number
    }): Promise<import('../core/git-commit-indexer.ts').IndexCommitsResult | undefined> => {
      const db = commitDb()
      if (db === undefined) return undefined
      // Lay the three tables down on first use: they are the adapter's own
      // additions, so an inherited corpus does not have them yet.
      try {
        db.exec(GIT_COMMIT_DDL)
      } catch {
        return undefined
      }
      return indexCommitsForProject({
        db,
        projectPath: input.projectPath,
        ...input.readLimit === undefined ? {} : { readLimit: input.readLimit },
        ...input.embedLimit === undefined ? {} : { embedLimit: input.embedLimit },
        ...embedder === undefined
          ? {}
          : {
            modelId: embedder.modelId,
            embed: (texts: readonly string[]) => embedder.embed(texts),
          },
        log: (message: string) => ctx.logger.info(message),
      })
    }

  const searchPrimers = memoryWriter === undefined
    ? undefined
    : async (input: {
      readonly projectPath: string
      readonly query: string
      readonly limit: number
    }): Promise<readonly import('../core/primer-search.ts').PrimerHit[]> => {
      const db = commitDb()
      if (db === undefined) return []
      let queryEmbedding: Float32Array | null = null
      try {
        if (embedder !== undefined) {
          const [vector] = await embedder.embed([input.query])
          queryEmbedding = vector ?? null
        }
      } catch {
        queryEmbedding = null
      }
      return searchPrimersImpl(db, input.projectPath, input.query, {
        limit: input.limit,
        queryEmbedding,
        queryModelId: queryEmbedding === null ? null : embedder?.modelId ?? null,
      })
    }

  const recordQuestion = memoryWriter === undefined
    ? undefined
    : (input: {
      readonly projectPath: string
      readonly sessionId: string
      readonly question: string
      readonly sourceMessageTime: number
      readonly sourceStartMessageId: string
      readonly sourceEndMessageId: string
      readonly sourceCompartmentStart?: number | null
      readonly sourceCompartmentEnd?: number | null
    }): number | undefined => {
      const db = commitDb()
      if (db === undefined) return undefined
      try {
        db.exec(PRIMER_DDL)
      } catch {
        return undefined
      }
      try {
        const ids = insertPrimerCandidates(db, [{
          projectPath: input.projectPath,
          harness: 'dsh',
          sessionId: input.sessionId,
          question: input.question,
          sourceMessageTime: input.sourceMessageTime,
          sourceStartMessageId: input.sourceStartMessageId,
          sourceEndMessageId: input.sourceEndMessageId,
          sourceCompartmentStart: input.sourceCompartmentStart ?? null,
          sourceCompartmentEnd: input.sourceCompartmentEnd ?? null,
        }])
        return ids[0]
      } catch (error) {
        // Recording evidence must never fail a turn.
        ctx.logger.warn(`magic-context question record failed: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    }

  /** How many candidates one promotion run may embed. */
  const PRIMER_EMBED_PER_RUN = 40

  const promotePrimers = memoryWriter === undefined
    ? undefined
    : async (input: { readonly projectPath: string }): Promise<{
      readonly created: readonly number[]
      readonly refreshed: readonly number[]
      readonly candidates: number
      readonly withoutVector: number
      readonly embedded: number
    } | undefined> => {
      const db = commitDb()
      if (db === undefined) return undefined
      try {
        db.exec(PRIMER_DDL)
      } catch {
        return undefined
      }
      // Fill missing vectors BEFORE clustering.
      //
      // Candidates are written by the pre-step, which is synchronous and must not
      // block a turn on a model call, so they carry no vector. Clustering without
      // one falls back to exact text equality — and a pool of questions each asked
      // once, in different words, clusters into nothing. Measured 2026-11-29:
      // 0 of 92 candidates had a vector and this task had never created a primer.
      //
      // Bounded per run: embedding is a model call, and a backlog of hundreds is a
      // cost to spread over ticks rather than a burst on one.
      let embedded = 0
      try {
        if (embedder !== undefined) {
          const due = getPrimerCandidatesForProject(db, input.projectPath, Date.now())
            .filter(candidate => candidate.questionEmbedding === null || candidate.questionEmbeddingModelId === null)
            .slice(0, PRIMER_EMBED_PER_RUN)
          for (const candidate of due) {
            const [vector] = await embedder.embed([candidate.question])
            if (vector === undefined) break
            updatePrimerCandidateEmbedding(db, candidate.id, vector, embedder.modelId)
            embedded += 1
          }
        }
      } catch (error) {
        // A model failure must not stop the promotion pass: whatever vectors
        // already exist still cluster.
        ctx.logger.warn(`magic-context primer embedding failed: ${error instanceof Error ? error.message : String(error)}`)
      }
      try {
        return { ...promotePrimerClusters(db, input.projectPath), embedded }
      } catch (error) {
        ctx.logger.warn(`magic-context primer promotion failed: ${error instanceof Error ? error.message : String(error)}`)
        return undefined
      }
    }

  /**
   * The primer side table for `refresh-primers`.
   *
   * Built here rather than at the wiring site because this closure already holds
   * the open corpus handle (`commitDb`) plus the embedder — the two things the
   * task needs and the two things a second connection would have to duplicate.
   */
  const primerStore = (): {
    activePrimers: (projectPath: string) => readonly Primer[]
    updateAnswer: (primerId: number, answer: string, at: number) => void
  } | undefined => {
    if (memoryWriter === undefined) return undefined
    return {
      activePrimers: (projectPath) => {
        const db = commitDb()
        return db === undefined ? [] : getActivePrimers(db, projectPath)
      },
      updateAnswer: (primerId, answer, at) => {
        const db = commitDb()
        if (db === undefined) return
        updatePrimerAnswer(db, primerId, answer, at)
      },
    }
  }

  return {
    memoryEnabled,
    memorySettings,
    memoryRecall,
    memoryWriter,
    searchCommits,
    indexCommits,
    searchPrimers,
    recordQuestion,
    promotePrimers,
    primerStore,
    profileWriter,
    vectorBackfill,
    memorySearch,
    visibleMemoryIdsBySession,
    corpusBootstrap,
    memorySearchForTool,
    searchForSession,
    memoryScoring,
    describeMemoryWrite,
    ctxMemoryRegistration: ({ activePolicy, defineTool, journal, reviewGlobal, promoteGlobal }) => {
      // The shared-space gate runs inside the search closure below, so it needs
      // the journal this registration carries.
      laneJournal = journal
      // The registration is only reached when the bridge opened (index.ts wires
      // it behind the same condition); narrowing here keeps the closures below
      // reading a defined bridge instead of re-testing it three times.
      if (memoryRecall === undefined) {
        throw new Error('ctx_memory registration without a memory bridge')
      }
      const bridge = memoryRecall
      return {
        defineTool: defineTool as LocalDefineTool,
        ...journal === undefined ? {} : { journal },
        ...memoryWriter === undefined || config.memory?.write === false ? {} : { writer: memoryWriter },
        ...memorySearchForTool === undefined ? {} : { search: memorySearchForTool },
        // `get` reads through the same visibility rule as search and recall: the ids the
        // agent holds come from the block, the mural and ctx_search, all of which span the
        // domain union, so an own-project-only lookup refuses ids we ourselves handed out.
        readMemory: (identity, id) => bridge.getVisibleMemory(identity, id),
        ...reviewGlobal === undefined ? {} : { reviewGlobal },
        ...promoteGlobal === undefined ? {} : { promoteGlobal },
        // A2: the memory search lane suppresses rows this session's injected block
        // already renders (MC getVisibleMemoryIds). `ctx_memory` itself has no search
        // action — upstream puts retrieval on `ctx_search` (`sources: ["memory"]`).
        visibleMemoryIdsOf: exec => {
          const sessionId = exec?.agent?.session?.id
          return sessionId === undefined ? undefined : visibleMemoryIdsBySession.get(sessionId)
        },
        resolveIdentity: exec => {
          const spec = config.memory?.project ?? exec?.agent?.session.header?.cwd
          return spec === undefined ? undefined : resolveIdentitySpec(spec)
        },
        // The `project` argument's resolver: an explicit absolute path (another
        // project the model is working on) through the same normalizer. DSH has
        // no per-turn working directory, so the model naming the project is the
        // only cross-project scoping signal we have.
        resolveIdentityOf: spec => {
          try {
            return resolveIdentitySpec(spec)
          } catch {
            return undefined
          }
        },
      }
    },
  }
}
