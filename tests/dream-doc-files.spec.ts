/**
 * `docFiles` is a real seam, not an aspiration.
 *
 * `HousekeepingHandlerDeps.docFiles` existed with a comment saying the two upstream
 * filenames "encode one project's convention, and a lane that can only ever report
 * `no-docs` is indistinguishable from one that is broken" — but nothing in `index.ts`
 * ever supplied it, so the comment described a capability that did not exist and every
 * project got `no-docs` unless it happened to own `ARCHITECTURE.md`.
 *
 * These tests pin the three states that matter: omitted (upstream's names), configured
 * (the project's real docs), and configured-but-blank (dropped, so the default applies).
 */
import { describe, expect, it } from 'vitest'
import { resolveDreamConfig } from '../src/dsh/dream-config.ts'

describe('dreamer.docFiles', () => {
  it('defaults to empty, so the lane keeps upstream\'s two names', () => {
    // Empty is NOT the same as "look for nothing": `maintain-docs` treats absent as
    // "use DEFAULT_DOC_FILES", which keeps the default upstream-aligned in one place.
    expect(resolveDreamConfig(undefined).docFiles).toEqual([])
    expect(resolveDreamConfig({}).docFiles).toEqual([])
  })

  it('keeps a configured list, trimmed', () => {
    const config = resolveDreamConfig({ docFiles: [' ALIGNMENT.md ', 'docs/GUIDE.md'] })
    expect(config.docFiles).toEqual(['ALIGNMENT.md', 'docs/GUIDE.md'])
  })

  it('drops blank entries rather than resolving them to the project root', () => {
    // A blank name would read the project root as a file; dropping it lets the default
    // apply instead of producing a confusing error inside `readDocs`.
    expect(resolveDreamConfig({ docFiles: ['', '   ', 'README.md'] }).docFiles).toEqual(['README.md'])
  })

  it('ignores a non-array', () => {
    expect(resolveDreamConfig({ docFiles: 'ALIGNMENT.md' as never }).docFiles).toEqual([])
  })
})
