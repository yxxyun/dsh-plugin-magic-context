/**
 * Memory selection under the injection budget.
 *
 * `compareMemoryPriority` matches upstream `memory_selection_order`
 * (`m0_compose.rs:160-188`): permanent → importance descending (NULL last) →
 * latest reinforcement `max(lastSeenAt, verifiedAt)` → id. `utilityTier` stays
 * exported for callers that classify rows, but is NOT part of ranking.
 *
 * `trimToBudget` takes a strict priority prefix (`break`). `trimToBudgetBySource`
 * matches upstream `trimWorkspaceMemoriesToBudgetV2`: permanent rows, then a
 * per-source floor, then remaining rows by priority (`continue`).
 *
 * Pure and total: no clock, no I/O.
 */
/** Upstream `CONSTRAINT_KEYWORDS`. */
const CONSTRAINT_KEYWORDS = /\b(must|never|always|cannot|should not|must not)\b/i;
/** Lower is better: retrieved > constraint wording > everything else. */
export function utilityTier(memory) {
    if ((memory.retrievalCount ?? 0) > 0)
        return 0;
    if (CONSTRAINT_KEYWORDS.test(memory.content))
        return 1;
    return 2;
}
/** When a row was last reinforced (re-observed or verified); 0 when never. */
function reinforcedAt(memory) {
    return Math.max(memory.lastSeenAt ?? 0, memory.verifiedAt ?? 0);
}
/**
 * Upstream `memory_selection_order` (`m0_compose.rs:160-188`), as a comparator:
 *   1. permanent first;
 *   2. `importance` DESCENDING, with a NULL score ranked LAST
 *      (upstream `importance.unwrap_or(i32::MIN)`) — never as 50;
 *   3. most recently reinforced first — `max(last_seen_at, verified_at)`;
 *   4. id, so the order is total.
 *
 * Keys 2 and 3 are the ones that make a large pool usable: a row the verifier
 * just confirmed or the historian just re-derived rises without anyone editing
 * it. The previous order was utility tier → seen count → content LENGTH, and
 * with `importance` read as `?? 50` the 1 518 historian rows shared one score, so
 * "is it short and is its id small" decided what the model saw. Measured
 * 2026-12-03: 31 of 2 184 active rows (1.4 %) had ever been recalled.
 *
 * `utilityTier` stays exported (compress-cues and the dream panels classify by
 * it) but is deliberately NOT part of this comparator: upstream has no such key,
 * and it would outrank `importance`, which is the opposite of the intent.
 */
export function compareMemoryPriority(left, right) {
    const permanentDiff = Number(right.permanent === true) - Number(left.permanent === true);
    if (permanentDiff !== 0)
        return permanentDiff;
    // Branches, not subtraction: `undefined - undefined` is NaN, and a NaN
    // comparator makes Array.sort's result implementation-defined.
    if (left.importance !== right.importance) {
        if (left.importance === undefined)
            return 1;
        if (right.importance === undefined)
            return -1;
        return right.importance - left.importance;
    }
    const recencyDiff = reinforcedAt(right) - reinforcedAt(left);
    if (recencyDiff !== 0)
        return recencyDiff;
    return left.id - right.id;
}
/**
 * Take the longest priority PREFIX that fits `budgetTokens`.
 *
 * `costOf` is the caller's byte/token estimate for one memory, kept as a
 * parameter so this module never guesses how a row is rendered.
 */
export function trimToBudget(memories, budgetTokens, costOf, limit) {
    const sorted = [...memories].sort(compareMemoryPriority);
    const selected = [];
    let used = 0;
    for (const memory of sorted) {
        if (limit !== undefined && selected.length >= limit)
            break;
        const cost = costOf(memory);
        // STOP, do not skip: the surviving set must be a priority prefix, so that a
        // small edit to one row cannot change WHICH rows the model sees.
        if (used + cost > budgetTokens)
            break;
        used += cost;
        selected.push(memory);
    }
    return selected;
}
/**
 * Budget selection with per-source fairness — upstream
 * `trimWorkspaceMemoriesToBudgetV2` (inject-compartments.ts:2063).
 *
 * The plain `trimToBudget` treats every row as one pool. That is wrong as soon as
 * memory comes from more than one source: a project that also reads domain peers
 * can have the peers' rows — or its own — fill the whole budget, so one source
 * silently disappears from the prompt while the other crowds it out.
 *
 * Upstream's order, reproduced here:
 *
 *   1. permanent rows first, in priority order, still bounded by the budget;
 *   2. the REMAINING budget is split evenly per source as a per-source floor, and
 *      each source fills its own floor in priority order;
 *   3. whatever is left is handed out by priority across all sources.
 *
 * Step 2 is a floor, not a cap: a source that does not use its share leaves it in
 * the pot for step 3.
 *
 * Note the deliberate difference from `trimToBudget`: this one SKIPS a row that
 * does not fit and keeps going (`continue`), because a floor pass per source
 * cannot stop at the first oversize row — it would starve every later row of that
 * source. The final pass still cannot exceed the budget.
 */
export function trimToBudgetBySource(memories, budgetTokens, sourceOf, costOf, limit, options) {
    const selected = [];
    const taken = new Set();
    let used = options?.initialUsed ?? 0;
    const admit = (memory, cost) => {
        selected.push(memory);
        taken.add(memory.id);
        used += cost;
        options?.onAdmit?.(memory);
    };
    const fits = (cost) => used + cost <= budgetTokens;
    const capped = () => limit !== undefined && limit > 0 && selected.length >= limit;
    const ordered = [...memories].sort(compareMemoryPriority);
    // 1. permanent
    for (const memory of ordered) {
        if (capped())
            break;
        if (memory.permanent !== true)
            continue;
        const cost = costOf(memory);
        if (!fits(cost))
            continue;
        admit(memory, cost);
    }
    // 2. per-source floor
    const sources = new Map();
    for (const memory of ordered) {
        if (memory.permanent === true || taken.has(memory.id))
            continue;
        const source = sourceOf(memory);
        if (source === undefined || source === '')
            continue;
        const list = sources.get(source);
        if (list === undefined)
            sources.set(source, [memory]);
        else
            list.push(memory);
    }
    const floorTokens = Math.max(0, budgetTokens - used) / Math.max(1, sources.size);
    for (const rows of sources.values()) {
        let memberTokens = 0;
        for (const memory of rows) {
            if (capped())
                break;
            if (taken.has(memory.id))
                continue;
            const cost = costOf(memory);
            if (memberTokens + cost > floorTokens)
                continue;
            if (!fits(cost))
                continue;
            admit(memory, cost);
            memberTokens += cost;
        }
    }
    // 3. everything left, by priority
    for (const memory of ordered) {
        if (capped())
            break;
        if (taken.has(memory.id))
            continue;
        const cost = costOf(memory);
        if (!fits(cost))
            continue;
        admit(memory, cost);
    }
    return selected;
}
