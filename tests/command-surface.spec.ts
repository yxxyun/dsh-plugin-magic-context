/**
 * The command surface (WP12).
 *
 * With the dashboard gone these two commands are the whole operating loop, so
 * the assertions are about the two ways a command surface goes wrong: it says it
 * did something it did not do, or it changes state without being asked. Every
 * destructive verb is checked twice — once without `--yes` (nothing moves) and
 * once with it (the change lands).
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { afterEach, describe, expect, it } from 'vitest'
import { openStores } from '../src/index.ts'
import { planGlobalCommand, planProfileCommand } from '../src/dsh/command-surface.ts'
import { gateProfileCandidate } from '../src/core/profile-confirmation.ts'
import { defaultDomainCap } from '../src/core/domains.ts'
import { makeMemoryDb } from './helpers/memory-db.ts'

const NOW = 1_700_000_000_000
const ORG = 'dir:global:org'
const MACHINE = 'dir:global:machine'
const DIRECTIVE = '未确认前必须先在 plan 模式内讨论，拿到确认后才能写文件。'

const dirs: string[] = []
const opened: Array<{ close(): void }> = []

function store() {
  const dir = mkdtempSync(join(tmpdir(), 'mc-cmd-'))
  dirs.push(dir)
  const created = openStores(dir)
  opened.push(created)
  return created
}

afterEach(() => {
  while (opened.length > 0) {
    try {
      opened.pop()!.close()
    } catch {
      // already closed
    }
  }
  while (dirs.length > 0) {
    try {
      rmSync(dirs.pop()!, { recursive: true, force: true })
    } catch {
      // never mask the assertion that failed
    }
  }
})

function seedDomain(s: ReturnType<typeof openStores>, enabled = false) {
  s.upsertDomain(
    {
      domainId: ORG,
      kind: 'org',
      enabled,
      budgetTokens: 768,
      cap: defaultDomainCap('org'),
      shareCategories: ['CONSTRAINTS'],
    },
    NOW,
  )
  s.addDomainMember(ORG, 'git:company', NOW)
}

describe('/ctx-profile', () => {
  it('says so plainly when the queue is empty', () => {
    const s = store()
    const result = planProfileCommand(s, undefined, NOW)
    expect(result.kind).toBe('success')
    expect(result.text).toContain('no profile candidate is waiting')
  })

  it('lists the pending candidate with its question', () => {
    const s = store()
    gateProfileCandidate(s, { contractCandidateId: 21, content: DIRECTIVE }, NOW)
    const result = planProfileCommand(s, 'list', NOW)
    expect(result.text).toContain('1 candidate(s) waiting')
    expect(result.text).toContain('所有会话')
    expect(result.text).toContain('#1')
  })

  it('confirms without --yes, because that is the action the notice asks for', () => {
    const s = store()
    const queued = gateProfileCandidate(s, { contractCandidateId: 22, content: DIRECTIVE }, NOW).confirmation!
    const result = planProfileCommand(s, `confirm ${String(queued.id)}`, NOW)
    expect(result.kind).toBe('success')
    expect(result.text).toContain('confirmed')
    expect(s.listProfileConfirmations('approved')).toHaveLength(1)
    // Confirming twice is an error, not a second approval.
    expect(planProfileCommand(s, `confirm ${String(queued.id)}`, NOW).kind).toBe('error')
  })

  it('does not reject without --yes, and does with it', () => {
    const s = store()
    const queued = gateProfileCandidate(s, { contractCandidateId: 23, content: DIRECTIVE }, NOW).confirmation!
    const dry = planProfileCommand(s, `reject ${String(queued.id)}`, NOW)
    expect(dry.text).toContain('would reject')
    expect(s.listProfileConfirmations('pending')).toHaveLength(1)

    const applied = planProfileCommand(s, `reject ${String(queued.id)} --yes`, NOW)
    expect(applied.text).toContain('rejected')
    expect(s.listProfileConfirmations('pending')).toEqual([])
    expect(s.listProfileConfirmations('rejected')).toHaveLength(1)
  })

  it('retires profile rows only through a writer, and only with an id', () => {
    const s = store()
    // A read-only or fenced contract yields no writer: refuse, rather than
    // report a retirement that never happened. (The full path — preview, apply,
    // row kept as dismissed, second retirement refused — is walked end to end in
    // tests/strip-drill.spec.ts against a real profile store.)
    const fenced = planProfileCommand(s, 'retire 1 --yes', NOW)
    expect(fenced.kind).toBe('error')
    expect(fenced.text).toContain('not writable')

    expect(planProfileCommand(s, 'retire', NOW).kind).toBe('error')
    expect(planProfileCommand(s, 'frobnicate', NOW).text).toContain('retire <id> --yes')
  })

  it('rejects unknown ids and unknown verbs with usage', () => {
    const s = store()
    expect(planProfileCommand(s, 'show 99', NOW).kind).toBe('error')
    expect(planProfileCommand(s, 'confirm', NOW).kind).toBe('error')
    const unknown = planProfileCommand(s, 'frobnicate', NOW)
    expect(unknown.kind).toBe('error')
    expect(unknown.text).toContain('list | show')
  })
})


