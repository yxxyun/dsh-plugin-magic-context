import { measureVectorLane } from "../core/vector-lane.js";
const USAGE = 'Usage: `/ctx-embed` (status), or `/ctx-embed start`.';
function formatOutcome(outcome) {
    if (outcome === undefined) {
        return 'Semantic embedding is not configured for this project, so there is nothing to embed.';
    }
    if (outcome.reason !== undefined) {
        // The reason names the gate that refused: parity-unproven, parity-mismatch,
        // no-plan, no-candidates, nothing-producible, embed-failed. Reporting it is
        // the difference between "it did nothing" and "it is not allowed to".
        return `Embedding backfill did not store anything: ${outcome.reason}.`;
    }
    const parts = [`created ${String(outcome.created)}`];
    if (outcome.present > 0)
        parts.push(`${String(outcome.present)} already present`);
    if (outcome.skipped > 0)
        parts.push(`${String(outcome.skipped)} unusable`);
    if (outcome.failed > 0)
        parts.push(`${String(outcome.failed)} failed`);
    return `Embedded ${parts.join(', ')} of ${String(outcome.total)} candidate(s).`;
}
export function registerCtxEmbedCommand(ctx, deps) {
    const commands = ctx.get('commands');
    if (commands === undefined) {
        ctx.logger.warn('magic-context dsh adapter: commands service not mounted; /ctx-embed unavailable');
        return;
    }
    commands.register({
        name: 'ctx-embed',
        description: 'Magic Context: semantic-embedding coverage and a manual backfill tick.',
        input: { hint: 'start' },
        handler: async (invocation) => {
            const sub = invocation.rawInput.trim().toLowerCase();
            if (sub === 'pause') {
                return {
                    kind: 'success',
                    text: 'Pausing the embedding drain is not a separate action here: a backfill runs once per '
                        + 'maintenance tick and is switched off with the memory backfill setting.',
                };
            }
            if (sub === 'start') {
                const backfill = deps.backfill();
                if (backfill === undefined) {
                    return {
                        kind: 'success',
                        text: 'Semantic embedding is not configured for this project, so there is nothing to embed.',
                    };
                }
                const journal = deps.journal();
                if (journal === undefined) {
                    return { kind: 'error', text: 'Embedding backfill needs a journal; none is attached to this adapter.' };
                }
                return { kind: 'success', text: formatOutcome(await backfill(deps.limit ?? 64, journal)) };
            }
            if (sub !== '')
                return { kind: 'error', text: USAGE };
            const path = deps.corpusDbPath();
            const report = path === undefined ? undefined : measureVectorLane(path);
            if (report === undefined) {
                return {
                    kind: 'success',
                    text: '## Embedding Status\n\nSemantic embedding is not configured for this project.',
                };
            }
            const lines = [
                '## Embedding Status',
                '',
                `- active memories: ${String(report.active)}`,
                `- embedded: ${String(report.embedded)}`,
                `- missing: ${String(report.missing)}`,
                `- coverage: ${(report.coverage * 100).toFixed(1)}%`,
            ];
            if (report.dominantModelId !== undefined) {
                lines.push(`- dominant space: ${report.dominantModelId}`);
            }
            if (report.spaces.length > 1) {
                lines.push(`- spaces: ${report.spaces.map(space => `${space.modelId} (${String(space.rows)})`).join(', ')}`);
            }
            return { kind: 'success', text: lines.join('\n') };
        },
    });
}
