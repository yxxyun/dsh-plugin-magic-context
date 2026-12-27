import { buildConfirmationQuestion, classifyProfileShape } from "./directive-detect.js";
/**
 * Decide what happens to one candidate.
 *
 * Descriptive -> the caller may promote it through the normal path.
 * Directive   -> queued, and the caller must NOT promote it.
 *
 * Enqueueing is idempotent per pending candidate, so a retried historian pass
 * cannot produce a second question for the same observation.
 */
export function gateProfileCandidate(store, input, now) {
    const verdict = classifyProfileShape(input.content);
    if (verdict.shape !== 'directive')
        return { shape: 'descriptive', verdict };
    const confirmation = store.enqueueProfileConfirmation({
        contractCandidateId: input.contractCandidateId,
        question: buildConfirmationQuestion(input.content, verdict),
        content: input.content,
    }, now);
    return { shape: 'directive', verdict, confirmation };
}
export function listPendingConfirmations(store) {
    return store.listProfileConfirmations('pending');
}
/**
 * Answer a pending question. Returns the decided row, or `undefined` when the
 * id is unknown or was already decided — deciding twice must not resurrect a
 * candidate the human already rejected.
 */
export function decideConfirmation(store, id, decision, now) {
    const pending = store.listProfileConfirmations('pending').find(row => row.id === id);
    if (pending === undefined)
        return undefined;
    store.decideProfileConfirmation(id, decision, now);
    return { ...pending, state: decision, decidedAt: now };
}
/**
 * The one-line summary a session notice carries. Deliberately includes the
 * command surface, because a question with no way to answer it is just noise.
 */
export function formatConfirmationNotice(rows) {
    if (rows.length === 0)
        return undefined;
    const head = rows.length === 1
        ? '有 1 条画像候选需要你确认（它会在所有会话生效）'
        : `有 ${rows.length} 条画像候选需要你确认（它们会在所有会话生效）`;
    const lines = [head];
    for (const row of rows.slice(0, 3)) {
        lines.push(`  #${String(row.id)} ${row.content.replace(/\s+/g, ' ').trim().slice(0, 72)}`);
    }
    if (rows.length > 3)
        lines.push(`  …还有 ${String(rows.length - 3)} 条`);
    lines.push('  用 /ctx-profile list 查看全文，confirm <id> 确认，reject <id> 丢弃。');
    return lines.join('\n');
}
