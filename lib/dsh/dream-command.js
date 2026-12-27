import { runDueDreamTasks } from "../core/dream-runner.js";
import { CANONICAL_DREAM_TASKS } from "../core/dream-registry.js";
function isCanonicalTask(value) {
    return CANONICAL_DREAM_TASKS.includes(value);
}
function summarise(outcomes) {
    if (outcomes.length === 0)
        return 'No background tasks ran.';
    const counts = new Map();
    for (const outcome of outcomes)
        counts.set(outcome.status, (counts.get(outcome.status) ?? 0) + 1);
    const parts = [...counts.entries()].map(([status, count]) => `${String(count)} ${status}`);
    const lines = [`Ran ${String(outcomes.length)} task(s): ${parts.join(', ')}.`];
    for (const outcome of outcomes) {
        if (outcome.status === 'skipped') {
            lines.push(`- ${outcome.task}: skipped (${outcome.skippedReason ?? 'unspecified'})`);
        }
        else if (outcome.status === 'failed') {
            lines.push(`- ${outcome.task}: failed${outcome.error === undefined ? '' : ` — ${outcome.error}`}`);
        }
        else {
            lines.push(`- ${outcome.task}: ${String(outcome.itemsChanged)} changed of ${String(outcome.itemsProcessed)} seen`);
        }
    }
    return lines.join('\n');
}
export function registerCtxDreamCommand(ctx, deps) {
    const commands = ctx.get('commands');
    if (commands === undefined) {
        ctx.logger.warn('magic-context dsh adapter: commands service not mounted; /ctx-dream unavailable');
        return;
    }
    commands.register({
        name: 'ctx-dream',
        description: 'Magic Context: run the background tasks now instead of waiting for their schedule.',
        input: { hint: CANONICAL_DREAM_TASKS.join(' | ') },
        handler: async (invocation) => {
            const requested = invocation.rawInput.trim();
            if (requested.length > 0 && !isCanonicalTask(requested)) {
                return {
                    kind: 'error',
                    text: `Unknown background task "${requested}". Known tasks: ${CANONICAL_DREAM_TASKS.join(', ')}.`,
                };
            }
            const projects = deps.projects();
            if (projects.length === 0) {
                return { kind: 'success', text: 'Dreaming is not configured for any project yet.' };
            }
            const runner = deps.runner();
            const outcomes = [];
            for (const projectPath of projects) {
                outcomes.push(...await runDueDreamTasks(runner, {
                    force: {
                        projectPath,
                        ...requested.length === 0 ? {} : { task: requested },
                    },
                }));
            }
            return { kind: 'success', text: summarise(outcomes) };
        },
    });
}
