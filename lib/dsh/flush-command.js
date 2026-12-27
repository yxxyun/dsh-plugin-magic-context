import { landPendingDrops } from "./drop-landing.js";
export function registerCtxFlushCommand(ctx, deps) {
    const commands = ctx.get('commands');
    if (commands === undefined) {
        ctx.logger.warn('magic-context dsh adapter: commands service not mounted; /ctx-flush unavailable');
        return;
    }
    commands.register({
        name: 'ctx-flush',
        description: 'Magic Context: land the queued drops now instead of waiting for the next execute band.',
        handler: async (invocation) => {
            const sessionId = invocation.agent.session.id;
            const pending = deps.stores.listPendingDrops(sessionId);
            if (pending.length === 0) {
                return { kind: 'success', text: 'No pending operations to flush.' };
            }
            const result = landPendingDrops({
                session: invocation.agent.session,
                sessionId,
                stores: deps.stores,
                policy: deps.policy(),
            });
            if (result.error !== undefined) {
                const detail = result.error instanceof Error ? result.error.message : String(result.error);
                return { kind: 'error', text: `Error: Failed to flush context operations. ${detail}` };
            }
            const parts = [];
            if (result.landed.length > 0)
                parts.push(`${String(result.landed.length)} dropped`);
            if (result.retired.length > 0)
                parts.push(`${String(result.retired.length)} retired (target gone)`);
            if (result.skippedSmall > 0) {
                parts.push(`${String(result.skippedSmall)} kept (small result, newest-call window)`);
            }
            if (parts.length === 0)
                return { kind: 'success', text: 'No pending operations to flush.' };
            return {
                kind: 'success',
                text: `Flushed: ${parts.join(', ')}. Changes take effect on next message.`,
            };
        },
    });
}
