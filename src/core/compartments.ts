/**
 * Compartments — Magic Context's historian output, in adapter-neutral terms.
 *
 * A compartment is an LLM-written digest of a contiguous span of the
 * conversation, stored with four detail tiers so the adapter can degrade it
 * gracefully as it ages (Magic Context's p1–p4 ladder) instead of losing it
 * to a single fixed summary. The tiers are produced in one call: the
 * historian is asked for all four at once.
 *
 * This module owns the historian's OUTPUT CONTRACT and its rendering. It has
 * no DSH and no SQLite dependency, so the whole thing is unit-testable.
 */
import type { MemoryFact } from './memory-categories.ts'
import { errText } from './types.ts'

/** One compartment's four detail tiers, most detailed (p1) to most compressed (p4). */
export interface CompartmentTiers {
  readonly p1: string
  readonly p2: string
  readonly p3: string
  readonly p4: string
}

/** The validated historian output, before it is stored. */
export interface CompartmentDraft {
  readonly tiers: CompartmentTiers
  readonly importance: number
  /** Optional short descriptive title for the compartment header (`<compartment title="...">`). */
  readonly title?: string
  /** Categorized facts — the only shape Magic Context can promote. */
  readonly facts: readonly MemoryFact[]
  readonly events: readonly string[]
  /**
   * WP5: statements about the USER that would still hold in another project
   * ("always answer in Chinese", "never push without asking"). They travel
   * outside `facts` because facts are project-scoped and these are not.
   *
   * Optional on purpose: a compartment row stored before WP5 has none, and the
   * historian writes them to the candidate pool immediately after the digest
   * lands, so nothing has to re-read them out of the row later.
   */
  readonly userObservations?: readonly string[]
  /**
   * Durable standing questions this span raised, each with the compartment it
   * came from.
   *
   * Upstream asks the historian for these (historian-prompt.generated.ts:697)
   * because the historian sees the WHOLE episode: it can tell "this is a
   * recurring subsystem question" from "this was a one-off task". The pre-step
   * recorder only sees one message and can judge nothing but its shape, so
   * without this lane the candidate pool fills with literal question marks and
   * misses the architecture questions that were phrased as statements.
   *
   * `atCompartment` is the 1-based index of the compartment above, so the
   * question traces back to the episode that raised it.
   */
  readonly primerCandidates?: readonly { readonly atCompartment: number; readonly question: string }[]
}

/** A stored compartment row. */
export interface Compartment extends CompartmentDraft {
  readonly sessionId: string
  readonly compartmentId: number
  readonly createdAt: number
  /** First and last covered surface seqs (inclusive). */
  readonly coveredStartSeq: number
  readonly coveredEndSeq: number
  /** Every covered surface node seq, in surface order. */
  readonly coveredSeqs: readonly number[]
  /** Token estimate of the covered span at summarization time. */
  readonly coveredTokens: number
  /** The `baseline_epoch` in force when the compartment was created. */
  readonly baselineEpoch: number
  /** The placeholder event that landed for it, once the publish lane ran. */
  readonly landedEventSeq?: number
  /**
   * Terminal non-publish outcome (adapter schema v7): `not-shrinkable` (the
   * publish guard proved the digest does not pay for its baseline render) or
   * `superseded-entrants` (substantive nodes entered the positional range
   * after drafting — the row is retired and its span re-claimed for a fresh
   * digest). A row with a landed reason is never published and never retried;
   * `listUnlandedCompartments` excludes it.
   *
   * NOTE (2026-10-16): the guard that produced the first two reasons is
   * RETIRED, so no producer writes them any more. The column, the reasons and
   * the store API stay for schema-v7 compatibility, historical rows, and the
   * replace-failed path (`compartment-published` level=error) that still
   * retires a poisoned draft.
   */
  readonly landedReason?: string
}

export type CompartmentTier = 'p1' | 'p2' | 'p3' | 'p4'

/** The `[compacted §C<n>§]` placeholder (Magic Context's dropped-then-compacted marker). */
export function compactedPlaceholder(compartmentId: number): string {
  return `[compacted §C${compartmentId}§]`
}

/**
 * Token estimate used for triggering and budgets.
 *
 * Re-exported from `token-estimate.ts`, which charges ASCII, CJK and "other"
 * characters at their measured rates instead of assuming 4 characters per token
 * everywhere. Measured on this install, the old `chars/4` under-counted the
 * provider's own numbers by 31% (CJK is roughly one token per character); the
 * per-class estimate lands within 5%. Every caller keeps using this name, so the
 * improvement arrives everywhere at once rather than at one call site at a time.
 */
export { estimateTokens } from './token-estimate.ts'
import { estimateTokens as estimateTokensImpl } from './token-estimate.ts'
import { computeBudgetPressure, renderedTier, tier } from './decay-curve.ts'
/**
 * Pick the detail tier for one compartment from its importance and its
 * POSITIONAL age (0 = newest), never its wall-clock age.
 *
 * Upstream: `crates/mc-core/src/decay.rs:61-62` — "the half-life-scaled age
 * `z = a / H` … `a` is the 0-based age", i.e. the index in the chronological
 * list — and `decay.rs:109 rendered_tier(compartment_index, importance,
 * budget_pressure, anchor_overlap)`. Time never enters the render, which is
 * what makes `same inputs → same bytes` true (`m0_compose.rs:1-9`).
 *
 * This used to be an approximation — "the same four bands, measured in
 * compartments rather than minutes, importance nudges one step" — which had no
 * budget-pressure term at all, so a tight history budget could not relax the
 * curve. It now calls upstream's curve (`decay-curve.ts`): the half-life is
 * `24 x 2^((importance-50)/25) / pressure` and the band boundaries are the
 * geometric means of the measured tier costs.
 */
export function selectTier(
  importance: number,
  positionalAge: number,
  budgetPressure = 1,
): CompartmentTier {
  const bands: readonly CompartmentTier[] = ['p1', 'p2', 'p3', 'p4']
  // `tier()` takes a 1-based index from newest; our callers pass 0-based age.
  const band = tier(Math.max(0, Math.floor(positionalAge)) + 1, importance, budgetPressure)
  return bands[Math.min(bands.length - 1, Math.max(0, band - 1))] as CompartmentTier
}

/** The text of one compartment at its natural tier. */
export function tierText(compartment: Compartment, positionalAge: number): { tier: CompartmentTier; text: string } {
  const tier = selectTier(compartment.importance, positionalAge)
  return { tier, text: compartment.tiers[tier] }
}

/**
 * The header line identifying a compartment in a rendered baseline.
 *
 * Carries NO relative time and NO tier. Both were cache bugs:
 *
 * - A `12m ago` suffix re-renders a different byte every minute, so the
 *   `block === block` guard in `refreshBaseline` never matched and every
 *   execute pass rewrote the cached prefix (measured 2026-11-10: 35 soft
 *   refreshes against 10 published compartments, `cacheRead 32,768` on a
 *   303k-token prompt).
 * - A `[p2, importance 84]` tier tag re-renders whenever the compartment's
 *   POSITIONAL age crosses a band boundary (3/8/20), which happens every time
 *   a new compartment lands in m[1]. That kept the same guard from matching on
 *   the common path: measured 2026-11-11, soft refreshes carried a p10 cache
 *   fidelity of 24.0% — worse than a HARD fold — and 12.8M tokens of re-billed
 *   input, 3× the HARD cost.
 *
 * Upstream keeps the heading tier-free for exactly this reason
 * (`decay-render.ts:63` `compartmentHeading`: `## start-end · title`); the
 * tier only ever picks WHICH BODY renders. Chronology is the recency signal:
 * `renderBaseline` orders m[0] oldest-first and m[1] newest-first, so position
 * is already legible without spelling out the tier.
 */
export function compartmentHeader(compartment: Compartment): string {
  const title = compartment.title?.trim()
  return title !== undefined && title.length > 0
    ? `§C${compartment.compartmentId}§ · ${title}`
    : `§C${compartment.compartmentId}§`
}

/**
 * Render one compartment as a baseline block: header, digest, and the
 * extracted facts/events. `mostCompressedTier` bounds fidelity downward (the
 * budget path forces p4 on a compartment whose natural tier is more detailed).
 */
export function renderCompartment(
  compartment: Compartment,
  positionalAge: number,
  mostCompressedTier?: CompartmentTier,
): string {
  const natural = tierText(compartment, positionalAge)
  const order: readonly CompartmentTier[] = ['p1', 'p2', 'p3', 'p4']
  const forced = mostCompressedTier !== undefined
    && order.indexOf(mostCompressedTier) > order.indexOf(natural.tier)
  const tier = forced ? (mostCompressedTier as CompartmentTier) : natural.tier
  const lines = [`${compartmentHeader(compartment)}`, compartment.tiers[tier]]
  if (compartment.facts.length > 0) {
    lines.push(`facts: ${compartment.facts.map(fact =>
      fact.category.length === 0 ? fact.content : `[${fact.category}] ${fact.content}`).join(' | ')}`)
  }
  if (compartment.events.length > 0) lines.push(`events: ${compartment.events.join(' | ')}`)
  return lines.join('\n')
}

/** The in-band sentinels wrapping the injected baseline inside its node. */
export const BASELINE_OPEN = '<magic-context>'
export const BASELINE_CLOSE = '</magic-context>'

/**
 * The m[1] region's own sentinels.
 *
 * m[0] and m[1] are rendered into SEPARATE blocks on separate nodes, because
 * they change on different schedules: m[0] only at a HARD fold, m[1] whenever a
 * delta lands. One combined block meant a delta change rewrote the block that
 * carried m[0], so even a SOFT pass busted the whole cached prefix. Measured
 * 2026-11-26: 15 of 18 `soft / m[0]-unchanged` rebuilds were harmful, costing
 * 5,865,247 tokens over four days — every one of them for bytes that were
 * already correct.
 *
 * Upstream keeps them apart as two frozen units and therefore two wire messages
 * (`transform.rs:16974-16999`: `synthetic_m0_message` then
 * `CkWireMessage::synthetic_user_text` for m1), so a delta edit only invalidates
 * m1 and what follows it.
 */
export const DELTA_OPEN = '<magic-context-delta>'
export const DELTA_CLOSE = '</magic-context-delta>'

// ── m[1] mutation deltas: Magic Context's `<memory-updates>` block ───────────
//
// Contract: `docs/dsh-plugin-memory-write-contract.md` §6. Additive writes
// surface through the `maxMemoryId` watermark (`<new-memories>`); everything
// non-additive (`update`/`archive`/`delete`/`superseded`) is recorded in the
// shared `memory_mutation_log` and must surface as a *delta* here instead. The
// block is rendered with the exact bytes of Magic Context's
// `renderMemoryUpdatesBlock` (TS `inject-compartments.ts:2794-2876`, Rust
// `memory_render.rs:333-377`) so the two hosts agree on the wire format.

/** Magic Context's `memory_mutation_log.mutation_type` vocabulary (§6.1). */
export type MemoryMutationType = 'archive' | 'delete' | 'update' | 'superseded'

/**
 * One coalesced mutation-log row, ready to render. The bridge resolves the
 * live memory row for `update` and the supersede chain for `superseded` so
 * this stays a pure, DB-free value object.
 */
export interface MemoryUpdateLine {
  /** `memory_mutation_log.id` — the ordering key (globally monotonic). */
  readonly id: number
  readonly targetMemoryId: number
  readonly mutationType: MemoryMutationType
  /** The new category, when the mutation carries one (`update`/`superseded`). */
  readonly category?: string
  /** The live content for an `update` (MC re-reads the row, §6.3). */
  readonly content?: string
  /** The replacement id for a `superseded` mutation. */
  readonly supersededById?: number
  /**
   * `superseded` only: true when the replacement resolves to an eligible
   * memory. Otherwise the line degrades to `<removed>` (MC §6.4).
   */
  readonly replacementResolvable?: boolean
}

/**
 * Magic Context's visibility sentinel: the mutation only flipped the row's
 * cross-project visibility, the content is unchanged (§6.2).
 */
export const MEMORY_VISIBILITY_SENTINEL = '__mc_visibility__'

/** MC inject-compartments.ts:1142 — forced rows per delta render, hard cap. */
export const MAX_FORCED_MEMORIES_PER_DELTA = 10

/** The full `<memory-updates>` render: the block plus MC's forced set
 *  (inject-compartments.ts:2822-2869) for the sibling `<new-memories>`. */
export interface MemoryUpdatesRender {
  readonly block: string
  readonly count: number
  readonly forcedMemoryIds: readonly number[]
}

export const MEMORY_UPDATES_OPEN = '<memory-updates>'
export const MEMORY_UPDATES_CLOSE = '</memory-updates>'
export const MEMORY_UPDATES_HEADER = 'These memories changed since the snapshot below — trust these:'

/** Attribute escaping (MC `memory_render.rs:36-47`): `& < > "`. */
function escapeAttribute(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;')
}

/** Text escaping (MC `memory_render.rs:36-47`): `& < >`. */
function escapeText(value: string): string {
  return value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

/**
 * Render Magic Context's `<memory-updates>` block, or `''` when there is
 * nothing to say. The header alone means "empty" (§6.4), so an empty delta
 * contributes zero bytes — the cache-prefix invariant depends on it.
 *
 * @param options.renderedIds - ids whose content is already rendered in the
 *   sibling `<new-memories>` block of the same m[1] region. An `<updated>`
 *   line for one of them is dropped so no memory's content is rendered twice;
 *   pointer lines (`<superseded>`/`<removed>`) are still emitted.
 * @param options.baselineIds - ids rendered in the m[0] baseline. When given,
 *   mutations for any other target are dropped entirely (MC
 *   inject-compartments.ts:2843-2848): the model never saw that id, so an
 *   `<updated>`/`<removed>` pointer for it would be phantom.
 */
export function renderMemoryUpdates(
  updates: readonly MemoryUpdateLine[],
  options: {
    readonly renderedIds?: ReadonlySet<number>
    readonly baselineIds?: ReadonlySet<number>
    /** MC `eligibleMemoryIds`: every currently-visible row, pre-budget. */
    readonly eligibleIds?: ReadonlySet<number>
  } = {},
): MemoryUpdatesRender {
  const lines: string[] = [MEMORY_UPDATES_HEADER]
  const emitted = new Set<number>()
  // MC inject-compartments.ts:2822-2869 — rows the model never saw in m[0]
  // can still be FORCED into `<new-memories>`: a `superseded` replacement and
  // a visibility-flipped target are eligible even when out of the baseline.
  const forcedIds = new Set<number>()
  for (const update of [...updates].sort((left, right) => left.id - right.id)) {
    const target = update.targetMemoryId
    // When the caller supplies the eligible set it is authoritative (MC);
    // without it a legacy caller cannot be checked — stay permissive.
    const eligible = options.eligibleIds === undefined || options.eligibleIds.has(target)
    if (update.mutationType === 'superseded') {
      // MC order (:2825-2841): the replacement is forced FIRST (even when the
      // target itself was never in the baseline), then the pointer line only
      // renders when the target WAS in the baseline — otherwise it is phantom.
      const replacement = update.supersededById
      const replacementVisible = options.eligibleIds === undefined
        || (replacement !== undefined && options.eligibleIds.has(replacement))
      const replacementResolvable = update.replacementResolvable === true && replacementVisible
      if (replacement !== undefined && replacementResolvable
        && options.baselineIds?.has(replacement) !== true) {
        forcedIds.add(replacement)
      }
      if (options.baselineIds !== undefined && !options.baselineIds.has(target)) continue
      emitted.add(target)
      lines.push(replacement !== undefined && replacementResolvable
        ? `  <superseded id="${String(target)}" by="${String(replacement)}"/>`
        : `  <removed id="${String(target)}"/>`)
      continue
    }
    if (options.baselineIds !== undefined && !options.baselineIds.has(target)) {
      // Out-of-baseline target: a visibility flip still surfaces the row
      // (forced), anything else stays silent (MC :2843-2848).
      if (update.mutationType === 'update'
        && update.category === MEMORY_VISIBILITY_SENTINEL
        && eligible) {
        forcedIds.add(target)
      }
      continue
    }
    // Coalescing already keeps one row per target upstream; this is the
    // defensive second gate ("the same change never appears twice").
    if (emitted.has(target)) continue
    if (update.mutationType !== 'update') {
      emitted.add(target)
      lines.push(`  <removed id="${String(target)}"/>`)
      continue
    }
    if (options.renderedIds?.has(target) === true) continue
    const content = update.content
    if (content === undefined || content.length === 0) {
      emitted.add(target)
      lines.push(`  <removed id="${String(target)}"/>`)
      continue
    }
    emitted.add(target)
    const category = update.category
    // MC omits the attribute for an empty category and for the visibility
    // sentinel (it is not a real category) — §6.4.
    const hasCategory = category !== undefined
      && category.length > 0
      && category !== MEMORY_VISIBILITY_SENTINEL
    lines.push(hasCategory
      ? `  <updated id="${String(target)}" category="${escapeAttribute(category)}">${escapeText(content)}</updated>`
      : `  <updated id="${String(target)}">${escapeText(content)}</updated>`)
  }
  const forcedMemoryIds = [...forcedIds].sort((left, right) => left - right)
    .slice(0, MAX_FORCED_MEMORIES_PER_DELTA)
  if (lines.length === 1) return { block: '', count: 0, forcedMemoryIds }
  return {
    block: [MEMORY_UPDATES_OPEN, ...lines, MEMORY_UPDATES_CLOSE].join('\n'),
    count: lines.length - 1,
    forcedMemoryIds,
  }
}

/**
 * Compose the m[0] baseline / m[1] delta block. m[0] is frozen history
 * (compartments created at or before the last hard rebuild, plus project
 * memories); m[1] is the delta accumulated since. Newest first inside m[1],
 * oldest first inside m[0] so the model reads a stable, chronological spine.
 *
 * @param budgetTokens - soft cap; older m[0] compartments degrade to their
 *   compressed tier and then drop out when the budget is exhausted. m[1] is
 *   never truncated (it is the part that must not be lost).
 */
export function renderBaseline(input: {
  /**
   * VESTIGIAL — the renderer is clock-free by construction (it is what makes
   * `same inputs → same bytes` true). Kept only so existing call sites and
   * goldens keep their shape; nothing here reads it. Remove with the next
   * breaking change.
   */
  readonly now: number
  /** Compartments created at or before the last hard rebuild. */
  readonly baseline: readonly Compartment[]
  /** Compartments accumulated since the last hard rebuild. */
  readonly delta: readonly Compartment[]
  readonly memories: readonly string[]
  /**
   * The same pool, grouped by category. When present it wins over `memories`:
   * upstream `renderMemoryBlockV2` renders `<CATEGORY>` groups (a category named
   * once per group) instead of a flat list of category-tagged lines.
   */
  readonly memoryGroups?: readonly { readonly category: string; readonly lines: readonly string[] }[]
  /**
   * Mnemonic cues for the mural block, already rendered as lines.
   *
   * Separate from `memoryGroups` on purpose: a cue is a recall anchor, not a
   * restatement of the memory, and a reader given both needs to know which is
   * which. Upstream renders this block from `memories.mural_cue` (an image in
   * their build); here it is text, because the routed model may not accept
   * images.
   */
  readonly muralCues?: readonly string[]
  /**
   * Memories written AFTER the m[0] watermark (Magic Context's additive lane).
   * They render in the delta region, never in m[0]: a new memory must not
   * rebuild the cached prefix.
   */
  readonly newMemories?: readonly string[]
  /**
   * The same m[1] additions grouped by category (upstream
   * `renderMemoryBlockV2(deltaMemories, "new-memories")`). When non-empty this
   * wins over the flat {@link newMemories} / {@link forcedMemoryLines} form:
   * each `<CATEGORY>` wraps bare `#id: content` lines inside `<new-memories>`.
   */
  readonly newMemoryGroups?: readonly { readonly category: string; readonly lines: readonly string[] }[]
  /**
   * Ids of {@link newMemories}, in the same order. Used to keep the
   * `<memory-updates>` block from re-rendering content that `<new-memories>`
   * already carries in the same m[1] region (no memory rendered twice).
   */
  readonly newMemoryIds?: readonly number[]
  /**
   * Ids rendered in the m[0] baseline. When given, `<memory-updates>` only
   * announces mutations whose target is one of them (MC
   * inject-compartments.ts:2843-2848): a target the model never saw would
   * make the pointer phantom.
   */
  readonly baselineIds?: readonly number[]
  /**
   * Non-additive changes (MC's `memory_mutation_log` delta) since the frozen
   * m[0]. They are rendered as `<memory-updates>`, positioned after the m[0]
   * sections and before `<new-memories>`, so their bytes live entirely in the
   * m[1] region: an update can never disturb the cached prefix.
   */
  readonly memoryUpdates?: readonly MemoryUpdateLine[]
  /**
   * MC `eligibleMemoryIds`: every currently-visible memory id, pre-budget.
   * Supplied, `<memory-updates>` collects forced rows (a `superseded`
   * replacement, a visibility flip) that must appear in `<new-memories>`
   * regardless of the delta budget (cap {@link MAX_FORCED_MEMORIES_PER_DELTA}).
   */
  readonly eligibleIds?: readonly number[]
  /**
   * Rendered lines for the forced ids (caller maps them via the eligible
   * rows). Appended to `<new-memories>` after the budgeted additions, exactly
   * like MC's deltaMemories composition (inject-compartments.ts:2966-2969).
   */
  readonly forcedMemoryLines?: readonly string[]
  /**
   * Optional `<project-docs>` entries injected at the very front of m[0]
   * (upstream `dreamer.inject_docs`: project-docs -> user-profile ->
   * session-history -> project-memory -> mural).
   */
  readonly projectDocs?: readonly { readonly path: string; readonly content: string }[]
  /**
   * WP8: the user-profile lines that belong to m[0] (`<user-profile>`). The
   * profile has no activation rule — it is global to the person, exactly as in
   * Magic Context — so it renders ABOVE the project memories: who the person is
   * frames what the project is.
   *
   * The budget is the caller's (the bridge trims with the same `continue`
   * semantics the memory pool uses), because only the reader knows how many
   * tokens the profile is worth.
   */
  readonly profileLines?: readonly string[]
  /**
   * WP8: profile rows written AFTER the frozen m[0] watermark. They render in
   * the m[1] region as `<new-user-profile>`, so a new profile entry never
   * rebuilds the cached prefix.
   */
  readonly newProfileLines?: readonly string[]
  readonly budgetTokens: number
  /**
   * Which region to render. Default `'both'` keeps every existing caller and
   * golden working; the adapter asks for `'m0'` and `'m1'` separately so the two
   * land on different nodes.
   */
  readonly region?: 'm0' | 'm1' | 'both'
}): string {
  const region = input.region ?? 'both'
  const wantsM0 = region !== 'm1'
  const wantsM1 = region !== 'm0'
  /** m[0]: the frozen prefix. Only a HARD fold may change it. */
  const sections: string[] = []
  /** m[1]: the delta region. Changes without touching m[0]. */
  const deltaSections: string[] = []
  const projectDocs = input.projectDocs ?? []
  if (wantsM0 && projectDocs.length > 0) {
    const docBlocks = projectDocs
      .filter(doc => doc.content.trim().length > 0)
      .map(doc => `<doc path="${escapeAttribute(doc.path)}">\n${doc.content.trim()}\n</doc>`)
    if (docBlocks.length > 0) {
      sections.push(['<project-docs>', ...docBlocks, '</project-docs>'].join('\n'))
    }
  }
  const profileLines = input.profileLines ?? []
  if (wantsM0 && profileLines.length > 0) {
    sections.push(['<user-profile>', ...profileLines, '</user-profile>'].join('\n'))
  }
  if (wantsM0 && input.baseline.length > 0) {
    const ordered = [...input.baseline].sort((left, right) => left.createdAt - right.createdAt)
    // Positional age is measured INSIDE m[0] only.
    //
    // It used to be `ordered.length + input.delta.length - 1`, so the newest
    // wire row (the last delta row) scored age 0 and every m[0] row shifted one
    // step older each time a compartment landed in m[1]. With tier deciding the
    // rendered body, that re-rendered m[0] on the common path — the "SOFT pass
    // must never re-tier" invariant upstream states at ARCHITECTURE.md:96.
    // Measured 2026-11-11: soft refreshes had a p10 fidelity of 24.0% and cost
    // 12.8M re-billed input tokens.
    //
    // m[1] rows do not participate in this loop at all (they render in their
    // own `<compartment-delta>` section at P1, matching upstream
    // `inject-compartments.ts:3050`), so counting them here only made m[0]'s
    // bytes accelerate toward older tiers without buying any fidelity where it
    // mattered. Decay within m[0] still ages correctly: the block is frozen at
    // a HARD fold, and the rows ahead of it stay put.
    const newest = ordered.length - 1
    // Upstream `decay-render.ts`: compute budget pressure across the baseline
    // set, honor Tier 5 archiving, and when still over budget demote/drop
    // OLDEST compartments first so the newest history always survives.
    const tiersOrder: readonly CompartmentTier[] = ['p1', 'p2', 'p3', 'p4']
    const pressure = computeBudgetPressure(
      ordered.map((c, index) => ({ index: newest - index + 1, importance: c.importance })),
      input.budgetTokens,
    )
    const entries = ordered.map((compartment, index) => {
      const age = newest - index
      const band = renderedTier(age + 1, compartment.importance, pressure)
      if (band >= 5) {
        return { compartment, age, tierIndex: null as number | null, text: '', cost: 0 }
      }
      const tierIndex = Math.min(tiersOrder.length - 1, Math.max(0, band - 1))
      const text = renderCompartment(compartment, age, tiersOrder[tierIndex])
      return { compartment, age, tierIndex: tierIndex as number | null, text, cost: estimateTokensImpl(text) }
    })
    let used = entries.reduce((sum, entry) => sum + entry.cost, 0)
    // Demote oldest-first: p1 -> p2 -> p3 -> p4 -> archived (null) until within budget.
    for (let i = 0; i < entries.length && used > input.budgetTokens; i += 1) {
      const entry = entries[i]!
      while (entry.tierIndex !== null && used > input.budgetTokens) {
        used -= entry.cost
        if (entry.tierIndex < tiersOrder.length - 1) {
          entry.tierIndex += 1
          entry.text = renderCompartment(entry.compartment, entry.age, tiersOrder[entry.tierIndex])
          entry.cost = estimateTokensImpl(entry.text)
          used += entry.cost
        } else {
          entry.tierIndex = null
          entry.text = ''
          entry.cost = 0
        }
      }
    }
    const rendered = entries.filter(entry => entry.tierIndex !== null).map(entry => entry.text)
    if (rendered.length > 0) sections.push(['<compartment-baseline>', ...rendered, '</compartment-baseline>'].join('\n'))
  }
  // Upstream m[0] order (`renderM0`, inject-compartments.ts:2408-2442):
  // project-docs -> user-profile -> session-history -> project-memory -> mural.
  // Memory comes AFTER the history block, not before it: the summary of what
  // happened reads as the session's own voice, and the standing instructions
  // follow it. The previous order put the memories first, which made the digest
  // of m[0] depend on which of the two blocks was non-empty.
  const memoryGroups = input.memoryGroups ?? []
  if (wantsM0 && memoryGroups.length > 0) {
    // Upstream `renderMemoryBlockV2`: one `<CATEGORY>` tag per run, the bare line
    // inside. The wrapper is `project-memory` (singular), matching upstream.
    const body: string[] = []
    for (const group of memoryGroups) {
      body.push(`<${group.category}>`, ...group.lines, `</${group.category}>`)
    }
    sections.push(['<project-memory>', ...body, '</project-memory>'].join('\n'))
  } else if (wantsM0 && input.memories.length > 0) {
    sections.push(['<project-memories>', ...input.memories, '</project-memories>'].join('\n'))
  }
  // The mural comes last in m[0], after project-memory — upstream's order
  // (renderM0, inject-compartments.ts:2408-2442). It is deliberately separate
  // from the memory block rather than folded into it: a cue is a RECALL anchor,
  // not a restatement, and mixing the two would make the reader choose which of
  // two descriptions of the same fact to trust.
  const muralCues = input.muralCues ?? []
  if (wantsM0 && muralCues.length > 0) {
    sections.push(['<mural>', ...muralCues, '</mural>'].join('\n'))
  }
  // m[1] begins here: every section below is delta-shaped and may change without
  // touching a single byte of the sections above (the cache-prefix invariant).
  const memoryUpdates = renderMemoryUpdates(input.memoryUpdates ?? [], {
    ...input.newMemoryIds === undefined ? {} : { renderedIds: new Set(input.newMemoryIds) },
    ...input.baselineIds === undefined ? {} : { baselineIds: new Set(input.baselineIds) },
    ...input.eligibleIds === undefined ? {} : { eligibleIds: new Set(input.eligibleIds) },
  })
  if (wantsM1 && memoryUpdates.block.length > 0) deltaSections.push(memoryUpdates.block)
  const newMemoryGroups = input.newMemoryGroups ?? []
  if (wantsM1 && newMemoryGroups.length > 0) {
    const body: string[] = []
    for (const group of newMemoryGroups) {
      body.push(`<${group.category}>`, ...group.lines, `</${group.category}>`)
    }
    deltaSections.push(['<new-memories>', ...body, '</new-memories>'].join('\n'))
  } else if (wantsM1) {
    const forcedMemoryLines = input.forcedMemoryLines ?? []
    const budgetedNewMemories = input.newMemories ?? []
    const newMemories = budgetedNewMemories.length > 0 || forcedMemoryLines.length > 0
      ? [...budgetedNewMemories, ...forcedMemoryLines]
      : []
    if (newMemories.length > 0) {
      deltaSections.push(['<new-memories>', ...newMemories, '</new-memories>'].join('\n'))
    }
  }
  const newProfileLines = input.newProfileLines ?? []
  if (wantsM1 && newProfileLines.length > 0) {
    deltaSections.push(['<new-user-profile>', ...newProfileLines, '</new-user-profile>'].join('\n'))
  }
  if (wantsM1 && input.delta.length > 0) {
    const ordered = [...input.delta].sort((left, right) => right.createdAt - left.createdAt)
    // m[1] rows always render at P1 (age 0), matching upstream
    // `inject-compartments.ts:3050` `renderCompartmentAtTier(compartment, 1)`.
    // They are the newest work by definition — the delta only holds rows that
    // landed after the m[0] freeze — so decaying them by their position inside
    // the delta would summarise the freshest history harder than the frozen
    // baseline behind it.
    deltaSections.push([
      '<compartment-delta>',
      ...ordered.map(compartment => renderCompartment(compartment, 0)),
      '</compartment-delta>',
    ].join('\n'))
  }
  if (sections.length === 0 && deltaSections.length === 0) return ''
  // One block per requested region, each with its own sentinel pair, so a caller
  // can put them on different nodes. `'both'` keeps the historical single block.
  if (region === 'm0') return [BASELINE_OPEN, ...sections, BASELINE_CLOSE].join('\n')
  if (region === 'm1') return deltaSections.length === 0
    ? ''
    : [DELTA_OPEN, ...deltaSections, DELTA_CLOSE].join('\n')
  return [BASELINE_OPEN, ...sections, ...deltaSections, BASELINE_CLOSE].join('\n')
}

/** Index of the baseline block inside a message's text, if it carries one. */
export function findBaselineRange(
  text: string,
  region: 'm0' | 'm1' = 'm0',
): { start: number; end: number } | undefined {
  const open = region === 'm1' ? DELTA_OPEN : BASELINE_OPEN
  const closeToken = region === 'm1' ? DELTA_CLOSE : BASELINE_CLOSE
  const start = text.indexOf(open)
  if (start === -1) return undefined
  const close = text.indexOf(closeToken, start + open.length)
  if (close === -1) return undefined
  return { start, end: close + closeToken.length }
}

/**
 * Strip every injected block (m[0] and the m[1] delta) from a message text.
 *
 * Both, not just the first: when a session is short enough that the m[1] anchor
 * IS the m[0] anchor, one node carries both sentinel pairs, and stripping only
 * the first would leave the delta to accumulate another copy on the next pass.
 * The loop is bounded by the pairs actually present, so it costs one pass over a
 * string that is already being rewritten.
 */
export function stripBaseline(text: string): string {
  let out = text
  for (let guard = 0; guard < 4; guard += 1) {
    const m0 = findBaselineRange(out, 'm0')
    const m1 = findBaselineRange(out, 'm1')
    if (m0 === undefined && m1 === undefined) break
    // Remove the EARLIER block first so the later range stays valid.
    const first = m0 !== undefined && (m1 === undefined || m0.start < m1.start) ? m0 : m1!
    out = out.slice(0, first.start) + out.slice(first.end)
  }
  return out.trim()
}

export class HistorianOutputError extends Error {
  constructor(message: string) {
    super(`magic-context historian output rejected: ${message}`)
    this.name = 'HistorianOutputError'
  }
}

function asTier(value: unknown, key: string): string {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new HistorianOutputError(`summary.${key} must be a non-empty string`)
  }
  return value.trim()
}

function asStringArray(value: unknown): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new HistorianOutputError('facts/events must be arrays')
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map(item => item.trim())
}

/**
 * Facts as `{category, content}` (Magic Context's promotable shape).
 *
 * Legacy plain strings are still accepted by the HISTORIAN contract — a model
 * that returns `["..."]` must not fail the whole run — but they carry no
 * category and are therefore not promotable; they are kept as `category: ''`
 * so the compartment still renders them and the journal can explain why they
 * were skipped. Unknown categories are kept verbatim for the same reason:
 * Magic Context drops them at promotion time, not at parse time.
 */
function asFactArray(value: unknown): MemoryFact[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new HistorianOutputError('facts must be an array')
  const facts: MemoryFact[] = []
  for (const item of value) {
    if (typeof item === 'string') {
      const content = item.trim()
      // Same markup guard as the envelope path: a JSON-mode answer can carry
      // the same XML fragments (`<events>`, `output>`, `</primer_candidates></`)
      // as fact strings, and they used to pass straight through (measured
      // 2026-12-09 §C7). This path had no filter at all.
      if (content.length > 0 && isProseLine(content)) facts.push({ category: '', content })
      continue
    }
    if (item !== null && typeof item === 'object') {
      const record = item as Record<string, unknown>
      const content = typeof record.content === 'string' ? record.content.trim() : ''
      if (content.length === 0 || !isProseLine(content)) continue
      const category = typeof record.category === 'string' ? record.category.trim() : ''
      facts.push({ category, content })
    }
  }
  return facts
}

/**
 * A one-line description of why a JSON-ish text does not balance, for the
 * failure journal.
 *
 * All four live `invalid-output` failures (2026-10-08..10-10) reported a JSON
 * syntax error at the LAST character of the output — position = `outputChars - 1`
 * — while the tail the journal kept was a well-formed ending (`...".` then `}`).
 * A parser only trips on the final `}` when something earlier never closed, so
 * the text looked intact at both ends and the defect sat in the middle, exactly
 * where the journal kept nothing. Counting openers against closers, ignoring
 * both inside string literals, turns that into a recorded fact instead of a
 * guess about the model.
 */
export function describeJsonImbalance(text: string): string {
  const stack: string[] = []
  let inString = false
  let escaped = false
  for (const char of text) {
    if (inString) {
      if (escaped) escaped = false
      else if (char === '\\') escaped = true
      else if (char === '"') inString = false
      continue
    }
    if (char === '"') {
      inString = true
      continue
    }
    if (char === '{' || char === '[') {
      stack.push(char)
      continue
    }
    if (char === '}' || char === ']') {
      const want = char === '}' ? '{' : '['
      if (stack.length === 0) return `unexpected '${char}'`
      if (stack[stack.length - 1] !== want) return `'${stack[stack.length - 1] as string}' closed by '${char}'`
      stack.pop()
    }
  }
  if (inString) return 'unterminated string'
  if (stack.length === 0) return ''
  const closers = new Map<string, number>()
  for (const open of stack) {
    const close = open === '{' ? '}' : ']'
    closers.set(close, (closers.get(close) ?? 0) + 1)
  }
  return `unclosed ${[...closers.entries()].map(([close, count]) => `'${close}'×${String(count)}`).join('+')}`
}

/**
 * Parse and validate a historian response. Throws {@link HistorianOutputError}
 * on any contract violation — the run then fails closed (no compartment row,
 * no mutation) rather than storing a half-digest.
 */
/**
 * Re-escape a model's JSON without changing its meaning, for the two shapes
 * that break strict `JSON.parse` in practice:
 *
 *  - a raw control character inside a string (models write multi-line digests
 *    with real newlines/tabs instead of `\n`/`\t`);
 *  - a backslash that starts no valid escape (a Windows path, or a literal `\`
 *    in prose: `C:\temp`, `\§`).
 *
 * Nothing is invented and nothing is dropped except CR and other control
 * characters below 0x20, which cannot appear in a JSON string anyway. A
 * *truncated* object is NOT repaired here on purpose: a half-digest silently
 * admitted would put a lie in the baseline, so it must keep failing loudly.
 *
 * Live example this exists for (2026-11-10 16:49:17): a 105k-token span
 * chunked 3 ways came back `finishReason=stop` with 6,131 characters and
 * `invalid JSON (position 1132, line 3 column 1116)` — a long single line, i.e.
 * a string with raw newlines in it.
 */
export function repairHistorianJson(text: string): { text: string; notes: readonly string[] } {
  const open = text.indexOf('{')
  if (open === -1) return { text, notes: [] }
  const validEscapes = '"\\/bfnrtu'
  const notes = new Set<string>()
  let out = ''
  let inString = false
  let escaped = false
  for (let index = open; index < text.length; index += 1) {
    const char = text[index] as string
    if (inString) {
      if (escaped) {
        if (!validEscapes.includes(char)) {
          out += '\\'
          notes.add('bad-escape')
        }
        out += char
        escaped = false
        continue
      }
      if (char === '\\') {
        out += char
        escaped = true
        continue
      }
      if (char === '"') {
        out += char
        inString = false
        continue
      }
      if (char === '\n') {
        out += '\\n'
        notes.add('raw-newline')
        continue
      }
      if (char === '\t') {
        out += '\\t'
        notes.add('raw-tab')
        continue
      }
      if (char === '\r') {
        notes.add('raw-cr')
        continue
      }
      if (char < ' ') {
        out += ' '
        notes.add('control-char')
        continue
      }
      out += char
      continue
    }
    if (char === '"') inString = true
    out += char
  }
  return { text: out, notes: [...notes] }
}

/** The five fact categories the historian may emit (MC's FACT_CATEGORIES). */
const FACT_CATEGORIES = ['PROJECT_RULES', 'ARCHITECTURE', 'CONSTRAINTS', 'CONFIG_VALUES', 'NAMING'] as const

/** One scanned tag: its name, its attributes, and the text between the tags. */
interface TagBlock {
  readonly name: string
  readonly attrs: Readonly<Record<string, string>>
  readonly inner: string
}

/**
 * Split a leading tag into its name and attributes, tolerating a raw `>` inside
 * a quoted attribute value (golden case 3: "raw `>` inside a quoted attribute
 * value keeps the compartment").
 */
function splitTag(raw: string): { name: string; attrs: Record<string, string>; selfClosed: boolean } | undefined {
  const inner = raw.slice(1, raw.endsWith('/') ? -1 : undefined).trim()
  const match = inner.match(/^([A-Za-z_][\w.-]*)([\s\S]*)$/)
  if (match === null) return undefined
  const name = match[1] as string
  const attrs: Record<string, string> = {}
  const rest = match[2] ?? ''
  const attrPattern = /([A-Za-z_][\w.:-]*)\s*=\s*"([^"]*)"/g
  let found: RegExpExecArray | null
  while ((found = attrPattern.exec(rest)) !== null) attrs[found[1] as string] = found[2] as string
  return { name, attrs, selfClosed: raw.trimEnd().endsWith('/>') }
}

/** End index of the tag that opens at `start` (`>` outside a quoted value). */
function tagEnd(text: string, start: number): number {
  let quoted = false
  for (let index = start; index < text.length; index += 1) {
    const char = text[index]
    if (char === '"') quoted = !quoted
    else if (char === '>' && !quoted) return index
  }
  return -1
}

/**
 * Every `<name …>…</name>` block, LENIENT about the close tag: a missing
 * `</name>` runs to the next opening tag of the same name. An opener with
 * neither a close tag nor a later opener is SKIPPED rather than run to the end
 * of the text: the old tail-to-end fallback swallowed every following section
 * (`<events>`, `<primer_candidates>`, `</output>`) into the block, and that is
 * how XML fragments reached the fact lane on 2026-12-09 and 2026-12-16.
 * Upstream `paired_elements` (`historian_validate.rs:1595-1613`) does the same:
 * `None => pos = whole.start() + 1`.
 */
export function scanTagBlocks(text: string, name: string): TagBlock[] {
  const blocks: TagBlock[] = []
  const opener = new RegExp(`<\\s*${name}(?=[\\s/>])`, 'gi')
  let cursor = 0
  for (;;) {
    opener.lastIndex = cursor
    const found = opener.exec(text)
    if (found === null) return blocks
    const openEnd = tagEnd(text, found.index)
    if (openEnd === -1) return blocks
    const split = splitTag(text.slice(found.index, openEnd + 1))
    if (split === undefined) {
      cursor = openEnd + 1
      continue
    }
    const bodyStart = openEnd + 1
    let bodyEnd = text.length
    if (!split.selfClosed) {
      const closer = new RegExp(`<\\s*/\\s*${name}\\s*>`, 'i')
      const rest = text.slice(bodyStart)
      const closeMatch = rest.match(closer)
      const nextOpen = rest.slice(1).search(new RegExp(`<\\s*${name}(?=[\\s/>])`, 'i'))
      if (closeMatch !== null && closeMatch.index !== undefined) bodyEnd = bodyStart + closeMatch.index
      else if (nextOpen !== -1) bodyEnd = bodyStart + 1 + nextOpen
      else {
        // Unclosed opener: not a block. Never let it stretch to the end.
        cursor = openEnd + 1
        continue
      }
    }
    blocks.push({
      name: split.name,
      attrs: split.attrs,
      inner: split.selfClosed ? '' : text.slice(bodyStart, bodyEnd),
    })
    cursor = bodyEnd + 1
    if (cursor >= text.length) return blocks
  }
}

/** Text content of one named child, or '' when the child is absent/self-closed. */
function childText(block: TagBlock, child: string): string {
  const inner = scanTagBlocks(block.inner, child)
  return inner.length === 0 ? '' : decodeEntities(inner[0]!.inner.trim())
}

/**
 * XML entities, decoded exactly ONCE (golden case 2: "xml entities decode
 * exactly once"). Order matters — `&amp;` last, so `&amp;lt;` becomes `&lt;`
 * and not `<`: a digest that talks about `&lt;` in code must not turn into a
 * real tag two layers down.
 */
export function decodeEntities(text: string): string {
  return text
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&amp;/g, '&')
}

/** Bullets and blank lines stripped — the facts lane is line-of-text per row. */
function linesOf(raw: string): string[] {
  return raw
    .split('\n')
    .map(line => line.replace(/^\s*[*\-•]\s*/, '').trim())
    .filter(line => line.length > 0)
    .map(decodeEntities)
}

/**
 * True when a line under `<facts>` carries actual statement content.
 *
 * The catch-all below keeps prose that arrived without a category tag, and it
 * has to be able to tell prose from the wreckage of a malformed tag. A line is
 * NOT a fact when it is:
 *
 *  - still markup (`<…` / `…>` / `</…>`), which is what an unclosed `<TAG`
 *    leaves behind after the tag stripper runs;
 *  - a category name on its own (`CONFIG_VALUES`, `<CONFIG_VALUES`), i.e. the
 *    tag that was meant to WRAP facts being read as one;
 *  - a bare closer (`</ARCHITECTURE>`);
 *  - shorter than {@link MIN_FACT_CHARS} after trimming — a two-character
 *    fragment carries no statement, and the pool renders every row it keeps.
 *
 * Upstream reaches the same place structurally (`paired_elements` never yields
 * an unclosed tag, and an unknown category's block is dropped outright), so this
 * is the shape of that rule expressed as a predicate rather than a new gate.
 */
function isProseLine(line: string): boolean {
  const text = line.trim()
  if (text.length < MIN_FACT_CHARS) return false
  // Any angle bracket left at this point came from a tag the stripper could not
  // remove, i.e. malformed markup rather than a quoted comparison.
  if (/[<>]/.test(text) && /^\s*<\/?[A-Za-z_]/.test(text)) return false
  if (/<\/?[A-Za-z_][\w-]*\s*$/.test(text)) return false
  // A close tag whose leading `<` was lost (`output>`) is still a tag fragment,
  // never a standalone statement.
  if (/^[A-Za-z_][\w-]*\s*>$/.test(text)) return false
  const bare = text.replace(/[<>/\s]/g, '')
  if ((FACT_CATEGORIES as readonly string[]).includes(bare)) return false
  return true
}

/** Shortest string that can carry a standalone statement. */
const MIN_FACT_CHARS = 8

/** True when the text is shaped like Magic Context's tag envelope. */
export function hasHistorianEnvelope(text: string): boolean {
  return /<\s*output[\s>]/i.test(text) || /<\s*compartment[\s/>]/i.test(text)
}

/**
 * Parse Magic Context's TAG ENVELOPE into the draft this adapter stores.
 *
 * Upstream never asks its historian for JSON. `testdata/historian-parse-golden.json`
 * (8 cases) is the contract:
 *
 * ```text
 * <output>
 * <compartments>
 * <compartment start="1" end="2" title="Setup" episode_type="infra" importance="40">
 * <p1>did setup</p1><p2>…</p2><p3>…</p3><p4/>
 * </compartment>
 * </compartments>
 * <facts><PROJECT_RULES>* Keep goldens deterministic.</PROJECT_RULES></facts>
 * <events><causal_incident at_compartment="1"><summary>Setup broke.</summary></causal_incident></events>
 * <meta><unprocessed_from>3</unprocessed_from></meta>
 * </output>
 * ```
 *
 * Why this exists at all: a 6k-character JSON object is one unescaped quote away
 * from being unparseable as a whole, and the live failure on 2026-11-10
 * (`invalid JSON (position 1132, line 3 column 1116)`, 105k-token span) threw
 * away a digest the model HAD produced. Field boundaries made of tags survive a
 * missing close tag; boundaries made of commas do not.
 *
 * Only the first `<compartment>` is used: one call produces one compartment in
 * this adapter (chunking is ours, not the model's).
 */
/**
 * Where a compartment body really ends.
 *
 * Upstream treats a close tag as markup only at depth 0 — a paragraph that
 * writes `</compartment>` while a `<p1>` is still open is TEXT (golden case 5).
 * Without depth tracking the first quoted `</compartment>` amputates the block,
 * and the rest of the block then leaks into the facts/events scan as a second
 * body — which is exactly how one event turns into two.
 */
function compartmentCloseAt(text: string, from: number): number {
  const re = /<\s*(\/?)\s*(p[1-4]|compartment)(?=[\s/>])/gi
  re.lastIndex = from
  let inTier: string | null = null
  let match: RegExpExecArray | null
  while ((match = re.exec(text)) !== null) {
    const closing = match[1] === '/'
    const name = (match[2] ?? '').toLowerCase()
    if (name === 'compartment') {
      // A close only counts when no paragraph is open; inside one it is the
      // text the paragraph is quoting (golden case 5).
      if (closing && inTier === null) return match.index
      continue
    }
    if (closing) {
      // Any tier close ends the open paragraph, even a mismatched one
      // (golden case 1: `<p1>first</p2>`).
      inTier = null
      continue
    }
    // Tiers are siblings: a second opener while one is open is quoted text,
    // not nesting (golden case 4: `Discussed <p2> tags vs <pre>`).
    // A self-closed tier (`<p4/>`) never opens a paragraph.
    if (inTier === null && text[match.index + match[0].length] !== '/') inTier = name
  }
  return text.length
}

/** Every compartment block, with bodies cut by {@link compartmentCloseAt}. */
function scanCompartments(text: string): TagBlock[] {
  const blocks: TagBlock[] = []
  const opener = /<\s*compartment(?=[\s/>])/gi
  let match: RegExpExecArray | null
  while ((match = opener.exec(text)) !== null) {
    const start = match.index
    const head = tagEnd(text, start)
    if (head === -1) break
    const split = splitTag(text.slice(start, head + 1))
    const bodyStart = head + 1
    if (split === undefined) {
      // Unterminated tag: nothing further can be read reliably.
      break
    }
    if (split.selfClosed) {
      blocks.push({ name: 'compartment', attrs: split.attrs, inner: '' })
      opener.lastIndex = bodyStart
      continue
    }
    const bodyEnd = compartmentCloseAt(text, bodyStart)
    blocks.push({ name: 'compartment', attrs: split.attrs, inner: text.slice(bodyStart, bodyEnd) })
    const afterClose = text.indexOf('>', bodyEnd)
    opener.lastIndex = afterClose === -1 ? text.length : afterClose + 1
  }
  return blocks
}

/**
 * The compartment to read out of an envelope.
 *
 * This adapter asks for one compartment per call, so when several arrive the
 * choice only has to be defensible: the one with the smallest `start` anchor
 * (golden case 7 — compartments are allowed to arrive out of order).
 */
function pickCompartment(text: string): TagBlock {
  const blocks = scanCompartments(text)
  if (blocks.length === 0) {
    throw new HistorianOutputError('no <compartment> block found in the response')
  }
  let best = blocks[0] as TagBlock
  let bestStart = Number(best.attrs.start)
  for (const block of blocks.slice(1)) {
    const start = Number(block.attrs.start)
    if (Number.isFinite(start) && (!Number.isFinite(bestStart) || start < bestStart)) {
      best = block
      bestStart = start
    }
  }
  return best
}

/**
 * Read `<primer at_compartment="N">question</primer>` children.
 *
 * Upstream's regex is `/<primer\s+at_compartment="(\d+)"\s*>(.*?)<\/primer>/gs`
 * (`compartment-parser.ts:115`). This matches it on the one point that matters —
 * the ordinal comes from the attribute, not from a position — and additionally
 * drops an entry whose ordinal is not a positive integer, because a candidate
 * that cannot be traced back to an episode is not what the field is for.
 *
 * The wrapper is optional: a model that emits bare `<primer>` elements still
 * produces usable candidates, and refusing them would lose the only signal this
 * lane exists for.
 */
function readPrimerCandidates(text: string): { atCompartment: number; question: string }[] {
  const out: { atCompartment: number; question: string }[] = []
  const pattern = /<primer\s+at_compartment\s*=\s*"(\d+)"\s*>([\s\S]*?)<\/primer>/gi
  for (const match of text.matchAll(pattern)) {
    const ordinal = Number(match[1])
    if (!Number.isInteger(ordinal) || ordinal < 1) continue
    const question = (match[2] ?? '').replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim()
    if (question.length === 0) continue
    out.push({ atCompartment: ordinal, question })
  }
  return out
}

export function parseHistorianEnvelope(text: string): CompartmentDraft {
  const first = pickCompartment(text)
  const body = first.inner
  const tidy = (raw: string): string => decodeEntities(raw).replace(/\s+/g, ' ').trim()
  /**
   * One tier body. The rule that reconciles every shape in the golden file is
   * "ask what the FIRST close tag of any tier is":
   *
   *  - it closes this tier: the paragraph owns everything up to the LAST close
   *    of this tier, because a quoted `</p1>` and the real close look identical
   *    (golden case 4) and greedy beats position;
   *  - it closes a sibling: the body stops at whichever comes first, a sibling
   *    opener (`<p1>first<p2>second`) or that mismatched close (golden case 1).
   */
  const tierOf = (name: string): string => {
    // A self-closed `<p3/>` inside another paragraph is a MENTION, not this
    // tier's opening (golden case 4 writes one inside p2).
    let opener: RegExpExecArray | null = null
    const openAll = new RegExp(`<\\s*${name}(?=[\\s/>])[^>]*>`, 'gi')
    for (let hit = openAll.exec(body); hit !== null; hit = openAll.exec(body)) {
      if (hit[0].endsWith('/>')) continue
      opener = hit
      break
    }
    const start = opener === null ? 0 : (opener.index + opener[0].length)
    const rest = body.slice(start)
    const firstClose = rest.match(/<\s*\/\s*(p[1-4])\s*>/i)
    if (firstClose !== null && (firstClose[1] ?? '').toLowerCase() === name.toLowerCase()) {
      const same = [...rest.matchAll(new RegExp(`<\\s*/\\s*${name}\\s*>`, 'gi'))].pop()
      return tidy(rest.slice(0, same?.index ?? rest.length))
    }
    const nextOpen = rest.search(/<\s*p[1-4](?=[\s/>])/i)
    const limit = Math.min(
      nextOpen === -1 ? rest.length : nextOpen,
      firstClose?.index ?? rest.length,
    )
    return tidy(rest.slice(0, limit))
  }

  // Upstream distinguishes "the attribute is absent" from "the model said 0"
  // (compartment-parser.ts:335 + decay-render.ts:166): an absent score defaults
  // to 50, while an explicit 0 is the LOWEST score and is clamped to 1 at render
  // time. Treating 0 as "absent" — which `rawImportance > 0` did — silently
  // promoted every deliberately-low compartment to 50, and it is exactly what the
  // merge prompt's `importance="0"` example produced.
  const importanceAttr = first.attrs.importance
  const rawImportance = importanceAttr === undefined ? Number.NaN : Number(importanceAttr)
  const importance = Number.isFinite(rawImportance)
    ? Math.min(100, Math.max(0, Math.round(rawImportance)))
    : 50
  const rawTitle = first.attrs.title === undefined
    ? ''
    : decodeEntities(first.attrs.title).replace(/\s+/g, ' ').trim()
  const title = rawTitle.length === 0
    ? undefined
    : rawTitle.length > 100
      ? `${rawTitle.slice(0, 99).trimEnd()}…`
      : rawTitle
  // Side channels live OUTSIDE the compartment body. A paragraph that QUOTES
  // `<facts>` or `<user_observations>` (golden case 5) must not manufacture
  // fifteen facts out of one sentence.
  const sideText = first.inner.length === 0 ? text : text.split(first.inner).join('\n')
  const factsBlock = scanTagBlocks(sideText, 'facts')[0]
  const facts: Array<{ category: string; content: string }> = []
  const pushFacts = (category: string, raw: string): void => {
    // No blanket tag stripping here: a fact line may QUOTE a tag
    // (`Real fact mentioning </compartment> as text.`, golden case 5) and
    // stripping would silently eat the quote. Every line still has to pass
    // `isProseLine`, the same filter the catch-all uses: a matched category
    // block can carry a nested `<events>`/`<summary>`/`<primer …>`/`output>`
    // dump when the model forgets to close the block (measured 2026-12-09
    // §C7: 15 fragments; 2026-12-16 §C4: 3). Filtering only bare single-tag
    // lines let those mixed lines through.
    for (const line of linesOf(raw)) {
      if (isProseLine(line)) facts.push({ category, content: line })
    }
  }
  if (factsBlock !== undefined) {
    for (const name of FACT_CATEGORIES) {
      for (const block of scanTagBlocks(factsBlock.inner, name)) {
        pushFacts(name, block.inner.replace(new RegExp('<\\s*/?\\s*' + name + '\\s*>', 'gi'), ' '))
      }
    }
    // A model that ignores the category rule and writes prose under <facts>
    // still gets its lines kept — under the catch-all category — but ONLY when
    // the line is prose. This fallback used to take everything the tag stripper
    // left behind, and `<[^>]*>` cannot strip an UNCLOSED tag, so a malformed
    // `<CONFIG_VALUES` (no `>`) survived as a literal and became a "fact".
    // Measured 2026-12-03: eight such rows (`<CONFIG_VALUES`, `</ARCHITECTURE>`,
    // bare `CONFIG_VALUES`) were promoted into the pool with importance 1–50.
    //
    // Upstream has no such fallback at all (`historian_validate.rs:380-408`):
    // `paired_elements` skips an opening tag that never closes, an unknown
    // category drops its whole block, and both are counted (`dropped_facts`,
    // `dropped_fact_blocks`) so the loss is visible. `isProseLine` is that same
    // rule expressed as a filter: anything still shaped like markup, or equal to
    // a category name, is not a fact.
    //
    // Non-category elements are cut WITH their bodies before the catch-all:
    // when a malformed envelope leaves `<events>`/`<primer_candidates>` inside
    // the `<facts>` block, their prose (`<summary>…</summary>`, `<primer …>`)
    // would otherwise survive tag stripping and be re-read as uncategorized
    // facts. Only text the model wrote directly under `<facts>` is prose.
    if (facts.length === 0) {
      const factsScope = factsBlock.inner.replace(
        /<\s*(?!(?:PROJECT_RULES|ARCHITECTURE|CONSTRAINTS|CONFIG_VALUES|NAMING)\b)([A-Za-z_][\w-]*)(?=[\s/>])[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi,
        ' ',
      )
      for (const line of linesOf(factsScope.replace(/<[^>]*>/g, ' '))) {
        if (isProseLine(line)) facts.push({ category: 'CONSTRAINTS', content: line })
      }
    }
  } else {
    // Legacy shape (golden case 6): bare category blocks outside <facts>.
    for (const name of FACT_CATEGORIES) {
      for (const block of scanTagBlocks(sideText, name)) {
        for (const line of linesOf(block.inner)) {
          if (isProseLine(line)) facts.push({ category: name, content: line })
        }
      }
    }
  }
  const events: string[] = []
  const eventsBlock = scanTagBlocks(sideText, 'events')[0]
  if (eventsBlock !== undefined) {
    // Every TOP-LEVEL element under <events> is one event slot; `<summary>`
    // and `<evidence>` are its fields (golden case 5: a nested `<evidence>`
    // must not become an event of its own).
    const names: string[] = []
    let depth = 0
    for (const found of eventsBlock.inner.matchAll(/<\s*(\/?)\s*([A-Za-z_][\w-]*)(?=[\s/>])/g)) {
      const closing = found[1] === '/'
      const name = found[2] as string
      if (closing) {
        depth = Math.max(0, depth - 1)
        continue
      }
      if (depth === 0 && name !== 'events') names.push(name)
      const selfClosed = eventsBlock.inner[found.index + found[0].length] === '/'
      if (!selfClosed) depth += 1
    }
    // Depth counting cannot tell a nested element from a close tag quoted
    // inside a summary (`Real event about </p1> text`), so drop any candidate
    // whose blocks live INSIDE another candidate's block.
    const collected = new Map<string, TagBlock[]>()
    for (const kind of new Set(names)) collected.set(kind, scanTagBlocks(eventsBlock.inner, kind))
    const isNested = (kind: string): boolean =>
      [...collected.entries()].some(([other, blocks]) =>
        other !== kind && blocks.some(block => new RegExp('<\\s*' + kind + '(?=[\\s/>])').test(block.inner)))
    for (const kind of collected.keys()) {
      if (isNested(kind)) continue
      for (const block of collected.get(kind) ?? []) {
        const summary = childText(block, 'summary')
        const text = summary.length > 0
          ? summary.replace(/\s+/g, ' ')
          : linesOf(block.inner.replace(/<[^>]*>/g, ' ')).join(' ')
        if (text.length > 0) events.push(kind + ': ' + text)
      }
    }
  }
  // A digest that answers in one tier still lands: the fallback fills the rest,
  // and p3 belongs in the chain — a p3-only answer used to be rejected as
  // 'no tier text' and thrown away, word for word the loss this envelope exists
  // to prevent.
  const content = tierOf('p1') || tierOf('p2') || tierOf('p3') || tierOf('p4')
  // WP5 lane: statements about the PERSON, not the project. The prompt asks for
  // them under `<user_observations>`, and `historian.ts` writes them to the
  // candidate pool from `draft.userObservations` — if this block is ever dropped
  // from the envelope, profile collection goes quiet with no error anywhere.
  const observationsBlock = scanTagBlocks(sideText, 'user_observations')[0]
  const userObservations = observationsBlock === undefined
    ? []
    : linesOf(observationsBlock.inner.replace(/<[^>]*>/g, ' '))
  // Primer candidates: a durable standing question this span raised.
  //
  // Upstream's shape (`historian-prompt.generated.ts:707`) is an attribute on a
  // nested element, `<primer at_compartment="1">question</primer>`, so this reads
  // the `<primer ...>` children rather than the wrapper's text — the question is
  // inside the child, and the ordinal is on its attribute.
  const primerCandidates = readPrimerCandidates(sideText)
  const draft = {
    tiers: {
      p1: tierOf('p1') || content,
      p2: tierOf('p2') || content,
      p3: tierOf('p3') || content,
      p4: tierOf('p4') || content,
    },
    importance,
    ...title === undefined ? {} : { title },
    facts,
    events,
    ...userObservations.length === 0 ? {} : { userObservations },
    ...primerCandidates.length === 0 ? {} : { primerCandidates },
  }
  if (draft.tiers.p1.length === 0) {
    throw new HistorianOutputError('the <compartment> block carries no tier text')
  }
  return draft
}

export function parseHistorianOutput(text: string): CompartmentDraft {
  // The envelope first when the response looks like one: upstream asks for that
  // shape, and such a response has no JSON object at all — the JSON path would
  // only report "no JSON object found" and lose a digest the model produced.
  if (hasHistorianEnvelope(text)) return parseHistorianEnvelope(text)
  const open = text.indexOf('{')
  const close = text.lastIndexOf('}')
  if (open === -1 || close <= open) {
    throw new HistorianOutputError('no JSON object found in the response')
  }
  const slice = text.slice(open, close + 1)
  const repaired = repairHistorianJson(slice)
  let parsed: unknown
  try {
    parsed = JSON.parse(repaired.text)
  } catch (error) {
    const imbalance = describeJsonImbalance(repaired.text)
    const note = repaired.notes.length === 0 ? '' : `, repaired ${repaired.notes.join('+')}`
    throw new HistorianOutputError(
      `invalid JSON (${errText(error)})${imbalance === '' ? '' : ` [${imbalance}]`}${note}`,
    )
  }
  if (parsed === null || typeof parsed !== 'object') {
    throw new HistorianOutputError('response is not a JSON object')
  }
  const record = parsed as Record<string, unknown>
  const summary = record.summary
  if (summary === null || typeof summary !== 'object') {
    throw new HistorianOutputError('summary must be an object with p1..p4')
  }
  const tiers = summary as Record<string, unknown>
  const importanceRaw = record.importance
  const importance = typeof importanceRaw === 'number' && Number.isFinite(importanceRaw)
    ? Math.min(100, Math.max(0, Math.round(importanceRaw)))
    : importanceRaw === undefined
      ? 50
      : undefined
  if (importance === undefined) throw new HistorianOutputError('importance must be a number when present')
  const jsonTitleRaw = typeof record.title === 'string' ? record.title.replace(/\s+/g, ' ').trim() : ''
  const jsonTitle = jsonTitleRaw.length === 0
    ? undefined
    : jsonTitleRaw.length > 100
      ? `${jsonTitleRaw.slice(0, 99).trimEnd()}…`
      : jsonTitleRaw
  return {
    tiers: {
      p1: asTier(tiers.p1, 'p1'),
      p2: asTier(tiers.p2, 'p2'),
      p3: asTier(tiers.p3, 'p3'),
      p4: asTier(tiers.p4, 'p4'),
    },
    importance,
    ...jsonTitle === undefined ? {} : { title: jsonTitle },
    facts: asFactArray(record.facts),
    events: asStringArray(record.events),
    // WP5: absent on every digest written before the field existed, and on any
    // model that follows the instruction by omitting an empty array.
    userObservations: asStringArray(record.userObservations),
  }
}
