/**
 * `/ctx-profile` and `/ctx-global` — the command surface (WP12).
 *
 * Once Magic Context's dashboard is gone there is no UI left, so the whole
 * operating loop has to fit in commands: answer the profile-confirmation queue,
 * and manage the global domains. Two rules shape every handler here:
 *
 *  1. **Reads are free, writes are explicit.** A mutating subcommand prints what
 *     it would do and does nothing until `--yes` is present. Destructive verbs
 *     (disable / remove / reject) are the ones that matter; the flag is required
 *     for all of them rather than only some, so the habit is uniform.
 *  2. **Every answer is a sentence a human can act on.** No bare counts: the
 *     queue prints the candidate text, the domain list prints the derived cap
 *     next to the budget it came from.
 *
 * The planning functions are separated from host registration and take a store
 * directly, so the whole surface is testable without a host.
 */
import type { Context } from '@deepseek-ai/cordis'
import type { AdapterStores } from '../core/stores.ts'
import { decideConfirmation, listPendingConfirmations } from '../core/profile-confirmation.ts'

import type { ProfileWriter } from '../core/profile-write.ts'

export interface SurfaceDeps {
  readonly stores: AdapterStores
  /**
   * The shared store's path.
   *
   * `/ctx-global` used this to scan for candidates and to resolve a memory id
   * while promoting. Both subcommands are gone (2026-11-29): sharing is a
   * predicate over `domain_members`, not a copy into a domain path, so there is
   * nothing to detect and nothing to promote. The field stays because the
   * profile command and future readers may still want the path.
   */
  readonly corpusDbPath?: string
  /**
   * WP12/DoD: `/ctx-profile retire` is the user domain's retirement path — the
   * drill found the org lane had one and the profile lane did not. Absent
   * (read-only or fenced contract) ⇒ `retire` says so rather than reporting a
   * retirement that never happened.
   */
  readonly profileWriter?: ProfileWriter
}

type CommandResult = { kind: 'success'; text?: string } | { kind: 'error'; text: string }

/** Narrowed registration surface (keeps the package typecheck standalone). */
type CommandRegistrar = {
  register(definition: {
    name: string
    description: string
    input?: { hint: string }
    handler: (invocation: { readonly rawInput?: string }) => CommandResult
  }): unknown
}

const PROFILE_USAGE = 'list | show <id> | confirm <id> | reject <id> | retire <id> --yes'
const GLOBAL_USAGE = 'domains | create <domain> --kind org|machine | members [<domain>] | enable <domain> | disable <domain> --yes | '
  + 'add <domain> <identity> | remove <domain> <identity> --yes | candidates [<domain>] | '
  + 'promote <memoryId> [--domain <domain>] | detect | approve <candidateId> --yes | reject-candidate <candidateId> --yes | '
  + 'review via ctx_memory action=review_global (approval cards)'

/** Flag value extractor: `--kind org` → 'org'. */
function flagValue(tokens: readonly string[], name: string): string | undefined {
  const index = tokens.indexOf(name)
  return index === -1 || index + 1 >= tokens.length ? undefined : tokens[index + 1]
}

function tokenize(rawInput: string | undefined): string[] {
  return (rawInput ?? '').trim().split(/\s+/).filter(token => token.length > 0)
}

function wantsApply(tokens: readonly string[]): boolean {
  return tokens.includes('--yes') || tokens.includes('-y')
}

function stripFlags(tokens: readonly string[]): string[] {
  return tokens.filter(token => !token.startsWith('-'))
}

function parseId(raw: string | undefined): number | undefined {
  if (raw === undefined) return undefined
  const value = Number(raw)
  return Number.isInteger(value) && value > 0 ? value : undefined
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
export function planProfileCommand(
  store: AdapterStores,
  rawInput: string | undefined,
  now: number,
  profileWriter?: ProfileWriter,
): CommandResult {
  const tokens = stripFlags(tokenize(rawInput))
  const verb = tokens[0] ?? 'list'

  if (verb === 'list') {
    const pending = listPendingConfirmations(store)
    if (pending.length === 0) return { kind: 'success', text: 'Magic Context: no profile candidate is waiting.' }
    const blocks = pending.map(row => `#${String(row.id)}\n${row.question}`)
    return {
      kind: 'success',
      text: [`${String(pending.length)} candidate(s) waiting:`, ...blocks, `Reply with: /ctx-profile ${PROFILE_USAGE}`].join('\n\n'),
    }
  }

  if (verb === 'show') {
    const id = parseId(tokens[1])
    const row = id === undefined
      ? undefined
      : store.listProfileConfirmations().find(candidate => candidate.id === id)
    if (row === undefined) return { kind: 'error', text: `Magic Context: no confirmation #${tokens[1] ?? '?'}.` }
    return { kind: 'success', text: `#${String(row.id)} [${row.state}]\n${row.question}` }
  }

  if (verb === 'confirm') {
    const id = parseId(tokens[1])
    if (id === undefined) return { kind: 'error', text: `Magic Context: /ctx-profile confirm needs an id. Usage: ${PROFILE_USAGE}` }
    const decided = decideConfirmation(store, id, 'approved', now)
    if (decided === undefined) return { kind: 'error', text: `Magic Context: #${String(id)} is not waiting for a decision.` }
    return {
      kind: 'success',
      text: `Magic Context: #${String(id)} confirmed. It is now an approved profile rule and takes effect in every session.\n`
        + 'Promotion into the shared profile happens on the next maintenance tick; nothing is written from this command.',
    }
  }

  if (verb === 'reject') {
    const id = parseId(tokens[1])
    if (id === undefined) return { kind: 'error', text: `Magic Context: /ctx-profile reject needs an id. Usage: ${PROFILE_USAGE}` }
    if (!wantsApply(tokenize(rawInput))) {
      return { kind: 'success', text: `Magic Context: would reject #${String(id)} (add --yes to apply).` }
    }
    const decided = decideConfirmation(store, id, 'rejected', now)
    if (decided === undefined) return { kind: 'error', text: `Magic Context: #${String(id)} is not waiting for a decision.` }
    return { kind: 'success', text: `Magic Context: #${String(id)} rejected. It will never be promoted.` }
  }

  if (verb === 'retire') {
    const id = parseId(tokens[1])
    if (id === undefined) return { kind: 'error', text: `Magic Context: /ctx-profile retire needs a profile id. Usage: ${PROFILE_USAGE}` }
    if (profileWriter === undefined || profileWriter.status.ok !== true) {
      return {
        kind: 'error',
        text: 'Magic Context: the shared profile is not writable right now, so the row was left as it is.',
      }
    }
    const row = profileWriter.listActiveProfiles().find(profile => profile.id === id)
    if (row === undefined) {
      // Distinguishing "not active" from "not writable" matters: an id that is
      // already dismissed must not look like a failed write.
      return { kind: 'error', text: `Magic Context: #${String(id)} is not an active profile row.` }
    }
    if (!wantsApply(tokenize(rawInput))) {
      return {
        kind: 'success',
        text: `Magic Context: would retire #${String(id)} — "${row.content.slice(0, 120)}".\n`
          + 'It would stop being injected in every session, and the removal forces a HARD baseline rebuild '
          + '(the profile digest covers active rows). Add --yes to apply.',
      }
    }
    if (!profileWriter.retireProfile(id, now)) {
      return { kind: 'error', text: `Magic Context: #${String(id)} could not be retired; nothing changed.` }
    }
    return {
      kind: 'success',
      text: `Magic Context: #${String(id)} retired. It no longer renders in <user-profile>, and every session `
        + 'that had it folds its baseline on the next pass (the digest covers active rows). The row itself is '
        + 'kept as dismissed — it is the record of what was once injected.',
    }
  }

  return { kind: 'error', text: `Magic Context: unknown /ctx-profile subcommand '${verb}'. Usage: ${PROFILE_USAGE}` }
}

// ── /ctx-global ────────────────────────────────────────────────────────────

/** Display label for a domain kind (2026-10-25 naming: the axis is AUDIENCE — machine=全局, org=工作). */
function kindLabel(kind: string): string {
  if (kind === 'machine') return '全局'
  if (kind === 'org') return '工作'
  if (kind === 'user') return '画像'
  return kind
}

function domainLine(store: AdapterStores, domain: ReturnType<AdapterStores['listDomains']>[number]): string {
  const members = store.listDomainMembers(domain.domainId).length
  return `- ${domain.domainId} [${domain.kind}·${kindLabel(domain.kind)}] ${domain.enabled ? 'enabled' : 'disabled'}`
    + ` · budget ${String(domain.budgetTokens)} tok · cap ${String(domain.cap)}`
    + ` · shares ${domain.shareCategories.length === 0 ? '(nothing)' : domain.shareCategories.join(', ')}`
    + ` · ${String(members)} member(s)`
}

// ── registration ───────────────────────────────────────────────────────────

export function registerCtxProfileCommand(ctx: Context, deps: SurfaceDeps): void {
  const commands = (ctx as unknown as { get(name: string): unknown }).get('commands') as CommandRegistrar | undefined
  if (commands === undefined) {
    ctx.logger.warn('magic-context dsh adapter: commands service not mounted; /ctx-profile unavailable')
    return
  }
  commands.register({
    name: 'ctx-profile',
    description: 'Magic Context: answer the profile-confirmation queue (directive-shaped candidates need you).',
    input: { hint: PROFILE_USAGE },
    handler: invocation => planProfileCommand(deps.stores, invocation.rawInput, Date.now(), deps.profileWriter),
  })
}

