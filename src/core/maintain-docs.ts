/**
 * `maintain-docs`: check that a project's architecture docs still describe it.
 *
 * ## What upstream does, and what is kept
 *
 * `docs-proposals.ts` names two files — `ARCHITECTURE.md` and `STRUCTURE.md` —
 * reads them, and turns what it finds into a PROPOSAL under
 * `.cortexkit/magic-context/docs-update-proposals/`. It never edits the docs
 * themselves: a background task that rewrites architecture documentation
 * unattended is a task whose mistakes are discovered months later, by someone
 * who trusted the file.
 *
 * That shape is kept exactly: propose, never edit. Deduplication is by base hash
 * — a proposal records the sha256 of the docs it was written against, and a new
 * proposal for the same base is not written. Without that, a project whose docs
 * genuinely do not need changing accumulates one identical proposal per night.
 *
 * ## What is NOT kept
 *
 * The file list is a parameter here rather than a constant. Two hardcoded names
 * encode one project's convention; this adapter has no such convention, and a
 * lane that silently never fires because the names are absent is worse than one
 * that says "no docs configured". The default list is upstream's, so a project
 * that does follow it behaves identically.
 *
 * ## What this lane cannot see
 *
 * The proposal prompt is told what changed (a git summary since the docs were
 * last touched) and what the docs claim. It is NOT given the whole repository —
 * that would cost more than the docs are worth on every run. So a proposal is a
 * prompt to a human, and the prompt says so.
 */

import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { runToolLoop, type ToolLoopTools } from './tool-loop.ts'
import type { Journal } from './journal.ts'

/** Upstream's default target list. */
export const DEFAULT_DOC_FILES = ['ARCHITECTURE.md', 'STRUCTURE.md'] as const

/** Where proposals land, relative to the project root (upstream's path). */
export const PROPOSAL_DIR = join('.cortexkit', 'magic-context', 'docs-update-proposals')

export interface MaintainDocsLlm {
  stream(options: {
    readonly provider: string
    readonly model: string
    readonly messages: ReadonlyArray<{ readonly role?: string; readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }> }>
    readonly maxTokens: number
    readonly signal?: AbortSignal
  }): AsyncIterable<unknown>
}

/** What changed in the repository since the docs were last edited. */
export interface DocsChangeSummary {
  /** Files touched since the docs' own last commit, bounded. */
  readonly files: readonly string[]
  /** Why there is no summary, when there is none. */
  readonly unavailable?: string
}

export interface MaintainDocsDeps {
  readonly projectRoot?: string
  readonly docs?: readonly string[]
  readonly llm?: MaintainDocsLlm
  /**
   * Read-only file tools, when the host offers them.
   *
   * Upstream declares this lane `requiresTools: true` — "needs read-only file tools to
   * investigate documentation corrections". Preloading only the doc bodies means the model
   * cannot check a claim the docs make against the code, which is the difference between
   * proposing a correction and guessing one.
   *
   * Absent on a tool-less host: the lane then runs single-shot exactly as before, which is
   * the honest degradation rather than a silent empty answer.
   */
  readonly tools?: ToolLoopTools
  readonly route?: { readonly provider: string; readonly model: string }
  readonly journal?: Journal
  readonly now?: number
  /** Bounded file list in the change summary. */
  readonly maxChangedFiles?: number
  readonly timeoutMs?: number
  /**
   * Reads the change summary. Injected so the lane can be tested without git,
   * and so the host decides whether this repository can answer at all.
   */
  readonly changeSummary?: (projectRoot: string, docPaths: readonly string[]) => Promise<DocsChangeSummary>
  /** Writes the proposal. Injected for the same reason; defaults to the real path. */
  readonly writeProposal?: (projectRoot: string, name: string, body: string, now: number) => string
}

export interface MaintainDocsOutcome {
  /** Doc files that exist and were read. */
  readonly docs: number
  readonly proposed: number
  readonly skipped: number
  readonly reason?: 'no-project-root' | 'no-docs' | 'no-route' | 'no-changes' | 'duplicate'
}

/** Steps the tool loop may take; a doc investigation needs a handful of reads. */
const MAINTAIN_DOCS_TOOL_MAX_STEPS = 10

const MAX_TOKENS = 4_000
const DEFAULT_TIMEOUT_MS = 120_000
const DEFAULT_MAX_CHANGED = 60

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

/** The docs that exist, with their content and hash. */
export function readDocs(projectRoot: string, names: readonly string[]): Array<{ name: string; text: string; hash: string }> {
  const found: Array<{ name: string; text: string; hash: string }> = []
  for (const name of names) {
    const path = join(projectRoot, name)
    if (!existsSync(path)) continue
    try {
      const text = readFileSync(path, 'utf8')
      found.push({ name, text, hash: sha256(text) })
    } catch {
      // An unreadable doc is skipped rather than failing the run: the others may
      // still be maintained.
    }
  }
  return found
}

/** True when a proposal for this exact base already exists. */
export function hasProposalFor(projectRoot: string, docs: readonly { name: string; hash: string }[]): boolean {
  const dir = join(projectRoot, PROPOSAL_DIR)
  if (!existsSync(dir)) return false
  try {
    return readdirSync(dir)
      .filter(name => name.endsWith('.md'))
      .some(name => {
        const body = readFileSync(join(dir, name), 'utf8')
        // Every doc's base must match: a proposal written against one of them
        // does not cover a project whose other doc has since changed.
        return docs.every(doc => body.includes(`Base SHA-256 ${doc.name}: ${doc.hash}`))
      })
  } catch {
    return false
  }
}

export function writeProposalFile(
  projectRoot: string,
  name: string,
  body: string,
  now: number,
): string {
  const dir = join(projectRoot, PROPOSAL_DIR)
  mkdirSync(dir, { recursive: true })
  // Timestamped so two proposals for different bases coexist instead of
  // overwriting each other — the earlier one may still be under review.
  const stamp = new Date(now).toISOString().replace(/[:.]/g, '-')
  const path = join(dir, `${stamp}-${name.replace(/\.md$/, '')}.md`)
  writeFileSync(path, body, 'utf8')
  return path
}

export function buildProposalPrompt(input: {
  readonly docs: readonly { name: string; text: string }[]
  readonly changes: DocsChangeSummary
}): string {
  const changeBlock = input.changes.unavailable !== undefined
    ? `### What changed since the docs were last edited\nNo change summary is available (${input.changes.unavailable}). Judge only what the docs say against what you already know of this repository, and say so where you cannot tell.`
    : `### What changed since the docs were last edited\n${input.changes.files.length === 0 ? 'Nothing.' : input.changes.files.map(file => `- ${file}`).join('\n')}`
  return [
    'You are reviewing project documentation for staleness. You are NOT editing it.',
    'For each document below, decide whether it still describes the project, and if not, write a precise, minimal correction proposal.',
    '',
    changeBlock,
    '',
    ...input.docs.map(doc => `### ${doc.name}\n${doc.text.slice(0, 6_000)}`),
    '',
    '### What to write',
    '- One section per document that needs a change. Quote the CURRENT text you would replace, then the REPLACEMENT.',
    '- If a document is still accurate, say "no change" for it and nothing else.',
    '- Propose nothing you cannot justify from the change list or the document itself. A vague "consider updating the architecture section" wastes the reader\'s time.',
    '- This is a proposal for a human to apply by hand. Do not claim the file has been changed.',
  ].join('\n')
}

/**
 * One maintenance pass: propose, never edit.
 *
 * The order of the guards matters and is the reason this reads as a ladder: a
 * project with no docs must be told so (not silently pass), a project whose docs
 * are unchanged since the last proposal must not write a duplicate, and only
 * then is a model call worth making.
 */
export async function runMaintainDocsTick(deps: MaintainDocsDeps): Promise<MaintainDocsOutcome> {
  const now = deps.now ?? Date.now()
  const base = { docs: 0, proposed: 0, skipped: 0 }
  if (deps.projectRoot === undefined) return { ...base, reason: 'no-project-root' }
  if (deps.llm === undefined || deps.route === undefined) return { ...base, reason: 'no-route' }

  const docs = readDocs(deps.projectRoot, deps.docs ?? DEFAULT_DOC_FILES)
  if (docs.length === 0) {
    // Named, not silent: an empty run and a project with no docs look identical
    // in a summary that only counts proposals.
    deps.journal?.info(
      'dream-maintain-docs',
      `maintain-docs: none of ${(deps.docs ?? DEFAULT_DOC_FILES).join(', ')} exists in this project`,
      { searched: (deps.docs ?? DEFAULT_DOC_FILES).length },
    )
    return { ...base, reason: 'no-docs' }
  }
  if (hasProposalFor(deps.projectRoot, docs)) {
    return { ...base, docs: docs.length, reason: 'duplicate' }
  }

  let changes: DocsChangeSummary = { files: [], unavailable: 'no change summary provider' }
  if (deps.changeSummary !== undefined) {
    try {
      changes = await deps.changeSummary(deps.projectRoot, docs.map(doc => doc.name))
    } catch (error) {
      changes = { files: [], unavailable: error instanceof Error ? error.message : String(error) }
    }
  }
  if (changes.files.length === 0 && changes.unavailable === undefined) {
    // Docs untouched and nothing changed: nothing to propose, and saying so is
    // cheaper than asking a model to confirm it.
    return { ...base, docs: docs.length, reason: 'no-changes' }
  }

  const prompt = buildProposalPrompt({ docs, changes })
  let text = ''
  // Tool mode first: the model may read the code a doc describes before proposing.
  if (deps.tools !== undefined) {
    try {
      const outcome = await runToolLoop({
        llm: deps.llm as unknown as Parameters<typeof runToolLoop>[0]['llm'],
        tools: deps.tools,
        route: deps.route,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: MAX_TOKENS,
        maxSteps: MAINTAIN_DOCS_TOOL_MAX_STEPS,
      })
      deps.journal?.info(
        'dream-maintain-docs',
        `maintain-docs[tool]: ${String(outcome.calls.length)} call(s), `
          + `${String(outcome.text.length)} chars`
          + `${outcome.truncated ? ', hit the step ceiling' : ''}`,
        { calls: outcome.calls.length, chars: outcome.text.length, truncated: outcome.truncated },
      )
      if (outcome.text.trim().length > 0) text = outcome.text
      else if (outcome.truncated) {
        // The ceiling ended the run, not the model: reporting "no changes" here would
        // blame the docs for our budget.
        return { ...base, docs: docs.length }
      }
    } catch (error) {
      deps.journal?.warn(
        'dream-maintain-docs',
        `maintain-docs[tool]: ${error instanceof Error ? error.message : String(error)}`,
      )
    }
  }
  try {
    if (text.length > 0) {
      // The tool loop already answered; nothing more to call.
    } else {
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS)
    try {
      for await (const raw of deps.llm.stream({
        provider: deps.route.provider,
        model: deps.route.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: MAX_TOKENS,
        signal: deadline.signal,
      })) {
        const event = raw as { type?: unknown; text?: unknown }
        if (event.type === 'text-delta' && typeof event.text === 'string') text += event.text
      }
    } finally {
      clearTimeout(timer)
    }
    }
  } catch (error) {
    deps.journal?.warn('dream-maintain-docs', `maintain-docs: call failed: ${error instanceof Error ? error.message : String(error)}`)
    return { ...base, docs: docs.length }
  }

  const trimmed = text.trim()
  // "No change" for every doc is a RESULT, not a failure — and writing a proposal
  // that says nothing would consume the base-hash slot and block the next real one.
  const substantive = trimmed.length > 0
    && !/^no change[.\s]*$/i.test(trimmed)
    && !/^(\s*no change[.\s]*)+$/i.test(trimmed)
  if (!substantive) {
    deps.journal?.info('dream-maintain-docs', `maintain-docs: the model found nothing to change in ${docs.map(d => d.name).join(', ')}`)
    return { ...base, docs: docs.length, reason: 'no-changes' }
  }

  const header = [
    '<!-- Proposed by magic-context `maintain-docs`. Apply by hand if you agree. -->',
    ...docs.map(doc => `Base SHA-256 ${doc.name}: ${doc.hash}`),
    `Proposed at ${new Date(now).toISOString()}`,
    '',
    '---',
    '',
  ].join('\n')
  const write = deps.writeProposal ?? writeProposalFile
  const path = write(deps.projectRoot, docs[0]?.name ?? 'docs', header + trimmed, now)
  deps.journal?.info(
    'dream-maintain-docs',
    `maintain-docs: proposal written for ${docs.map(d => d.name).join(', ')} (${String(changes.files.length)} changed files)`,
    { docs: docs.length, changed: changes.files.length, path },
  )
  void DEFAULT_MAX_CHANGED
  return { ...base, docs: docs.length, proposed: 1 }
}
