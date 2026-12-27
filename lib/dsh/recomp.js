import { estimateTokens } from "../core/token-estimate.js";
import { callHistorian, historianChunkTokens } from "./historian.js";
import { nodesForSeqs, requestContextOf } from "./seams.js";
export const RECOMP_USAGE = 'Usage: /ctx-recomp [all | last:<n> | <startSeq>-<endSeq>]';
/**
 * Parse the command input: empty or `all`, `last:<n>`, or `<start>-<end>` over
 * surface seqs.
 * @param raw - the invocation's raw input.
 * @returns the selection, or the usage line when the input is not understood.
 */
export function parseRecompSelection(raw) {
    const text = (raw ?? '').trim();
    if (text.length === 0 || text === 'all')
        return { kind: 'all' };
    const last = /^last:(\d+)$/.exec(text);
    if (last !== null) {
        const count = Number(last[1]);
        return count > 0 ? { kind: 'last', count } : RECOMP_USAGE;
    }
    const range = /^(\d+)\s*-\s*(\d+)$/.exec(text);
    if (range !== null) {
        const start = Number(range[1]);
        const end = Number(range[2]);
        return start <= end ? { kind: 'range', start, end } : RECOMP_USAGE;
    }
    return RECOMP_USAGE;
}
/**
 * Whole compartments intersecting `[start, end]`. A compartment is never split —
 * its digest covers exactly its own span — so a request that lands in the middle of
 * one takes the whole compartment (upstream's `snapRangeToCompartments`).
 * @param compartments - candidate compartments.
 * @param start - first surface seq of the requested range.
 * @param end - last surface seq of the requested range.
 * @returns the compartments to re-digest, in stored order.
 */
export function snapRangeToCompartments(compartments, start, end) {
    return compartments.filter(compartment => compartment.coveredStartSeq <= end && compartment.coveredEndSeq >= start);
}
/**
 * Resolve a selection against the session's LANDED compartments: only a landed
 * digest has text the model is currently reading.
 * @param stores - the adapter stores.
 * @param sessionId - the session to inspect.
 * @param selection - the parsed command input.
 * @returns the compartments to re-digest, oldest first.
 */
export function selectRecompTargets(stores, sessionId, selection) {
    const landed = stores
        .listCompartments(sessionId)
        .filter(compartment => compartment.landedEventSeq !== undefined);
    if (selection.kind === 'all')
        return landed;
    if (selection.kind === 'last')
        return landed.slice(-selection.count);
    return snapRangeToCompartments(landed, selection.start, selection.end);
}
/**
 * Re-digest each target's original span and replace its stored digest.
 *
 * One target's failure never aborts the others: this is a repair tool, so partial
 * progress is the point, and every outcome is journaled per compartment.
 * @param deps - stores, policy, logger, and the historian's LLM/route seams.
 * @param input - the session, its context window, and the chosen targets.
 * @returns which compartments were re-digested, skipped, or failed.
 */
export async function recompactCompartments(deps, input) {
    // `llm` is optional on the deps (the command is registered without one only
    // to report that recompaction is off), but every path below calls the
    // historian, so it is required here. Captured in a local because narrowing a
    // property does not survive the intervening calls.
    const llm = deps.llm;
    if (llm === undefined)
        throw new Error('recompaction requires an LLM seam');
    // Resolve the policy ONCE per invocation (a getter re-reads the live
    // volatile references; a snapshot is used as-is).
    const policy = typeof deps.policy === 'function' ? deps.policy() : deps.policy;
    // Same for the generation route: one read per invocation, so a settings-form
    // edit reaches the next /ctx-recomp without waiting for a remount.
    const route = deps.activeRoute?.() ?? deps.route;
    const historianDeps = {
        ...deps,
        policy,
        llm,
        ...route === undefined ? {} : { route },
    };
    const recompacted = [];
    const skipped = [];
    const failed = [];
    // The same 5%-of-window budget (5k..50k) the automatic path uses, so an
    // oversized span digests in chunks with a merge call instead of truncating.
    // A manual recomp is one chunk of raw history, sized by the HISTORIAN model's
    // context (upstream `deriveHistorianChunkTokens`), not by the main session's
    // trigger budget — those two numbers scale on different bases.
    const chunkTokens = historianChunkTokens(undefined, policy.historianAssumedWindow);
    for (const target of input.targets) {
        // The compartment stores its covered seqs as plain numbers (they round-trip
        // through SQLite); the seam addresses surface positions with the branded
        // `SessionSeq`, so the boundary conversion is explicit here.
        const nodes = nodesForSeqs(input.session, target.coveredSeqs.map(seq => seq));
        if (nodes.length < 2) {
            skipped.push({
                compartmentId: target.compartmentId,
                reason: 'the covered events are no longer resolvable in the session log',
            });
            continue;
        }
        const tokens = nodes.reduce((total, node) => total + estimateTokens(node.text), 0);
        try {
            const draft = await callHistorian(historianDeps, {
                sessionId: input.sessionId,
                session: input.session,
                nodes,
                trigger: 'manual',
                chunkTokens,
                ...input.signal === undefined ? {} : { signal: input.signal },
            });
            deps.stores.replaceCompartmentDraft(input.sessionId, target.compartmentId, draft);
            recompacted.push(target.compartmentId);
            deps.journal?.info('compartment-recomp', `compartment §C${String(target.compartmentId)}§ re-digested ${String(nodes.length)} node(s) on request`, {
                compartmentId: target.compartmentId,
                nodes: nodes.length,
                tokens,
                importanceBefore: target.importance,
                importanceAfter: draft.importance,
                p1Changed: draft.tiers.p1 !== target.tiers.p1,
                trigger: 'manual',
            }, input.sessionId);
        }
        catch (error) {
            const reason = error instanceof Error ? error.message : String(error);
            failed.push({ compartmentId: target.compartmentId, reason });
            deps.journal?.error('compartment-recomp', `recomp failed for compartment §C${String(target.compartmentId)}§: ${reason}`, { compartmentId: target.compartmentId, reason, trigger: 'manual' }, input.sessionId);
        }
    }
    return { recompacted, skipped, failed };
}
/**
 * Register `/ctx-recomp` beside `/ctx-status`.
 * @param ctx - the adapter's context, carrying the `commands` service.
 * @param deps - stores, policy, logger and the historian's seams.
 */
export function registerCtxRecompCommand(ctx, deps) {
    const commands = ctx.get('commands');
    if (commands === undefined) {
        ctx.logger.warn('magic-context dsh adapter: commands service not mounted; /ctx-recomp unavailable');
        return;
    }
    commands.register({
        name: 'ctx-recomp',
        description: 'Magic Context: re-digest already-compacted history that turned out wrong.',
        input: { hint: 'all | last:<n> | <startSeq>-<endSeq>' },
        handler: async (invocation) => {
            const enabled = typeof deps.enabled === 'function' ? deps.enabled() : deps.enabled;
            if (deps.llm === undefined || enabled === false) {
                return {
                    kind: 'error',
                    text: 'Magic Context: the historian is not available for this adapter, so there is nothing to re-digest.',
                };
            }
            const parsed = parseRecompSelection(invocation.rawInput);
            if (typeof parsed === 'string')
                return { kind: 'error', text: parsed };
            const sessionId = invocation.agent.session.id;
            const targets = selectRecompTargets(deps.stores, sessionId, parsed);
            if (targets.length === 0) {
                return {
                    kind: 'success',
                    text: 'Magic Context: nothing to recompact — no landed compartment matches that selection.',
                };
            }
            const { contextWindow } = requestContextOf(invocation.agent.session);
            const outcome = await recompactCompartments(deps, {
                sessionId,
                session: invocation.agent.session,
                ...contextWindow === undefined ? {} : { contextWindow },
                ...invocation.signal === undefined ? {} : { signal: invocation.signal },
                targets,
            });
            const lines = [
                `Magic Context: re-digested ${String(outcome.recompacted.length)} of ${String(targets.length)} compartment(s).`,
                ...outcome.recompacted.map(id => `- §C${String(id)}§ updated`),
                ...outcome.skipped.map(row => `- §C${String(row.compartmentId)}§ skipped: ${row.reason}`),
                ...outcome.failed.map(row => `- §C${String(row.compartmentId)}§ failed: ${row.reason}`),
                'The next pre-step pass re-renders the baseline from the new digests (a HARD rebuild may follow).',
            ];
            return outcome.failed.length === 0
                ? { kind: 'success', text: lines.join('\n') }
                : { kind: 'error', text: lines.join('\n') };
        },
    });
}
