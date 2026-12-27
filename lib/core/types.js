/**
 * Neutral vocabulary shared by the DSH adapter's core logic.
 *
 * NOTHING in `src/core` may import from `@deepseek-ai/*`. The DSH contact
 * surface lives entirely in `src/dsh/`; translation between the two
 * vocabularies happens there. This is the upgrade-insulation contract:
 * when DSH iterates, only `src/dsh/` changes; when Magic Context core is
 * wired in (Phase 1+), it is consumed through its existing host seams and
 * this package's stores, never through DSH types.
 */
/** The one error-to-text spelling: every catch that logs or journals a
 * failure composes its message through this, never by re-testing the shape. */
export function errText(error) {
    return error instanceof Error ? error.message : String(error);
}
