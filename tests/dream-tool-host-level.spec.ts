/**
 * A dream-tool-host report is a diagnostic, not an alarm — unless it is partial.
 *
 * `warn` was unconditional, and measured 2026-12-11 that produced 2,245 warn rows
 * in 7 days, every one of them `echoed N of N call id(s)`. A full echo means the
 * positional fallback was never needed: the host answered every call id we sent.
 * The condition the message exists to surface is the PARTIAL echo — a host that
 * does not echo ids makes every tool look like it produced no result, and the
 * model is told its calls failed (measured 2026-11-29 20:30: both calls came back
 * `isError` with the length of `tool 'read' returned no result`).
 *
 * Those 2,245 rows drowned the 1,744 that were real, which is why the level has to
 * follow the outcome rather than the code path.
 */
import { describe, expect, it } from 'vitest'
import { dreamToolHostLevel } from '../src/index.ts'

describe('dream-tool-host level', () => {
  it('treats a full echo as an ordinary diagnostic', () => {
    expect(dreamToolHostLevel(2, 2)).toBe('info')
    expect(dreamToolHostLevel(1, 1)).toBe('info')
  })

  it('keeps warn for a partial echo', () => {
    expect(dreamToolHostLevel(1, 2)).toBe('warn')
    expect(dreamToolHostLevel(0, 3)).toBe('warn')
  })

  it('does not call a host that echoed more than we sent an alarm', () => {
    // Defensive: an extra echoed id cannot make the batch less healthy.
    expect(dreamToolHostLevel(3, 2)).toBe('info')
  })
})
