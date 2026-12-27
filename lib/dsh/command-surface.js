import { decideConfirmation, listPendingConfirmations } from "../core/profile-confirmation.js";
const PROFILE_USAGE = 'list | show <id> | confirm <id> | reject <id> | retire <id> --yes';
const GLOBAL_USAGE = 'domains | create <domain> --kind org|machine | members [<domain>] | enable <domain> | disable <domain> --yes | '
    + 'add <domain> <identity> | remove <domain> <identity> --yes | candidates [<domain>] | '
    + 'promote <memoryId> [--domain <domain>] | detect | approve <candidateId> --yes | reject-candidate <candidateId> --yes | '
    + 'review via ctx_memory action=review_global (approval cards)';
/** Flag value extractor: `--kind org` → 'org'. */
function flagValue(tokens, name) {
    const index = tokens.indexOf(name);
    return index === -1 || index + 1 >= tokens.length ? undefined : tokens[index + 1];
}
function tokenize(rawInput) {
    return (rawInput ?? '').trim().split(/\s+/).filter(token => token.length > 0);
}
function wantsApply(tokens) {
    return tokens.includes('--yes') || tokens.includes('-y');
}
function stripFlags(tokens) {
    return tokens.filter(token => !token.startsWith('-'));
}
function parseId(raw) {
    if (raw === undefined)
        return undefined;
    const value = Number(raw);
    return Number.isInteger(value) && value > 0 ? value : undefined;
}
// ── /ctx-profile ───────────────────────────────────────────────────────────
/**
 * Plan or perform one `/ctx-profile` invocation.
 *
 * `confirm` is intentionally NOT gated behind `--yes`: it is the action the
 * notice asks the human to take, and gating it would make the queue harder to
 * drain than to fill. `reject` IS gated, because a rejection is what makes a
 * candidate disappear from the reviewer's view for good.
 */
export function planProfileCommand(store, rawInput, now, profileWriter) {
    const tokens = stripFlags(tokenize(rawInput));
    const verb = tokens[0] ?? 'list';
    if (verb === 'list') {
        const pending = listPendingConfirmations(store);
        if (pending.length === 0)
            return { kind: 'success', text: 'Magic Context: no profile candidate is waiting.' };
        const blocks = pending.map(row => `#${String(row.id)}\n${row.question}`);
        return {
            kind: 'success',
            text: [`${String(pending.length)} candidate(s) waiting:`, ...blocks, `Reply with: /ctx-profile ${PROFILE_USAGE}`].join('\n\n'),
        };
    }
    if (verb === 'show') {
        const id = parseId(tokens[1]);
        const row = id === undefined
            ? undefined
            : store.listProfileConfirmations().find(candidate => candidate.id === id);
        if (row === undefined)
            return { kind: 'error', text: `Magic Context: no confirmation #${tokens[1] ?? '?'}.` };
        return { kind: 'success', text: `#${String(row.id)} [${row.state}]\n${row.question}` };
    }
    if (verb === 'confirm') {
        const id = parseId(tokens[1]);
        if (id === undefined)
            return { kind: 'error', text: `Magic Context: /ctx-profile confirm needs an id. Usage: ${PROFILE_USAGE}` };
        const decided = decideConfirmation(store, id, 'approved', now);
        if (decided === undefined)
            return { kind: 'error', text: `Magic Context: #${String(id)} is not waiting for a decision.` };
        return {
            kind: 'success',
            text: `Magic Context: #${String(id)} confirmed. It is now an approved profile rule and takes effect in every session.\n`
                + 'Promotion into the shared profile happens on the next maintenance tick; nothing is written from this command.',
        };
    }
    if (verb === 'reject') {
        const id = parseId(tokens[1]);
        if (id === undefined)
            return { kind: 'error', text: `Magic Context: /ctx-profile reject needs an id. Usage: ${PROFILE_USAGE}` };
        if (!wantsApply(tokenize(rawInput))) {
            return { kind: 'success', text: `Magic Context: would reject #${String(id)} (add --yes to apply).` };
        }
        const decided = decideConfirmation(store, id, 'rejected', now);
        if (decided === undefined)
            return { kind: 'error', text: `Magic Context: #${String(id)} is not waiting for a decision.` };
        return { kind: 'success', text: `Magic Context: #${String(id)} rejected. It will never be promoted.` };
    }
    if (verb === 'retire') {
        const id = parseId(tokens[1]);
        if (id === undefined)
            return { kind: 'error', text: `Magic Context: /ctx-profile retire needs a profile id. Usage: ${PROFILE_USAGE}` };
        if (profileWriter === undefined || profileWriter.status.ok !== true) {
            return {
                kind: 'error',
                text: 'Magic Context: the shared profile is not writable right now, so the row was left as it is.',
            };
        }
        const row = profileWriter.listActiveProfiles().find(profile => profile.id === id);
        if (row === undefined) {
            // Distinguishing "not active" from "not writable" matters: an id that is
            // already dismissed must not look like a failed write.
            return { kind: 'error', text: `Magic Context: #${String(id)} is not an active profile row.` };
        }
        if (!wantsApply(tokenize(rawInput))) {
            return {
                kind: 'success',
                text: `Magic Context: would retire #${String(id)} — "${row.content.slice(0, 120)}".\n`
                    + 'It would stop being injected in every session, and the removal forces a HARD baseline rebuild '
                    + '(the profile digest covers active rows). Add --yes to apply.',
            };
        }
        if (!profileWriter.retireProfile(id, now)) {
            return { kind: 'error', text: `Magic Context: #${String(id)} could not be retired; nothing changed.` };
        }
        return {
            kind: 'success',
            text: `Magic Context: #${String(id)} retired. It no longer renders in <user-profile>, and every session `
                + 'that had it folds its baseline on the next pass (the digest covers active rows). The row itself is '
                + 'kept as dismissed — it is the record of what was once injected.',
        };
    }
    return { kind: 'error', text: `Magic Context: unknown /ctx-profile subcommand '${verb}'. Usage: ${PROFILE_USAGE}` };
}
// ── /ctx-global ────────────────────────────────────────────────────────────
/** Display label for a domain kind (2026-10-25 naming: the axis is AUDIENCE — machine=全局, org=工作). */
function kindLabel(kind) {
    if (kind === 'machine')
        return '全局';
    if (kind === 'org')
        return '工作';
    if (kind === 'user')
        return '画像';
    return kind;
}
function domainLine(store, domain) {
    const members = store.listDomainMembers(domain.domainId).length;
    return `- ${domain.domainId} [${domain.kind}·${kindLabel(domain.kind)}] ${domain.enabled ? 'enabled' : 'disabled'}`
        + ` · budget ${String(domain.budgetTokens)} tok · cap ${String(domain.cap)}`
        + ` · shares ${domain.shareCategories.length === 0 ? '(nothing)' : domain.shareCategories.join(', ')}`
        + ` · ${String(members)} member(s)`;
}
// ── registration ───────────────────────────────────────────────────────────
export function registerCtxProfileCommand(ctx, deps) {
    const commands = ctx.get('commands');
    if (commands === undefined) {
        ctx.logger.warn('magic-context dsh adapter: commands service not mounted; /ctx-profile unavailable');
        return;
    }
    commands.register({
        name: 'ctx-profile',
        description: 'Magic Context: answer the profile-confirmation queue (directive-shaped candidates need you).',
        input: { hint: PROFILE_USAGE },
        handler: invocation => planProfileCommand(deps.stores, invocation.rawInput, Date.now(), deps.profileWriter),
    });
}
