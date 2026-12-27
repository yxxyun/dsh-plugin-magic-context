import { pickManualSpan, writeManualCheckpoint } from "./manual-compaction.js";
import { enumerateSurfaceNodes } from "./seams.js";
export const WRAPUP_USAGE = 'Usage: /ctx-wrapup [messages_to_keep]';
/**
 * Parse the optional argument: a non-negative integer of recent surface nodes
 * to leave untouched. Absent means "use the policy's protected window".
 * @param raw - the invocation's raw input.
 * @returns the keep count (`undefined` = use the policy default), or the usage
 * line when the input is not understood.
 */
export function parseWrapupKeep(raw) {
    const text = (raw ?? '').trim();
    if (text.length === 0)
        return undefined;
    if (!/^\d+$/.test(text))
        return WRAPUP_USAGE;
    const keep = Number(text);
    return Number.isSafeInteger(keep) ? keep : WRAPUP_USAGE;
}
/**
 * Register `/ctx-wrapup` beside `/ctx-status`.
 * @param ctx - the adapter's context, carrying the `commands` service.
 * @param deps - stores, policy, logger and the historian's seams.
 */
export function registerCtxWrapupCommand(ctx, deps) {
    const commands = ctx.get('commands');
    if (commands === undefined) {
        ctx.logger.warn('magic-context dsh adapter: commands service not mounted; /ctx-wrapup unavailable');
        return;
    }
    const policyOf = () => typeof deps.policy === 'function' ? deps.policy() : deps.policy;
    commands.register({
        name: 'ctx-wrapup',
        description: 'Magic Context: collapse the working history into a checkpoint before moving on.',
        input: { hint: '[messages_to_keep]' },
        handler: async (invocation) => {
            const enabled = typeof deps.enabled === 'function' ? deps.enabled() : deps.enabled;
            if (deps.llm === undefined || enabled === false) {
                return {
                    kind: 'error',
                    text: 'Magic Context: the historian is not available for this adapter, so there is nothing to wrap up.',
                };
            }
            const parsed = parseWrapupKeep(invocation.rawInput);
            if (typeof parsed === 'string')
                return { kind: 'error', text: parsed };
            const session = invocation.agent.session;
            const policy = policyOf();
            const nodes = enumerateSurfaceNodes(session);
            const keep = parsed;
            const span = pickManualSpan(nodes, deps.stores, invocation.agent.session.id, policy, keep);
            if (span.length === 0) {
                // Two different refusals deserve two different messages: "nothing is
                // eligible" (already compacted / only the baseline is left) must not
                // read like "your keep count ate the whole span".
                const floor = Math.max(2, policy.historianMinNodes);
                return {
                    kind: 'success',
                    text: keep === undefined
                        ? `Magic Context: nothing to wrap up — no eligible span of at least ${String(floor)} node(s) is left.`
                        : `Magic Context: nothing to wrap up — keeping the newest ${String(keep)} message(s) leaves no eligible span of at least ${String(floor)} node(s).`,
                };
            }
            try {
                const result = await writeManualCheckpoint({
                    stores: deps.stores,
                    policy,
                    logger: deps.logger,
                    activeRoute: deps.activeRoute,
                    ...deps.journal === undefined ? {} : { journal: deps.journal },
                    ...deps.llm === undefined ? {} : { llm: deps.llm },
                    ...deps.route === undefined ? {} : { route: deps.route },
                    ...deps.timeoutMs === undefined ? {} : { timeoutMs: deps.timeoutMs },
                    ...deps.now === undefined ? {} : { now: deps.now },
                }, {
                    session,
                    nodes: span,
                    sourceCommandId: 'ctx-wrapup',
                    ...invocation.signal === undefined ? {} : { signal: invocation.signal },
                });
                return {
                    kind: 'success',
                    text: [
                        `Magic Context: wrapped up ${String(result.nodes)} message(s) (~${String(result.shadowedTokenCount)} tokens) `
                            + `into §checkpoint§ ${result.compactionId}.`,
                        `- covered seq ${String(result.shadowedSeqs[0])}–${String(result.shadowedSeqs[result.shadowedSeqs.length - 1])}, importance ${String(result.importance)}`,
                        `- the digest is on the surface now; the originals stay in the log, so ctx_expand can still pull them back`,
                        'The next pre-step pass re-renders the baseline from the new digest.',
                    ].join('\n'),
                };
            }
            catch (error) {
                const reason = error instanceof Error ? error.message : String(error);
                deps.journal?.error('engine', `wrapup failed: ${reason}`, { action: 'wrapup-failed', reason }, invocation.agent.session.id);
                return { kind: 'error', text: `Magic Context: wrapup failed — ${reason}` };
            }
        },
    });
}
