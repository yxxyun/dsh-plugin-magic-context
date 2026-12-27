export function tagPrefix(tagNumber) {
    return `§${tagNumber}§ `;
}
/** Allocate (idempotently) a tag for one target in one session. */
export function ensureTag(stores, sessionId, target, now = Date.now()) {
    return stores.allocateTag(sessionId, target, now);
}
