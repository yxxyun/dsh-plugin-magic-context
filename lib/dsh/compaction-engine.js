import { estimateTokens } from "../core/compartments.js";
import { errText } from "../core/types.js";
import { callHistorian, historianInFlight } from "./historian.js";
import { pickManualSpan, writeManualCheckpoint, } from "./manual-compaction.js";
import { runManagementPass } from "./management-pass.js";
import { enumerateSurfaceNodes, } from "./seams.js";
/** Map an explicit surface span (first/last node seqs, either order) to nodes. */
function regionNodes(nodes, start, end) {
    const first = nodes.findIndex(node => node.seq === start);
    const last = nodes.findIndex(node => node.seq === end);
    if (first === -1 || last === -1)
        return [];
    const [from, to] = first <= last ? [first, last] : [last, first];
    return nodes.slice(from, to + 1);
}
/**
 * Create and mount the adapter's CompactionEngine. Awaiting the returned
 * promise settles once the service is provided (or rejects when another
 * engine already owns `ctx.compaction`). The returned handle's `dispose()`
 * unmounts the engine, so the caller can follow a runtime toggle off.
 */
export async function registerMagicCompactionEngine(ctx, deps) {
    const base = deps.base;
    /** The live policy at the use point (snapshot fallback: see deps). */
    const policyNow = () => deps.activePolicy?.() ?? deps.policy;
    /** The live generation route at the use point (snapshot fallback: see deps). */
    const routeNow = () => deps.activeRoute?.() ?? deps.route;
    const sessionOf = (agent) => {
        const session = agent.session;
        if (session === undefined)
            throw new Error('compaction agent carries no session');
        return session;
    };
    /**
     * The manual checkpoint. The writer lives in `manual-compaction.ts` so
     * `/ctx-wrapup` can reach it without mounting this engine — and therefore
     * without taking over `ctx.compaction`.
     */
    const writeCheckpoint = async (input) => writeManualCheckpoint({
        stores: deps.stores,
        policy: policyNow,
        logger: deps.logger,
        activeRoute: routeNow,
        ...deps.journal === undefined ? {} : { journal: deps.journal },
        ...deps.llm === undefined ? {} : { llm: deps.llm },
    }, input);
    const EngineClass = class MagicContextCompactionEngine extends base {
        static inject = [];
        constructor(engineCtx, config) {
            super(engineCtx, config);
        }
        /** A stale engine (remounted composition) must no-op, never touch closed stores. */
        usable() {
            return deps.stores.closed !== true && deps.isDisposed?.() !== true;
        }
        /** The pressure path: reclaim, never a checkpoint (Magic Context's promise). */
        async compactIfNeeded(agent) {
            if (!this.usable())
                return null;
            const session = sessionOf(agent);
            const sessionId = session.id;
            try {
                const generationRoute = routeNow();
                runManagementPass({
                    session,
                    sessionId,
                    ...historianInFlight(sessionId) === undefined ? {} : { historianBusy: true },
                    stores: deps.stores,
                    policy: policyNow(),
                    logger: deps.logger,
                    pass: { kind: 'execute', reason: 'execute-threshold' },
                    pressure: undefined,
                    ...deps.llm === undefined ? {} : {
                        historian: {
                            llm: deps.llm,
                            ...generationRoute === undefined ? {} : { route: generationRoute },
                        },
                    },
                });
            }
            catch (error) {
                // A failing pass must never escape into the host's step: warn, record,
                // and let the session continue (the next threshold still retries).
                const detail = errText(error);
                deps.logger.warn(`magic-context compaction: management pass failed (${detail}); session continues`);
                deps.journal?.warn('engine', `management pass failed: ${detail}`, {
                    action: 'pass-failed',
                    sessionId,
                }, sessionId);
            }
            return null;
        }
        /** `/compact`: the user asked, so a real checkpoint is written. */
        async compactNow(agent, signal, sourceCommandId) {
            if (!this.usable())
                return null;
            const session = sessionOf(agent);
            const nodes = enumerateSurfaceNodes(session);
            const range = selectManualRange(nodes, deps.stores, session.id, policyNow());
            if (range.length === 0)
                return null;
            return writeCheckpoint({
                session,
                nodes: range,
                ...sourceCommandId === undefined ? {} : { sourceCommandId },
                signal,
            });
        }
        async compactRegion(start, end, agent, signal) {
            if (!this.usable())
                throw new Error('compaction engine is shutting down');
            const session = sessionOf(agent);
            const nodes = regionNodes(enumerateSurfaceNodes(session), start, end);
            if (nodes.length === 0)
                throw new Error('compaction region contains no current surface nodes');
            return writeCheckpoint({
                session,
                nodes,
                ...signal === undefined ? {} : { signal },
            });
        }
    };
    return await ctx.plugin(EngineClass, {});
}
/**
 * The manual range: the same eligibility rules, without the token gate.
 * Delegates to the shared picker so `/compact` and `/ctx-wrapup` can never
 * disagree about what is eligible.
 */
function selectManualRange(nodes, stores, sessionId, policy) {
    return pickManualSpan(nodes, stores, sessionId, policy);
}
