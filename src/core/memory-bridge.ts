/**
 * The project-memory bridge — the plugin's OWN corpus (`memories.db`, cut
 * over from the legacy shared store 2026-10-13), read by the DSH adapter.
 *
 * Facts this module is built on (shape inherited verbatim from Magic
 * Context's v95 storage layer; the schema is OURS now — see corpus-store.ts):
 *  - `memories` has NO `harness` column: project memories are shared across
 *    sessions on this machine through the corpus;
 *  - `project_path` stores an IDENTITY (`git:<root-commit-sha>` or
 *    `dir:<hash>`), not a path; legacy rows may still hold raw paths, so the
 *    bridge matches the identity and the normalized path;
 *  - the schema version lives in `schema_migrations` (lane `< 10000`);
 *    a database newer than `MEMORY_SCHEMA_MAX_VERSION` is
 *    fail-closed (read nothing) rather than guessed at;
 *  - injectable rows are `status IN ('active','permanent')` and not expired;
 *    domain-shared rows additionally need `shareable = 1`,
 *    `scope IN ('project','ecosystem','universe')` and a category in the
 *    active domains' `share_categories` allowlist;
 *  - selection priority is upstream's `memory_selection_order`: permanent →
 *    importance descending (NULL last) → latest reinforcement `max(lastSeenAt,
 *    verifiedAt)` → id. The grouped `<project-memory>` path renders bare
 *    `#id: content` lines inside `<CATEGORY>` tags and budgets wrapper, newline
 *    and category-tag overhead (see memory-budget.ts and `recall`).
 *
 * WRITES ARE DELIBERATELY ABSENT: inserting memories also means computing
 * Magic Context's normalized hash, bumping `project_state.project_memory_epoch`
 * only when the injectable set changes, appending `memory_mutation_log`, and
 * honoring the authority guard — invariants owned by Magic Context's storage
 * layer. The adapter recalls; it does not fork the memory store.
 */
import { compareMemoryPriority, trimToBudgetBySource } from './memory-budget.ts'
import { DatabaseSync } from 'node:sqlite'
import { createHash } from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, normalize, resolve } from 'node:path'
import { estimateTokens, MEMORY_VISIBILITY_SENTINEL, type MemoryMutationType, type MemoryUpdateLine } from './compartments.ts'
import { memoryCategoryOrder, MEMORY_CATEGORY_PRIORITY } from './memory-categories.ts'
import { scoreMemory, type MemoryRecallScoring } from './memory-scoring.ts'
import { errText } from './types.ts'

/** The corpus schema ceiling this build understands. Own lineage: the shape
 * was inherited verbatim from upstream MC's v95 store at the 2026-10-13
 * cutover (the adapter stopped sharing `context.db`; see corpus-store.ts),
 * and every future `schema_migrations` row is OURS — a version above this
 * ceiling can only mean the corpus is newer than this build, which must
 * fence to read-only exactly as before. */
/**
 * The newest corpus schema this build understands.
 *
 * 96 because `CORPUS_SCHEMA_VERSION` moved to 96 to gain `memory_verifications`
 * (the memory→files mapping table). The two must move together: this constant
 * fences a corpus the writer would otherwise damage, and the creation version
 * decides what a fresh corpus looks like. `corpus-version-invariant.spec.ts`
 * pins the pair so a one-sided bump cannot silently fence the writer out of a
 * database this build just created.
 */
export const MEMORY_SCHEMA_MAX_VERSION = 96

/** MC's terminal mutation types (`storage-memory-mutation-log.ts:9-15`): an
 * `update` queued after one of these must not resurrect the memory. */
export const TERMINAL_MUTATION_TYPES: ReadonlySet<MemoryMutationType> =
  new Set<MemoryMutationType>(['archive', 'delete', 'superseded'])

/** MC's `MAX_MEMORY_REPLACEMENT_DEPTH` — the supersede-chain walk cap. */
export const MAX_MEMORY_REPLACEMENT_DEPTH = 8

/** Default page size for one cursor read (the real log holds hundreds of rows). */
export const DEFAULT_MUTATION_PAGE_LIMIT = 1_000

/** The default domain sharing allowlist when `share_categories` is absent. */
export const DEFAULT_SHARE_CATEGORIES = ['CONSTRAINTS'] as const

/** Direct-caller fallback for the corpus path (scripts, tools). The lane itself
 *  resolves the corpus explicitly — beside the adapter store in the profile's
 *  dataDir — and never consults this (cutover 2026-10-13: no more sharing
 *  upstream MC's `context.db`). */
export function defaultMemoryDbPath(): string {
  return join(homedir(), '.local', 'share', 'cortexkit', 'magic-context-dsh-poc', 'memories.db')
}

/**
 * The m[0] memory pool's identity: a digest of the RENDERED lines, in render
 * order.
 *
 * It must be the bytes, not a row stamp. The pool's digest decides whether the
 * baseline is rebuilt (`management-pass.ts` `memoriesChanged`), and a rebuild
 * costs a full prompt re-read. Hashing `id:updated_at` made every metadata-only
 * write — verify flipping `verification_status`, classify writing `scope`,
 * a `seen_count` bump — look like a content change: measured 2026-11-26, 469 of
 * 974 active rows had `updated_at` moved since 11-23 and six `memories-digest`
 * rebuilds cost 2,337,877 tokens of re-read for content that had not changed.
 *
 * Upstream never had the exposure: its m0 identity is `rendered_memory_ids` +
 * `memory_revision` (`m0_compose.rs:70`, `transform.rs:3972`) — WHICH rows
 * rendered, never a wall-clock stamp.
 */
export function memoryPoolDigest(renderedLines: readonly string[]): string {
  return createHash('sha1').update(renderedLines.join('\n')).digest('hex')
}

export interface MemoryRow {
  readonly id: number
  readonly projectPath: string
  readonly category: string
  readonly content: string
  /** NULL in the store when the row was never scored (a historian fact). */
  readonly importance?: number
  readonly shareable: boolean
  readonly permanent: boolean
  readonly updatedAt: number
  readonly lastSeenAt: number
  readonly verifiedAt?: number
  /** Times this memory matched a recall query (upstream `seenCount`). */
  readonly seenCount?: number
  /** Times it was actually retrieved into context (upstream `retrievalCount`). */
  readonly retrievalCount?: number
}

export interface MemoryRecallRequest {
  /** Identity (`git:<sha>` / `dir:<hash>`) or a directory to match loosely. */
  readonly project?: string
  /** Domain-shared identities. */
  readonly domainProjects?: readonly string[]
  readonly shareCategories?: readonly string[]
  readonly budgetTokens: number
  readonly limit: number
  readonly now: number
  /**
   * Magic Context's additive watermark. Rows with `id > maxMemoryId` are the
   * in-session additions: they are returned separately (`newRows`) and never
   * enter the digest, so writing a memory cannot rebuild the cached prefix.
   */
  readonly maxMemoryId?: number
  /** Keyword filter (the ctx_memory tool); absent recalls the highest-priority set. */
  readonly query?: string
  /**
   * S(t) decay scoring (schema v7 sidecar): when given and `config.enabled`,
   * rows whose score fell under `archiveThreshold` (or that the adapter
   * retired locally) are excluded from injection but stay in `eligibleIds`
   * (searchable, mutation pointers intact), and the budget picker prefers
   * hotter rows. Absent or disabled: MC's priority order, unchanged.
   */
  readonly scoring?: MemoryRecallScoring
}

/** One `<CATEGORY>` group of memory lines (upstream `renderMemoryBlockV2`). */
export interface MemoryGroup {
  readonly category: string
  readonly lines: readonly string[]
}

export interface MemoryRecallResult {
  /** The m[0] pool: rows at or below the watermark (all rows when unset). */
  readonly rows: readonly MemoryRow[]
  readonly lines: readonly string[]
  /**
   * The same pool, grouped by category (upstream `renderMemoryBlockV2`: memories
   * render inside `<CATEGORY>` tags, with the category carried ONCE per group
   * instead of once per line). `lines` stays for callers that want a flat list.
   */
  readonly groups: readonly MemoryGroup[]
  /** Identity of the injected pool set: a change forces a HARD baseline rebuild. */
  readonly digest: string
  /** The m[1] additions: rows above the watermark. */
  readonly newRows: readonly MemoryRow[]
  readonly newLines: readonly string[]
  /**
   * The same m[1] additions grouped by category, for the upstream
   * `<new-memories>` render: `<CATEGORY>` runs containing bare `#id: content`
   * lines. `newLines` stays for flat fallback callers and diagnostics.
   */
  readonly newGroups: readonly MemoryGroup[]
  /** Highest memory id visible to this project (and its domain peers). */
  readonly currentMaxMemoryId: number
  /**
   * B1/A1: every currently-visible row id (pre-budget) — MC's
   * `eligibleMemoryIds`, the authority for `<memory-updates>` forced rows.
   */
  readonly eligibleIds: readonly number[]
  /** The visible rows themselves (pre-budget), for forced-line rendering. */
  readonly eligibleRows: readonly MemoryRow[]
  /**
   * Overflow rows from the m[0] pool that did NOT fit the `<project-memory>`
   * budget (upstream `muralOverflowMemories`). Ordered by category -> importance
   * DESC -> id ASC so `<mural>` renders recall cues for non-injected memories
   * rather than repeating rows already shown in full above.
   */
  readonly overflowRows?: readonly MemoryRow[]
  /** The identity the recall resolved (recorded in the activity journal). */
  readonly identity?: string
  /** The domains that contributed shared rows, when any are active. */
  readonly domains?: string
  /** Member identities whose shared rows were considered. */
  readonly members?: readonly string[]
}

export interface MemoryBridge {
  readonly dbPath: string
  recall(request: MemoryRecallRequest): MemoryRecallResult | undefined
  /**
   * The identity/domain expansion the search lane shares with recall: one
   * resolution for `git:`/`dir:`/directory specs, the domain member list
   * and its normalized category allowlist (memory-search.ts consumes this).
   */
  searchSpace(project?: string): {
    /** First resolved candidate — the own identity (§3.1). */
    readonly identity: string
    readonly ownIdentities: readonly string[]
    readonly foreignIdentities: readonly string[]
    readonly members: readonly string[]
    readonly domains?: string
    readonly shareCategories?: readonly string[]
  } | undefined
  /**
   * Read one memory by id under the SAME visibility rule as search.
   *
   * Upstream's `get` is documented as "fetch by id (ids: 1–20), readable in every status",
   * and its SQL spells the pair out (`workspace_union_memory_visibility_filter_for_column`):
   *
   *   "Own rows keep the get-action's broad visibility. Foreign rows must satisfy the
   *    complete canonical predicate even when the caller requests a specific id."
   *
   * This adapter answered `No memory N in this project` for any row whose `project_path`
   * differed from the caller's — while showing that same row to that same caller through
   * `<project-memory>`, the mural and `ctx_search` (all three go through the domain union).
   * An id handed to the agent by our own injected block could not be read back.
   */
  getVisibleMemory(project: string | undefined, id: number): {
    readonly id: number
    readonly category: string
    readonly content: string
    readonly importance: number | null
    readonly projectPath: string
  } | undefined
  /**
   * The additive watermark for a project (its own rows plus its domain
   * peers'). Frozen at every HARD rebuild so later writes land in m[1].
   */
  maxMemoryId(project?: string): number
  /**
   * Read the non-additive change lane: `memory_mutation_log` rows above a
   * per-session cursor, coalesced one-per-target and ordered by `id`.
   * READ-ONLY: the shared database is opened `readOnly`, and nothing here
   * writes to it (the adapter never owns Magic Context's storage).
   */
  mutations(request: MemoryMutationRequest): MemoryMutationResult | undefined
  /**
   * `MAX(memory_mutation_log.id)` for the project (and its domain peers) —
   * the value a HARD rebuild freezes as `maxMemoryMutationId`.
   */
  maxMemoryMutationId(project?: string): number
  /**
   * The `project_state.project_memory_epoch` fingerprint the baseline was
   * built against. Any change means an external writer moved the epoch, so
   * the m[0] snapshot and the mutation cursor must be rebuilt, not reused.
   */
  projectMemoryEpochFingerprint(project?: string): string
  /**
   * WP8: the user profile (`user_memories`) — the one global lane that needs no
   * activation rule, because it is about the person, not about a project. Read
   * only; `undefined` when the store predates the table or the profile is empty.
   */
  profileRecall(request: ProfileRecallRequest): ProfileRecallResult | undefined
  /** The bridge's own health, for /ctx-status and the logs. */
  readonly status: {
    readonly ok: boolean
    readonly schemaVersion?: number
    readonly detail?: string
  }
  close(): void
}

/** One raw `memory_mutation_log` row (contract §6.1). */
export interface MemoryMutationRow {
  /** `memory_mutation_log.id` — AUTOINCREMENT, globally monotonic (§0.11). */
  readonly id: number
  readonly projectPath: string
  readonly mutationType: MemoryMutationType
  readonly targetMemoryId: number
  readonly supersededById?: number
  readonly category?: string
  readonly newContent?: string
  readonly queuedAt: number
}

export interface MemoryMutationRequest {
  /** Identity (`git:<sha>` / `dir:<hash>`) or a directory to match loosely. */
  readonly project?: string
  /** Domain-shared identities (defaults to the active domains' membership). */
  readonly domainProjects?: readonly string[]
  readonly shareCategories?: readonly string[]
  /** The persisted per-session cursor: read rows with `id > afterId`. */
  readonly afterId: number
  readonly limit?: number
  readonly now: number
}

export interface MemoryMutationResult {
  /** Coalesced, ordered (`id` ASC), render-ready change lines. */
  readonly updates: readonly MemoryUpdateLine[]
  /** The raw coalesced rows behind {@link updates} (journal/diagnostics). */
  readonly rows: readonly MemoryMutationRow[]
  /** Read cursor to persist for the next read: never moves backwards. */
  readonly cursor: number
  /** `MAX(id)` right now — what a HARD rebuild freezes (§7.5). */
  readonly currentCursor: number
  /** Epoch fingerprint over the project and its domain peers. */
  readonly projectEpochFingerprint: string
  /** The project's own `project_memory_epoch` (journaling). */
  readonly projectEpoch: number
  /** True when the page hit the limit: more rows await the next read. */
  readonly hasMore: boolean
  readonly identity?: string
  readonly members?: readonly string[]
}

export interface MemoryBridgeLogger {
  info(message: string): void
  warn(message: string): void
}

/**
 * WP8: one active profile row. `user_memories` carries no category, no
 * shareable flag and no project — that absence IS the domain: the profile is
 * global to the person, which is why it needs no activation rule where `org`
 * and `machine` do.
 */
export interface ProfileRow {
  readonly id: number
  readonly content: string
  readonly promotedAt: number
  readonly updatedAt: number
}

export interface ProfileRecallRequest {
  readonly now: number
  /** m[0] budget for the profile block; the delta gets 25% of it. */
  readonly budgetTokens?: number
  /**
   * The frozen watermark. Rows with `id` above it are the in-session additions
   * and render in `<new-user-profile>`; `undefined` means "nothing frozen yet",
   * which puts the whole profile in m[0].
   */
  readonly maxId?: number
}

export interface ProfileRecallResult {
  readonly rows: readonly ProfileRow[]
  readonly lines: readonly string[]
  /**
   * `sha1(id:updated_at…)` over the pool the WATERMARK defines (every active
   * row at or below it) — not over the budget selection. The budget moves with
   * unrelated configuration, and a config change must not look like a data
   * change; the bytes that actually render are covered by the fold instead.
   */
  readonly digest: string
  /**
   * The same digest over EVERY active row: what a HARD fold freezes, because
   * the fold renders the whole profile and the next pass's pool is exactly the
   * full active set. Freezing {@link digest} there would rebuild a second time.
   */
  readonly foldDigest: string
  readonly newRows: readonly ProfileRow[]
  readonly newLines: readonly string[]
  /** `MAX(id)` over the ACTIVE rows: what a HARD rebuild freezes. */
  readonly currentMaxId: number
}

/** Default m[0] budget for `<user-profile>` (Magic Context's own number). */
export const PROFILE_M0_BUDGET_TOKENS = 4000

interface MemoryBridgeOptions {
  readonly dbPath?: string
  readonly logger: MemoryBridgeLogger
  /**
   * WP3 — the ONE activation source for global domains. Supplied by the
   * composition root from the adapter's own store; when absent (tests,
   * embedded use) the bridge resolves NO peers — cross-project sharing is
   * exclusively domain-driven since the 2026-10-13 corpus cutover.
   *
   * Every consumer — recall, the visibility watermark, the search space, the
   * mutation lane and the epoch fingerprint — resolves peers through the same
   * call. Two different answers is the phantom-`<new-memories>` failure: rows
   * the session cannot see still advance its watermark, and later visible rows
   * land below it and are swallowed silently.
   */
  readonly domainResolver?: (identity: string) => readonly ActivePeerDomain[] | undefined
}

/** One activated global domain, as the bridge needs it. */
export interface ActivePeerDomain {
  /** The domain's own identity (its `domain_id`). */
  readonly identity: string
  /**
   * The SIBLING PROJECTS whose `shareable = 1` rows are visible through it.
   *
   * This is the field the reader must use. Upstream filters
   * `project_path IN (SELECT project_path FROM workspace_members ...)` — the
   * members' own rows, never a copy. Absent keeps the old single-identity
   * behaviour for callers that predate membership.
   */
  readonly members?: readonly string[]
  /** The allowlist those rows are filtered by (contract convention). */
  readonly shareCategories: readonly string[]
  /** `user` | `org` | `machine` — for journaling and telemetry. */
  readonly kind?: string
}

interface MemoryTableRow {
  id: number
  project_path: string
  category: string | null
  content: string
  importance: number | null
  shareable: number | null
  status: string
  expires_at: number | null
  updated_at: number
  last_seen_at: number | null
  verified_at: number | null
  seen_count: number | null
  retrieval_count: number | null
}

const SELECT_COLUMNS = 'id, project_path, category, content, importance, shareable, status, expires_at, updated_at, '
  + 'last_seen_at, verified_at, seen_count, retrieval_count'

/** Magic Context's normalized-hash whitespace set, for stable digests only. */
export function normalizeMemoryContent(content: string): string {
  return content.toLowerCase().replace(/\s+/g, ' ').trim()
}

/**
 * Directory identity, byte-for-byte compatible with Magic Context's
 * `directoryFallback` (`project-identity.ts`): MD5 of `path.resolve(directory)`
 * truncated to 12 hex characters.
 *
 * Do NOT normalize separators here: Magic Context hashes the resolved path
 * verbatim, so on Windows the digest contains the backslashes. A
 * forward-slash canonicalisation silently orphans every memory of a non-git
 * project (measured: `dir:1afbff92eb86` vs a wrong `dir:931289036571` for the
 * same directory).
 */
export function directoryIdentity(directory: string): string {
  const canonical = resolve(directory)
  return `dir:${createHash('md5').update(canonical, 'utf8').digest('hex').slice(0, 12)}`
}

/** Cache of git identities, since a directory's root commit cannot change. */
const gitIdentityCache = new Map<string, string | undefined>()

/**
 * `git:<root commit sha>` for a directory inside a git repository, matching
 * Magic Context's primary identity. Best effort by design: a missing git, a
 * non-repository, or an empty history yields undefined and the caller falls
 * back to {@link directoryIdentity}. Magic Context itself retries git with a
 * cooldown; the adapter instead caches the verdict for the process lifetime.
 */
export function gitProjectIdentity(directory: string, timeoutMs = 3_000): string | undefined {
  const key = resolve(directory)
  const cached = gitIdentityCache.get(key)
  if (cached !== undefined || gitIdentityCache.has(key)) return cached
  let identity: string | undefined
  try {
    const result = spawnSync('git', ['rev-list', '--max-parents=0', 'HEAD'], {
      cwd: key,
      encoding: 'utf8',
      timeout: timeoutMs,
      windowsHide: true,
    })
    // Multi-root histories: pick the lexicographically smallest root sha so the
    // identity is a pure function of the root-commit set (MC project-identity.ts).
    const first = result.status === 0
      ? (result.stdout ?? '').split('\n').map(line => line.trim().slice(0, 64)).filter(line => /^[0-9a-f]{7,64}$/.test(line)).sort()[0]
      : undefined
    identity = first === undefined ? undefined : `git:${first}`
  } catch {
    identity = undefined
  }
  gitIdentityCache.set(key, identity)
  return identity
}

/** The identity Magic Context would use for a directory: git when possible. */
/**
 * Whether a string is a project identity an agent-written memory may target.
 *
 * Two prefixes are minted here: `dir:<12 hex>` (see {@link directoryIdentity})
 * and `git:<root commit sha>` (see {@link gitProjectIdentity}). What this
 * predicate must reject is not a malformed hash but a DOMAIN — `dir:global:<kind>`
 * is a domain identity, and writing to it directly is what P1-10 was about. The
 * hash shape is left unchecked on purpose: a legacy or renamed identity must
 * still be writable, and the domains are the only strings that are privileged.
 *
 * The distinction is a trust boundary, not a naming convention. A domain row is
 * only ever created by `promote` → `publishDomainMemory`, which adds the
 * shareability evaluation, the approval card and the per-domain cap. The
 * `ctx_memory` write path accepted any `dir:`/`git:` prefix and passed it
 * straight through, so `project="dir:global:org"` wrote into the org domain and
 * skipped all three (code analysis 2026-11-17, P1-10).
 *
 * Reads deliberately do NOT use this: recall is scoped BY domain identity, and
 * refusing to read `dir:global:machine` would hide exactly the rows the feature
 * exists to surface.
 */
export function isProjectIdentity(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0) return false
  if (!value.startsWith('dir:') && !value.startsWith('git:')) return false
  // `dir:global:<kind>` / `git:global:<kind>` are domains (domains.ts:85). This is
  // the same test `global-domains.ts:220` uses to decide a row belongs to a
  // domain rather than to a project, kept identical on purpose: a second,
  // differently-spelled rule is how the two would drift apart.
  return !value.startsWith('dir:global:') && !value.startsWith('git:global:')
}

export function resolveProjectIdentity(directory: string): string {
  return gitProjectIdentity(directory) ?? directoryIdentity(directory)
}

/** The one identity normalizer: `git:`/`dir:` identities pass through, any
 * other string resolves as a directory. Every caller (session scope, the
 * `ctx_memory` `project` argument, recall scoping) shares this spelling. */
export function resolveIdentitySpec(spec: string): string | undefined {
  if (spec.startsWith('git:') || spec.startsWith('dir:')) return spec
  return resolveProjectIdentity(spec)
}

function identityCandidates(project: string | undefined): string[] {
  if (project === undefined || project.length === 0) return []
  if (project.startsWith('git:') || project.startsWith('dir:')) return [project]
  // A directory: resolve it the way Magic Context would (git root commit, then
  // the dir hash), and keep the raw normalized path as a legacy candidate for
  // rows written before identities replaced paths.
  const primary = resolveProjectIdentity(project)
  const legacy = normalize(project).replace(/\\/g, '/')
  return primary === legacy ? [primary] : [primary, legacy]
}

/**
 * Upstream's priority order (`trimMemoriesToBudget`, inject-compartments.ts:369):
 *
 *   1. permanent first
 *   2. utility tier — RETRIEVED beats CONSTRAINT WORDING beats the rest
 *   3. seen count, descending
 *   4. shorter content first (more memories fit the budget)
 *   5. id, so the order is total and cache-stable
 *
 * The authored `importance` score is deliberately NOT in this list. It is a
 * model's guess made once at authoring time; a retrieval count is evidence from
 * use. Ranking by importance meant a memory the agent kept reaching for could
 * lose its slot to one that merely sounded important.
 */
function comparePriority(left: MemoryRow, right: MemoryRow): number {
  return compareMemoryPriority(left, right)
}

function categoryRank(category: string): number {
  return memoryCategoryOrder(category)
}

/**
 * The historian's `<project-memory>` block (upstream `renderHistorianMemoryBlock`,
 * inject-compartments.ts:301).
 *
 * Deliberately DIFFERENT from the agent-facing block: category-grouped
 * `- <fact>` lines with NO memory ids, ordered by category priority, and
 * categories outside the priority list are not rendered at all.
 *
 * Why no ids: the historian reads this block only for content-based dedup
 * ("scan the existing facts and skip anything that overlaps") and for
 * contradiction reporting. It never addresses a memory by id — the ids on the
 * m[0] wire exist for `<memory-updates>` corrections, which the historian has no
 * part in. Both lanes emit their own exact form on purpose.
 */
export function renderHistorianMemoryBlock(rows: readonly MemoryRow[]): string {
  if (rows.length === 0) return ''
  const byCategory = new Map<string, MemoryRow[]>()
  for (const row of rows) {
    const category = row.category || ''
    const existing = byCategory.get(category)
    if (existing === undefined) byCategory.set(category, [row])
    else existing.push(row)
  }
  const body: string[] = []
  for (const category of MEMORY_CATEGORY_PRIORITY) {
    const group = byCategory.get(category)
    if (group === undefined || group.length === 0) continue
    body.push(`<${category}>`, ...group.map(row => `- ${row.content.replace(/\s+/g, ' ').trim()}`), `</${category}>`)
  }
  if (body.length === 0) return ''
  return ['<project-memory>', ...body, '</project-memory>'].join('\n')
}

/**
 * Group rendered memory lines by category, preserving arrival order (the caller
 * already sorted by category priority, so a group is contiguous).
 *
 * Upstream `renderMemoryBlockV2` (inject-compartments.ts:2418) emits
 * `<CATEGORY> ... </CATEGORY>` around each run and renders the bare
 * `#<id>: <content>` inside, so the category appears ONCE per group rather than
 * on every line. `lines` stays for flat-list callers (`<project-memories>` /
 * `<new-memories>`).
 */
export function groupMemoryLines(rows: readonly MemoryRow[]): MemoryGroup[] {
  const groups: Array<{ category: string; lines: string[] }> = []
  for (const row of rows) {
    const category = row.category || 'MEMORY'
    const line = renderGroupedMemoryLine(row)
    const last = groups[groups.length - 1]
    if (last !== undefined && last.category === category) last.lines.push(line)
    else groups.push({ category, lines: [line] })
  }
  return groups
}

/**
 * Render one memory as a grouped `<project-memory>` line: `#<id>: <content>`.
 *
 * The enclosing `<CATEGORY>...</CATEGORY>` tag already names the category, so
 * repeating `[CATEGORY]` on every line wastes budget and contradicts the prompt
 * guidance ("as `#id: fact` lines"). Flat-list callers continue to use
 * {@link renderMemoryLine}.
 */
export function renderGroupedMemoryLine(row: MemoryRow): string {
  return `#${String(row.id)}: ${row.content.replace(/\s+/g, ' ').trim()}`
}

/**
 * Render one memory as a baseline line.
 *
 * The `#<id>` is NOT decoration: `<memory-updates>` addresses corrections by id
 * (`<superseded id="12" by="14"/>`), and upstream's line format carries it for
 * exactly that reason ("ids exist on the m0/m1 wire so the corrections block can
 * point at a row the model has seen"). Without it every correction pointed at a
 * number the model never saw.
 *
 * Upstream `renderMemoryLineV2` (inject-compartments.ts:2327) renders
 * `#<id>: <content>` and gets the category from the surrounding group. This
 * adapter still renders a flat list, so the category stays on the line — the
 * grouping is a separate change (it needs a structured payload, not a string).
 */
export function renderMemoryLine(row: MemoryRow): string {
  const badge = row.permanent ? ' (permanent)' : ''
  return `- #${String(row.id)} [${row.category || 'MEMORY'}]${badge}: ${row.content.replace(/\s+/g, ' ').trim()}`
}

/** Render one profile row as a baseline line. */
export function renderProfileLine(row: ProfileRow): string {
  return `- ${row.content.replace(/\s+/g, ' ').trim()}`
}

/**
 * Open the shared memory database read-only. Any incompatibility (missing
 * file, unknown schema version, missing table) disables recall with a loud
 * warning — never an exception into the turn, never a write.
 */
export function openMemoryBridge(options: MemoryBridgeOptions): MemoryBridge {
  const dbPath = options.dbPath ?? defaultMemoryDbPath()
  const unavailable = (detail: string): MemoryBridge => {
    options.logger.warn(`magic-context memory bridge disabled: ${detail} (${dbPath})`)
    return {
      dbPath,
      status: { ok: false, detail },
      recall: () => undefined,
      // No space resolution without a store: recall is off, and so is every
      // domain-scoped read that would have used this.
      searchSpace: () => undefined,
      getVisibleMemory: () => undefined,
      maxMemoryId: () => 0,
      mutations: () => undefined,
      maxMemoryMutationId: () => 0,
      projectMemoryEpochFingerprint: () => '',
      profileRecall: () => undefined,
      close: () => undefined,
    }
  }
  if (!existsSync(dbPath)) return unavailable('database not found')

  let db: DatabaseSync
  try {
    db = new DatabaseSync(dbPath, { readOnly: true })
  } catch (error) {
    return unavailable(`cannot open (${errText(error)})`)
  }

  try {
    const versionRow = db.prepare(
      'SELECT MAX(version) AS version FROM schema_migrations WHERE version < 10000',
    ).get() as { version: number | null } | undefined
    const schemaVersion = versionRow?.version ?? undefined
    if (schemaVersion === undefined || schemaVersion === null) {
      db.close()
      return unavailable('schema_migrations carries no recognized version')
    }
    if (schemaVersion > MEMORY_SCHEMA_MAX_VERSION) {
      db.close()
      return unavailable(
        `schema v${String(schemaVersion)} is newer than the adapter understands (v${String(MEMORY_SCHEMA_MAX_VERSION)})`,
      )
    }
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memories'").get()
    if (table === undefined) {
      db.close()
      return unavailable('memories table missing')
    }
    const columns = new Set(
      (db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map(row => row.name),
    )
    for (const required of ['id', 'project_path', 'category', 'content', 'status', 'updated_at']) {
      if (!columns.has(required)) {
        db.close()
        return unavailable(`memories.${required} missing (older schema than expected)`)
      }
    }

    const selfStatement = db.prepare(
      `SELECT ${SELECT_COLUMNS} FROM memories
       WHERE project_path = ?
         AND status IN ('active','permanent')
         AND (expires_at IS NULL OR expires_at > ?)`,
    )
    const foreignStatement = db.prepare(
      `SELECT ${SELECT_COLUMNS} FROM memories
       WHERE project_path = ?
         AND status IN ('active','permanent')
         AND (expires_at IS NULL OR expires_at > ?)
         AND shareable = 1
         AND scope IN ('project','ecosystem','universe')`,
    )

    // B1: the watermark is the VISIBILITY-qualified max — expired/archived
    // rows and non-shared peer rows must never force a HARD rebuild when they
    // land above it (MC freezes the max over the visible pool, not the table).
    const maxIdStatement = db.prepare(
      `SELECT MAX(id) AS id FROM memories WHERE project_path = ?`
      + ` AND status IN ('active','permanent') AND (expires_at IS NULL OR expires_at > ?)`,
    )

    /** WP3: THE activation function (see MemoryBridgeOptions.domainResolver). */
    const peersFor = (identities: readonly string[]): {
      domains?: string
      members: string[]
      shareCategories?: string[]
      peers: readonly ActivePeerDomain[]
    } => {
      const resolve = options.domainResolver
      if (resolve === undefined) return { members: [], peers: [] }
      const domains: ActivePeerDomain[] = []
      let answered = false
      for (const identity of identities) {
        const answer = resolve(identity)
        if (answer === undefined) continue
        answered = true
        for (const domain of answer) {
          if (!domains.some(existing => existing.identity === domain.identity)) domains.push(domain)
        }
      }
      // No domain has this identity yet: no peers. The old fallback to the
      // shared store's `workspaces` membership died with the 2026-10-13
      // corpus cutover — the own corpus carries no workspace tables, and
      // cross-project sharing is exclusively domain-driven.
      if (!answered) return { members: [], peers: [] }
      // The MEMBERS' paths, not the domain's own. Reading the domain path was
      // the copy model: rows had to be physically moved there first. Upstream
      // reads the sibling projects' rows directly (`workspace_members`), and so
      // does this now — `domain_members` is the same table under another name.
      const members = domains
        .flatMap(domain => domain.members === undefined ? [domain.identity] : domain.members)
        .filter(identity => !identities.includes(identity))
      if (members.length === 0) return { members: [], peers: [] }
      // The SQL filter is a single `category IN (...)`, so the effective
      // allowlist is the union of the activated domains'. That cannot widen what
      // a domain is allowed to share because publishing pre-checks the category
      // against ITS OWN allowlist (core/global-domains).
      const categories = [...new Set(domains.flatMap(domain => [...domain.shareCategories]))]
        .sort((left, right) => left.localeCompare(right))
      return {
        domains: domains.map(domain => domain.identity).join('+'),
        members,
        shareCategories: categories,
        peers: domains,
      }
    }

    // WP8: the user profile. `user_memories` is optional (older contracts lack
    // it) and its stamp columns are probed rather than assumed, so a schema
    // drift degrades to "no profile" instead of taking the recall path down.
    let profileStatement: ReturnType<typeof db.prepare> | undefined
    if (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'user_memories'").get() !== undefined) {
      const profileColumns = new Set(
        (db.prepare('PRAGMA table_info(user_memories)').all() as Array<{ name: string }>).map(row => row.name),
      )
      if (profileColumns.has('id') && profileColumns.has('content') && profileColumns.has('status')) {
        const promoted = profileColumns.has('promoted_at')
          ? 'promoted_at'
          : profileColumns.has('created_at') ? 'created_at' : 'id'
        const updated = profileColumns.has('updated_at') ? 'updated_at' : promoted
        profileStatement = db.prepare(
          'SELECT id, content, ' + promoted + ' AS promoted_at, ' + updated + ' AS updated_at '
            + "FROM user_memories WHERE status = 'active' ORDER BY " + promoted + ' ASC, id ASC',
        )
      }
    }

    const toRow = (row: MemoryTableRow): MemoryRow => ({      id: row.id,
      projectPath: row.project_path,
      category: row.category ?? '',
      content: row.content,
      ...row.importance === null ? {} : { importance: row.importance },
      shareable: row.shareable === 1,
      permanent: row.status === 'permanent',
      updatedAt: row.updated_at,
      lastSeenAt: row.last_seen_at ?? row.updated_at,
      ...row.seen_count === null ? {} : { seenCount: row.seen_count },
      ...row.retrieval_count === null ? {} : { retrievalCount: row.retrieval_count },
      ...row.verified_at === null ? {} : { verifiedAt: row.verified_at },
    })

    const maxFor = (identities: readonly string[], now: number): number => {
      let highest = 0
      for (const identity of identities) {
        const row = maxIdStatement.get(identity, now) as { id: number | null } | undefined
        if (row?.id != null && row.id > highest) highest = row.id
      }
      return highest
    }

    /** B1: the peer-side max carries the share filter (shareable + scope +
     *  category allowlist) — a hidden peer row above the watermark is not
     *  "visible", so freezing it would only produce a phantom m[1] line. */
    const maxForeignId = (
      peerIdentities: readonly string[],
      categories: readonly string[],
      now: number,
    ): number => {
      if (peerIdentities.length === 0 || categories.length === 0) return 0
      const placeholders = peerIdentities.map(() => '?').join(', ')
      const categoryPlaceholders = categories.map(() => '?').join(', ')
      const row = db.prepare(
        `SELECT MAX(id) AS id FROM memories WHERE project_path IN (${placeholders})`
        + ` AND status IN ('active','permanent') AND (expires_at IS NULL OR expires_at > ?)`
        + ` AND shareable = 1 AND scope IN ('project','ecosystem','universe')`
        + ` AND category IN (${categoryPlaceholders})`,
      ).get(...peerIdentities, now, ...categories) as { id: number | null } | undefined
      return row?.id ?? 0
    }

    /** The watermark max over the visible pool: own rows (eligible) plus peer
     *  rows (eligible AND shared). */
    const maxVisibleId = (
      ownIdentities: readonly string[],
      peerIdentities: readonly string[],
      categories: readonly string[],
      now: number,
    ): number => Math.max(maxFor(ownIdentities, now), maxForeignId(peerIdentities, categories, now))

    // ── The non-additive change lane (`memory_mutation_log`, contract §6) ────
    // Everything below is strictly read-only. Both tables are probed, because
    // an older schema (or a synthetic fixture) may lack them: a missing table
    // means "no deltas", never a failure. The same applies to the optional
    // `memories` columns — the lane must never take the recall path down.
    const memoryColumnNames = new Set(
      (db.prepare('PRAGMA table_info(memories)').all() as Array<{ name: string }>).map(row => row.name),
    )
    const memoryColumn = (name: string): string => memoryColumnNames.has(name) ? name : `NULL AS ${name}`
    let hasMutationLog = false
    let mutationStatement: ReturnType<typeof db.prepare> | undefined
    let mutationMaxStatement: ReturnType<typeof db.prepare> | undefined
    let epochStatement: ReturnType<typeof db.prepare> | undefined
    let mutationMemoryStatement: ReturnType<typeof db.prepare> | undefined
    try {
      hasMutationLog = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'memory_mutation_log'",
      ).get() !== undefined
      const hasProjectState = db.prepare(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'project_state'",
      ).get() !== undefined
      const MUTATION_COLUMNS =
        'id, project_path, mutation_type, target_memory_id, superseded_by_id, category, new_content, queued_at'
      mutationStatement = hasMutationLog
        ? db.prepare(
          `SELECT ${MUTATION_COLUMNS} FROM memory_mutation_log
            WHERE project_path = ? AND id > ? ORDER BY id ASC LIMIT ?`,
        )
        : undefined
      mutationMaxStatement = hasMutationLog
        ? db.prepare('SELECT MAX(id) AS id FROM memory_mutation_log WHERE project_path = ?')
        : undefined
      epochStatement = hasProjectState
        ? db.prepare('SELECT project_memory_epoch AS epoch FROM project_state WHERE project_path = ?')
        : undefined
      // The mutation payload is resolved against the *live* memory row: MC
      // re-reads the target for `update` (a later write is the truth) and walks
      // `superseded_by_memory_id` to the terminal replacement (§6.3-§6.4).
      mutationMemoryStatement = db.prepare(
        `SELECT id, project_path, category, content, ${memoryColumn('scope')}, ${memoryColumn('shareable')}, `
          + `status, ${memoryColumn('expires_at')}, ${memoryColumn('superseded_by_memory_id')} `
          + 'FROM memories WHERE id = ?',
      )
    } catch (error) {
      mutationStatement = undefined
      mutationMaxStatement = undefined
      epochStatement = undefined
      mutationMemoryStatement = undefined
      options.logger.warn(
        'magic-context memory mutation lane disabled: '
          + `${errText(error)} (${dbPath})`,
      )
    }
    interface MutationMemoryRow {
      id: number; project_path: string; category: string | null; content: string
      scope: string | null; shareable: number | null; status: string
      expires_at: number | null; superseded_by_memory_id: number | null
    }

    const epochOf = (identity: string): number => {
      if (epochStatement === undefined) return 0
      const row = epochStatement.get(identity) as { epoch: number | null } | undefined
      return row?.epoch ?? 0
    }
    /**
     * The epoch identity of a baseline. A bare epoch integer is not enough:
     * domain membership changes move the epoch of a *peer*, and MC compares
     * a fingerprint that hashes every member's epoch (`workspaces.ts:312-334`).
     */
    const epochFingerprint = (identities: readonly string[]): string => {
      const pairs = [...new Set(identities)].sort().map(identity => `${identity}:${String(epochOf(identity))}`)
      return createHash('sha1').update(pairs.join('|')).digest('hex').slice(0, 16)
    }

    const maxMutationFor = (identities: readonly string[]): number => {
      if (mutationMaxStatement === undefined) return 0
      let highest = 0
      for (const identity of identities) {
        const row = mutationMaxStatement.get(identity) as { id: number | null } | undefined
        if (row?.id != null && row.id > highest) highest = row.id
      }
      return highest
    }

    /**
     * MC's `coalesceMutations` (`storage-memory-mutation-log.ts:144-229`): one
     * row per target memory, and a terminal state beats a later non-terminal
     * one so an `update` queued after an `archive`/`delete`/`superseded`
     * cannot resurrect the memory. Input arrives oldest-first.
     */
    const coalesceMutations = (rows: readonly MemoryMutationRow[]): MemoryMutationRow[] => {
      const byTarget = new Map<number, MemoryMutationRow>()
      for (const row of rows) {
        const selected = byTarget.get(row.targetMemoryId)
        if (selected === undefined) {
          byTarget.set(row.targetMemoryId, row)
          continue
        }
        if (TERMINAL_MUTATION_TYPES.has(selected.mutationType)
          && !TERMINAL_MUTATION_TYPES.has(row.mutationType)) continue
        byTarget.set(row.targetMemoryId, row)
      }
      return [...byTarget.values()].sort((left, right) => left.id - right.id)
    }

    const eligibleRow = (row: MutationMemoryRow, now: number): boolean =>
      (row.status === 'active' || row.status === 'permanent')
      && (row.expires_at === null || row.expires_at > now)

    /** Own rows are always ours; a peer's row only while it is shared here. */
    const visibleRow = (
      row: MutationMemoryRow,
      identities: readonly string[],
      shared: ReadonlySet<string>,
    ): boolean => identities.includes(row.project_path)
      || (row.shareable === 1
        && row.scope !== null
        && ['project', 'ecosystem', 'universe'].includes(row.scope)
        && row.category !== null
        && shared.has(row.category))

    /**
     * Walk `superseded_by_memory_id` to the terminal replacement (§6.3 step 4),
     * bounded by MC's depth cap. Returns undefined when the chain is broken,
     * cyclic, too deep, or the replacement is not currently eligible/visible —
     * the caller then degrades `<superseded .../>` to `<removed .../>`.
     */
    const resolveReplacement = (
      startId: number | undefined,
      identities: readonly string[],
      shared: ReadonlySet<string>,
      now: number,
    ): MutationMemoryRow | undefined => {
      let current = startId
      const visited = new Set<number>()
      for (let depth = 0; depth < MAX_MEMORY_REPLACEMENT_DEPTH; depth += 1) {
        if (current === undefined || visited.has(current) || mutationMemoryStatement === undefined) return undefined
        visited.add(current)
        const row = mutationMemoryStatement.get(current) as MutationMemoryRow | undefined
        if (row === undefined) return undefined
        if (!eligibleRow(row, now) || !visibleRow(row, identities, shared)) return undefined
        const next = row.superseded_by_memory_id
        if (next === null || next === undefined) return row
        current = next
      }
      return undefined
    }

    const toMutationRow = (raw: {
      id: number; project_path: string; mutation_type: string; target_memory_id: number
      superseded_by_id: number | null; category: string | null; new_content: string | null; queued_at: number
    }): MemoryMutationRow => ({
      id: raw.id,
      projectPath: raw.project_path,
      mutationType: raw.mutation_type as MemoryMutationType,
      targetMemoryId: raw.target_memory_id,
      ...raw.superseded_by_id === null ? {} : { supersededById: raw.superseded_by_id },
      ...raw.category === null ? {} : { category: raw.category },
      ...raw.new_content === null ? {} : { newContent: raw.new_content },
      queuedAt: raw.queued_at,
    })

    /** Fold a coalesced row into the value object `<memory-updates>` renders. */
    const toUpdateLine = (
      row: MemoryMutationRow,
      identities: readonly string[],
      shared: ReadonlySet<string>,
      now: number,
    ): MemoryUpdateLine | undefined => {
      const target = mutationMemoryStatement?.get(row.targetMemoryId) as MutationMemoryRow | undefined
      const realCategory = row.category !== undefined && row.category.length > 0
        && row.category !== MEMORY_VISIBILITY_SENTINEL
        ? row.category
        : target?.category ?? undefined
      // A peer's change is only rendered when its category is shared with us.
      if (!identities.includes(row.projectPath)
        && !(realCategory !== undefined && shared.has(realCategory))) return undefined
      const base = {
        id: row.id,
        targetMemoryId: row.targetMemoryId,
        mutationType: row.mutationType,
        ...realCategory === undefined ? {} : { category: realCategory },
      }
      if (row.mutationType === 'superseded') {
        const replacement = resolveReplacement(row.supersededById, identities, shared, now)
        return {
          ...base,
          ...row.supersededById === undefined ? {} : { supersededById: row.supersededById },
          replacementResolvable: replacement !== undefined,
        }
      }
      if (row.mutationType !== 'update') return base
      // MC re-reads the live row for the update payload; `new_content` is the
      // queued snapshot and the fallback when the row is already gone.
      const content = target?.content ?? row.newContent
      if (content === undefined || content.length === 0) return base
      return { ...base, content }
    }

    const readMutations = (request: MemoryMutationRequest): MemoryMutationResult | undefined => {
      try {
        const identities = identityCandidates(request.project)
        const auto = peersFor(identities)
        const peers = request.domainProjects ?? auto.members
        const peerIdentities = peers.flatMap(candidate => identityCandidates(candidate))
        const allIdentities = [...identities, ...peerIdentities]
        const shared = new Set(request.shareCategories ?? auto.shareCategories ?? DEFAULT_SHARE_CATEGORIES)
        const limit = Math.max(1, Math.floor(request.limit ?? DEFAULT_MUTATION_PAGE_LIMIT))
        const fingerprint = epochFingerprint(allIdentities)

        const raw: MemoryMutationRow[] = []
        const seenIds = new Set<number>()
        for (const identity of allIdentities) {
          if (mutationStatement === undefined) break
          // `limit + 1` so a truncated page is detectable rather than guessed.
          const page = mutationStatement.all(identity, request.afterId, limit + 1) as unknown as Array<{
            id: number; project_path: string; mutation_type: string; target_memory_id: number
            superseded_by_id: number | null; category: string | null; new_content: string | null; queued_at: number
          }>
          for (const item of page) {
            if (seenIds.has(item.id)) continue
            seenIds.add(item.id)
            raw.push(toMutationRow(item))
          }
        }
        const ordered = raw.sort((left, right) => left.id - right.id)
        const hasMore = ordered.length > limit
        const page = hasMore ? ordered.slice(0, limit) : ordered
        const cursor = page.length === 0
          ? request.afterId
          : Math.max(request.afterId, page[page.length - 1]!.id)
        const coalesced = coalesceMutations(page)
        const updates = coalesced
          .map(row => toUpdateLine(row, identities, shared, request.now))
          .filter((line): line is MemoryUpdateLine => line !== undefined)
        return {
          updates,
          rows: coalesced,
          cursor,
          currentCursor: maxMutationFor(allIdentities),
          projectEpochFingerprint: fingerprint,
          projectEpoch: identities[0] === undefined ? 0 : epochOf(identities[0]),
          hasMore,
          ...identities[0] === undefined ? {} : { identity: identities[0] },
          members: peers,
        }
      } catch (error) {
        options.logger.warn(
          `magic-context memory mutation read failed (continuing without deltas): `
            + `${errText(error)}`,
        )
        return undefined
      }
    }

    return {
      dbPath,
      status: { ok: true, schemaVersion },
      searchSpace: (project) => {
        try {
          const identities = identityCandidates(project)
          if (identities.length === 0) return undefined
          const auto = peersFor(identities)
          const foreignIdentities = auto.members.flatMap(candidate => identityCandidates(candidate))
          return {
            identity: identities[0]!,
            ownIdentities: identities,
            foreignIdentities,
            members: auto.members,
            ...auto.domains === undefined ? {} : { domains: auto.domains },
            ...auto.shareCategories === undefined ? {} : { shareCategories: auto.shareCategories },
          }
        } catch {
          return undefined
        }
      },
      getVisibleMemory: (project, id) => {
        if (!Number.isInteger(id) || id <= 0) return undefined
        try {
          const row = db.prepare(
            'SELECT id, project_path, category, content, importance, status, shareable, scope,'
            + ' expires_at FROM memories WHERE id = ?',
          ).get(id) as {
            id: number
            project_path: string
            category: string
            content: string
            importance: number | null
            status: string
            shareable: number | null
            scope: string | null
            expires_at: number | null
          } | undefined
          if (row === undefined) return undefined

          const own = identityCandidates(project)
          const visible = {
            id: row.id,
            category: row.category,
            content: row.content,
            importance: row.importance,
            projectPath: row.project_path,
          }
          // Own rows: every status, exactly as upstream ("readable in every status").
          if (own.includes(row.project_path)) return visible

          // Foreign rows: the complete canonical predicate, even for a single id —
          // `workspace_union_memory_visibility_filter_for_column` in upstream. Every
          // clause is load-bearing: an archived row is not readable from outside, and a
          // row whose category is outside the domain allowlist was never shared.
          const auto = peersFor(own)
          const foreign = auto.members.flatMap(candidate => identityCandidates(candidate))
          if (!foreign.includes(row.project_path)) return undefined
          const share = auto.shareCategories ?? []
          if (!share.includes(row.category)) return undefined
          if (row.status !== 'active' && row.status !== 'permanent') return undefined
          if (row.expires_at !== null && row.expires_at !== undefined && row.expires_at <= Date.now()) return undefined
          if ((row.shareable ?? 0) === 0) return undefined
          if (row.scope !== null && row.scope !== undefined
            && row.scope !== 'project' && row.scope !== 'ecosystem' && row.scope !== 'universe') return undefined
          return visible
        } catch {
          return undefined
        }
      },
      maxMemoryId: (project) => {
        try {
          const identities = identityCandidates(project)
          const auto = peersFor(identities)
          const peerIdentities = auto.members.flatMap(candidate => identityCandidates(candidate))
          return maxVisibleId(
            identities,
            peerIdentities,
            auto.shareCategories ?? DEFAULT_SHARE_CATEGORIES,
            Date.now(),
          )
        } catch {
          return 0
        }
      },
      maxMemoryMutationId: (project) => {
        try {
          const identities = identityCandidates(project)
          const peers = peersFor(identities).members.flatMap(candidate => identityCandidates(candidate))
          return maxMutationFor([...identities, ...peers])
        } catch {
          return 0
        }
      },
      projectMemoryEpochFingerprint: (project) => {
        try {
          const identities = identityCandidates(project)
          const peers = peersFor(identities).members.flatMap(candidate => identityCandidates(candidate))
          return epochFingerprint([...identities, ...peers])
        } catch {
          return ''
        }
      },
      mutations: readMutations,
      profileRecall: (request) => {
        try {
          if (profileStatement === undefined) return undefined
          const rows = (profileStatement.all() as unknown as Array<{
            id: number; content: string; promoted_at: number | null; updated_at: number | null
          }>).map(row => ({
            id: row.id,
            content: row.content,
            promotedAt: row.promoted_at ?? row.id,
            updatedAt: row.updated_at ?? row.promoted_at ?? row.id,
          }))
          if (rows.length === 0) return undefined
          const budget = request.budgetTokens ?? PROFILE_M0_BUDGET_TOKENS
          const watermark = request.maxId
          const pool = watermark === undefined ? rows : rows.filter(row => row.id <= watermark)
          const additions = watermark === undefined ? [] : rows.filter(row => row.id > watermark)
          const pick = (candidates: readonly ProfileRow[], tokens: number): ProfileRow[] => {
            const selected: ProfileRow[] = []
            let used = 0
            for (const row of candidates) {
              const cost = estimateTokens(renderProfileLine(row))
              // `continue`, not `break`: one expensive entry must not hide the
              // cheaper ones behind it (the same rule the memory picker keeps).
              if (used + cost > tokens) continue
              used += cost
              selected.push(row)
            }
            return selected
          }
          const selectedPool = pick(pool, budget)
          const selectedDelta = pick(additions, Math.max(1, Math.floor(budget * 0.25)))
          if (selectedPool.length === 0 && selectedDelta.length === 0 && rows.length === 0) return undefined
          const digestOf = (list: readonly ProfileRow[]): string =>
            createHash('sha1').update(list.map(row => `${String(row.id)}:${String(row.updatedAt)}`).join('|')).digest('hex')
          return {
            rows: selectedPool,
            lines: selectedPool.map(renderProfileLine),
            digest: digestOf(pool),
            foldDigest: digestOf(rows),
            newRows: selectedDelta,
            newLines: selectedDelta.map(renderProfileLine),
            currentMaxId: rows.reduce((max, row) => Math.max(max, row.id), 0),
          }
        } catch (error) {
          options.logger.warn(`magic-context profile read failed (continuing without it): ${errText(error)}`)
          return undefined
        }
      },
      recall: (request) => {
        try {
          // B3 (MC single_store_reads): one deferred read transaction so the
          // pool query, the max and the watermark observe ONE snapshot — a
          // concurrent writer between statements must not tear the digest.
          db.exec('BEGIN')
          try {
            const identities = identityCandidates(request.project)
            const auto = peersFor(identities)
            const rows: MemoryRow[] = []
            const seen = new Set<number>()
            for (const identity of identities) {
              for (const raw of selfStatement.all(identity, request.now) as unknown as MemoryTableRow[]) {
                const row = toRow(raw)
                if (!seen.has(row.id)) {
                  seen.add(row.id)
                  rows.push(row)
                }
              }
            }
            const shared = new Set(request.shareCategories ?? auto.shareCategories ?? DEFAULT_SHARE_CATEGORIES)
            const peers = request.domainProjects ?? auto.members
            const peerIdentities = peers.flatMap(candidate => identityCandidates(candidate))
            for (const identity of peerIdentities) {
              for (const raw of foreignStatement.all(identity, request.now) as unknown as MemoryTableRow[]) {
                const row = toRow(raw)
                if (seen.has(row.id)) continue
                if (identities.includes(row.projectPath)) continue
                if (!shared.has(row.category)) continue
                seen.add(row.id)
                rows.push(row)
              }
            }
            const context = {
              ...identities[0] === undefined ? {} : { identity: identities[0] },
              ...auto.domains === undefined ? {} : { domains: auto.domains },
              members: peers,
            }
            if (rows.length === 0) return undefined
          const needle = request.query?.trim().toLowerCase()
          const filtered = needle === undefined || needle.length === 0
            ? rows
            : rows.filter(row =>
              row.content.toLowerCase().includes(needle) || row.category.toLowerCase().includes(needle))
          if (filtered.length === 0) return undefined

          // S(t) decay scoring (schema v7): retired rows drop out of the
          // injection pool but stay in eligibleIds — searchable, and
          // `<memory-updates>` pointers for them stay resolvable. `scoreOf` is
          // consulted ONLY for the archive threshold, never for ordering.
          // Selection order stays `compareMemoryPriority`, and render order
          // stays MC's category order.
          const scoring = request.scoring
          const scoringActive = scoring !== undefined && scoring.config.enabled
          const retiredIds = new Set<number>()
          const scoreOf = (row: MemoryRow): number => {
            if (scoring === undefined) return 0
            const stat = scoring.statsById.get(row.id)
            return scoreMemory(
              {
                // An unscored row (historian fact, importance NULL) has no
                // calibrated value to decay. Upstream's S(t) default is the
                // neutral 50, and this is the ONE place 50 is honest: it is the
                // scoring fallback, not a stored score. Ranking still puts the
                // NULL row last via `compareMemoryPriority`.
                importance: row.importance ?? 50,
                category: row.category,
                hits: stat?.hits ?? 0,
                ...stat?.lastHitAt === undefined ? {} : { lastHitAt: stat.lastHitAt },
              },
              scoring.config,
              request.now,
            )
          }
          if (scoringActive && scoring !== undefined) {
            for (const row of filtered) {
              const stat = scoring.statsById.get(row.id)
              if (stat?.localArchived === true || scoreOf(row) < scoring.config.archiveThreshold) {
                retiredIds.add(row.id)
              }
            }
          }

          // The additive lane: rows above the stored watermark are in-session
          // additions and render in m[1], so they never disturb the m[0] pool
          // digest below (Magic Context's maxMemoryId contract).
          const watermark = request.maxMemoryId
          const pool = watermark === undefined ? filtered : filtered.filter(row => row.id <= watermark)
          const additions = watermark === undefined ? [] : filtered.filter(row => row.id > watermark)
          const pick = (
            candidates: readonly MemoryRow[],
            budgetTokens: number,
            grouped: boolean,
          ): MemoryRow[] => {
            // Selection order is `compareMemoryPriority`: permanent →
            // importance desc (NULL last) → max(lastSeenAt, verifiedAt) → id.
            // `scoreOf` above is consulted ONLY for the archive threshold,
            // never for ordering.
            const usable = scoringActive
              ? candidates.filter(row => !retiredIds.has(row.id))
              : candidates
            // Upstream `trimWorkspaceMemoriesToBudgetV2`: permanent first, then a
            // per-source floor, then everything else by priority (`continue`).
            // Budget accounting includes the wrapper, newline, and (for grouped
            // `<project-memory>`) first-seen `<CATEGORY>` open/close tag cost.
            const seenCategories = new Set<string>()
            return trimToBudgetBySource(
              usable,
              budgetTokens,
              row => row.projectPath,
              (row) => {
                if (!grouped) return estimateTokens(`${renderMemoryLine(row)}\n`)
                const category = row.category || 'MEMORY'
                const lineCost = estimateTokens(`${renderGroupedMemoryLine(row)}\n`)
                const tagCost = seenCategories.has(category)
                  ? 0
                  : estimateTokens(`<${category}>\n</${category}>\n`)
                return lineCost + tagCost
              },
              request.limit,
              {
                initialUsed: estimateTokens(grouped
                  ? '<project-memory>\n</project-memory>'
                  : '<new-memories>\n</new-memories>'),
                ...grouped
                  ? { onAdmit: (row: MemoryRow) => { seenCategories.add(row.category || 'MEMORY') } }
                  : {},
              },
            )
          }
          const poolSelected = pick(pool, request.budgetTokens, true)
          const selectedPoolIds = new Set(poolSelected.map(row => row.id))
          const usablePool = scoringActive
            ? pool.filter(row => !retiredIds.has(row.id))
            : pool
          const overflowRows = usablePool
            .filter(row => !selectedPoolIds.has(row.id))
            .sort((left, right) =>
              categoryRank(left.category) - categoryRank(right.category)
              || (left.category < right.category ? -1 : left.category > right.category ? 1 : 0)
              || (right.importance ?? -Infinity) - (left.importance ?? -Infinity)
              || left.id - right.id)
          // MC budgets the additions at 25% of the memory injection budget.
          const deltaSelected = pick(additions, Math.max(1, Math.floor(request.budgetTokens * 0.25)), false)
          if (poolSelected.length === 0 && deltaSelected.length === 0) return undefined
          // Upstream `memoryRenderOrder` (:1286): category priority, then the
          // category name for unknown ones, then id. `updatedAt` is deliberately
          // NOT a key — it changes on every touch, so the same set of memories
          // would render in a different order after an unrelated write.
          const order = (selected: readonly MemoryRow[]): MemoryRow[] => [...selected].sort((left, right) =>
            categoryRank(left.category) - categoryRank(right.category)
            || (left.category < right.category ? -1 : left.category > right.category ? 1 : 0)
            || left.id - right.id)
          const orderedPool = order(poolSelected)
          const orderedAdditions = order(deltaSelected)
          // Digest covers the m[0] pool ONLY: a new memory may not bust the cache.
          //
          // It hashes the RENDERED LINES, not `id:updatedAt`. `updated_at` is "this
          // row was written", which verify / classify / promote bump for columns
          // that never reach the prompt (`verification_status`, `classified_at`,
          // `seen_count`, `scope`). Hashing it made a pure metadata touch look like
          // a content change and forced a HARD rebuild. Measured 2026-11-26: 469 of
          // 974 active rows had `updated_at` moved since 11-23, and six
          // `memories-digest` rebuilds cost 2,337,877 tokens of re-read for content
          // that had not changed.
          //
          // Upstream never had this exposure: its m0 identity is
          // `rendered_memory_ids` + `memory_revision` (`m0_compose.rs:70`,
          // `transform.rs:3972`), i.e. WHICH rows rendered and what the revision is,
          // never a wall-clock stamp. Hashing the rendered bytes is the same
          // invariant expressed in one field: the digest changes exactly when m[0]
          // would have changed.
          const digest = memoryPoolDigest(orderedPool.map(renderGroupedMemoryLine))
          // B1: visibility-qualified max (own eligible + peers eligible AND shared).
          const currentMaxMemoryId = maxVisibleId(identities, peerIdentities, [...shared], request.now)
          return {
            rows: orderedPool,
            lines: orderedPool.map(renderMemoryLine),
            groups: groupMemoryLines(orderedPool),
            digest,
            newRows: orderedAdditions,
            newLines: orderedAdditions.map(renderMemoryLine),
            newGroups: groupMemoryLines(orderedAdditions),
            currentMaxMemoryId,
            eligibleIds: rows.map(row => row.id),
            eligibleRows: rows,
            overflowRows,
            ...context,
          }
          } finally {
            // COMMIT ends the read snapshot; a failed body leaves the tx
            // aborted and the END is a no-op (readonly — nothing to roll back).
            try {
              db.exec('COMMIT')
            } catch {
              /* aborted transaction */
            }
          }
        } catch (error) {
          options.logger.warn(
            `magic-context memory recall failed (continuing without memories): ${errText(error)}`,
          )
          return undefined
        }
      },
      close: () => db.close(),
    }
  } catch (error) {
    try {
      db.close()
    } catch {
      /* best effort */
    }
    return unavailable(`probe failed (${errText(error)})`)
  }
}
