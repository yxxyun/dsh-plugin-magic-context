/**
 * `verify`: check memories against the files they name.
 *
 * ## Why this is a second verify and not a replacement
 *
 * `maintenance.ts` already verifies — from the text alone, and its prompt says so:
 * *"you have no file access."* That is the right trade for a sweep that runs
 * every 30 minutes over every project: it is cheap, it catches contradictions
 * and obvious staleness, and it needs nothing but the row.
 *
 * What it structurally cannot catch is the case this task exists for. A memory
 * saying "`director.py:707` gates the aspect ratio" is not checkable by
 * plausibility — the file either still has that line or it does not. 179 of the
 * 493 live memories in the largest project cite files, 345 references in total,
 * and the most-cited name appears 54 times. That is a large, specific,
 * machine-checkable surface sitting outside the sweep's reach.
 *
 * So this task takes the rows that cite files, reads them, and asks the model to
 * judge with the evidence in front of it. Rows with no file reference are left
 * to the maintenance sweep, which is already good at them. The two lanes do not
 * compete: this one's pool is defined by "has a reference", the other's by
 * "is unverified", and the intersection is verified here and skipped there by the
 * per-row skip memory.
 *
 * ## Verdicts are applied HOST-side, and only four ways
 *
 * The model returns one verdict per memory; the host applies it through the
 * contract actions that already exist (`markVerified`, `updateMemory`,
 * `archiveMemory`, `recordVerifySkip`). No new write kind, no content rewritten
 * without the mutation log. A verdict naming a row that was not sent is dropped,
 * so a confused model cannot touch state it was never shown.
 */

import { isAbsolute, relative, resolve } from 'node:path'
import type { Journal } from './journal.ts'
import { LlmDeadlineError, withDeadline } from './llm-deadline.ts'
import { runToolLoop, userMessage, type ToolLoopLlm, type ToolLoopOutcome, type ToolLoopTools } from './tool-loop.ts'
import { gateMemories } from './verify-gate.ts'
import { memoryContentHash, type MemoryRecord, type MemoryWriter } from './memory-write.ts'
import type { LlmSeamMessage } from './types.ts'
import { buildFileIndex, extractFileReferences, gatherEvidence, renderEvidence, type FileEvidence } from './memory-evidence.ts'

export interface VerifyLlm {
  stream(options: {
    readonly provider: string
    readonly model: string
    readonly messages: readonly LlmSeamMessage[]
    readonly maxTokens: number
    readonly sessionId: string
    readonly purpose: 'compaction'
    readonly signal?: AbortSignal
  }): AsyncIterable<unknown>
}

export interface VerifyDeps {
  readonly writer?: MemoryWriter
  readonly identity?: string
  /** Absolute project root the evidence index is built from. */
  readonly projectRoot?: string
  /**
   * Additional trees to search, for the common case where work in one project
   * touches another repository.
   *
   * Searched AFTER the project root, and only to answer "does this file exist
   * somewhere I can see". A filename found in two of these roots stays
   * AMBIGUOUS — two repos with a `lib/guard.ts` is not evidence of anything, and
   * picking one would turn a coincidence into a verdict.
   */
  readonly extraRoots?: readonly string[]
  readonly llm?: VerifyLlm
  /**
   * The tool loop, when the host can grant it. Present ⇒ the model reads the
   * cited files ITSELF instead of being handed every file's text in the prompt.
   *
   * That is the difference between the two modes in one line: the evidence
   * prompt must read every cited file up front, which is why a pool large enough
   * to matter cannot be verified at all today, and why upstream only runs its
   * incremental lane once every memory carries a mapping. A model that can call
   * `read` fetches the two files it needs and skips the rest.
   *
   * Absent ⇒ the evidence prompt below, unchanged. A host without tools still
   * verifies; it just pays for the whole tree.
   */
  readonly tools?: ToolLoopTools
  /**
   * Broad mode: sweep the whole pool, oldest-verified first, ignoring what moved.
   *
   * The lane that catches a WRONG mapping — a memory mapped to a file that never
   * changes is invisible to the incremental gate forever. Supplied by the
   * `verify-broad` task, which also supplies the persisted cycle watermark.
   */
  readonly forceBroad?: boolean
  /**
   * Run one model turn on the host's agent loop.
   *
   * Present when the plugin can reach `agentLoop`/`subagents`; absent in a build without
   * them, which is why the hand-written loop below remains.
   */
  readonly hostTurn?: (request: {
    readonly prompt: string
    readonly allowTools: readonly string[]
    readonly timeoutMs: number
    readonly route?: { readonly provider?: string; readonly model?: string; readonly reasoningEffort?: string }
  }) => Promise<{
    readonly text: string
    readonly report: {
      readonly sessionId: string
      readonly stages: readonly string[]
      readonly allowedTools: readonly string[]
      readonly events: number
      readonly assistantMessages: number
      readonly readback?: string
      readonly route?: string
      readonly error?: string
    }
  }>
  /** The names `hostTurn` may use; the same read-only set the local loop is built from. */
  readonly readOnlyToolNames?: readonly string[]
  readonly broadCycleStartAt?: number
  readonly route?: { readonly provider: string; readonly model: string }
  readonly sessionId: string
  readonly journal: Journal
  readonly now?: () => number
  readonly batchSize?: number
  /**
   * Cap on rows read for the GATE. Omitted = the whole project.
   *
   * A constant 200 sat here and silently bounded the one property this lane exists
   * for: "a verified memory whose file changed comes back into scope". Measured
   * 2026-11-29 on a 913-row project, 713 rows were outside that window and 225 of them
   * cite files — for two thirds of the corpus the gate could never open, and the
   * incremental mechanism was correct but unreachable.
   *
   * Visibility is cheap (one read plus one `git diff` for the whole set); what must
   * stay bounded is the work, which `batchSize` bounds.
   */
  readonly scanLimit?: number
  readonly timeoutMs?: number
}

export interface VerifyOutcome {
  /** Rows citing at least one file (the pool, before batching). */
  readonly pool: number
  readonly scanned: number
  readonly verified: number
  readonly updated: number
  readonly archived: number
  readonly skipped: number
  /**
   * Rows that were sent and got NO verdict back.
   *
   * Upstream requires every input id to appear exactly once in the manifest
   * (verify-prompt.ts:50). That cannot be enforced — a model drops ids — but it can
   * be COUNTED, and the count is the difference between "the run was quiet" and
   * "the model answered for a third of what it was given". The rows themselves are
   * left untouched and come back on the next pass, so the cost of a miss is one
   * repeated read, not a lost memory.
   */
  readonly unanswered: number
  readonly tokensUsed: number
  /** References resolved to an existing file, for the journal's evidence line. */
  readonly referencesFound: number
  readonly referencesMissing: number
  readonly referencesAmbiguous: number
  /** Cited lines that no longer exist in a file that DOES exist — a stronger
   *  staleness signal than `missing`, because the file moved on rather than away. */
  readonly referencesUnreadable: number
  readonly reason?: 'writer-unavailable' | 'read-only' | 'no-route' | 'no-project-root' | 'empty-pool' | 'llm-failed' | 'parse-failed'
}

const DEFAULT_BATCH = 8
/**
 * Output ceiling for one verify call.
 *
 * 16384, not 8192. Measured 2026-11-17 on this machine: four consecutive runs
 * ended `nothing applied: llm-failed` with `tokensUsed: 24188` — input ~16k plus
 * a fully spent 8192 output budget — and zero text deltas. That is the same
 * failure `profile-review` had at 8192 (fixed the same way, and it now returns
 * 5,691 output tokens on a 12-candidate batch): a reasoning model that spends
 * the whole budget thinking emits nothing, so the lane retries forever and the
 * pool never drains.
 *
 * This lane asks for more per candidate than review does — a verdict AND a
 * rewritten `content` for every `stale` row, over up to 16 candidates with file
 * evidence attached — so it needs the larger ceiling, not merely review's.
 */
/**
 * How long a recorded skip suppresses re-checking.
 *
 * Seven days: long enough that a row the model repeatedly declines is not re-asked on
 * every two-hour tick, short enough that a project without git still gets swept. Without
 * an expiry the skip is permanent, and the `full` gate path has no other signal to clear
 * it — measured 2026-11-29 22:53, `verify` returned `empty-pool` on a 913-row project
 * because every candidate carried a live skip.
 */
const VERIFY_SKIP_TTL_MS = 7 * 24 * 60 * 60 * 1000

/** Deadline for one host-driven turn, under the dream lease. */
const VERIFY_TOOL_TIMEOUT_MS = 120_000

/** Tool calls a single verify run may make, stated to the model as its budget. */
const VERIFY_TOOL_CALL_BUDGET = 16

/**
 * Steps the loop may take.
 *
 * A step carries however many calls the model batches — measured at 2 per step — so the
 * ceiling must exceed `VERIFY_TOOL_CALL_BUDGET / 2`, or the budget can never be reached and
 * the ceiling silently becomes the real limit. Measured 2026-11-30 08:03: 8 steps × 2 calls
 * ended the run with no answer.
 */
const VERIFY_TOOL_MAX_STEPS = 12

/**
 * Output budget for one verify call.
 *
 * 16 384 was measured insufficient on 2026-11-30 08:04: `verify: call failed …
 * (finish max-tokens), maxTokens 16384` — reasoning consumed the whole allowance and not
 * one verdict was written. `compress-cues` hit the same wall at 16 000 and moved to
 * 32 000 for the same reason (`compress-cues.ts:237`, where upstream's own message is
 * quoted: "ran out of output budget while reasoning … set dreamer.maxTokens"). Two lanes
 * failing the same way at the same budget is a lane-independent number, so it is the same
 * number here.
 *
 * Still far below the routed model's own ceiling (`deepseek-v4.1-flash` declares
 * `maxTokens: 128000`).
 */
const VERIFY_MAX_TOKENS = 32_000
/**
 * Wall-clock ceiling for one verify call.
 *
 * 300s, not 120s. Measured 2026-11-17, the run right after the output ceiling
 * went 8192 → 16384: `deadline no terminal event within 120000ms`, `tokensUsed 0`
 * — the stream never even reached its `finish` chunk, so not one usage report
 * arrived. A reasoning model that now has 16,384 tokens to spend spends them:
 * at this lane's generation rate two minutes is roughly 8-10k tokens, so the
 * deadline cut the reply before it could finish. The two ceilings have to move
 * together — raising the output budget alone just moved the failure from
 * "no text deltas" to "deadline".
 *
 * Still under the 5-minute dream tick, so a slow run cannot stack up behind the
 * next one (and the lease would refuse it anyway).
 */
const VERIFY_TIMEOUT_MS = 300_000
const CONTENT_PREVIEW = 700

/**
 * The same job, with the files reachable instead of pasted.
 *
 * Kept separate from `VERIFY_INSTRUCTION` rather than merged: that one tells the
 * model "the evidence below is fact, do not claim anything it does not say",
 * which is wrong here — in this mode the model HAS to go and look, and the
 * instruction that forbids extrapolation would forbid the read.
 */
export const VERIFY_TOOL_INSTRUCTION = [
  'You are auditing project memories for a coding agent. You have read-only tools for reading files, searching their contents, and matching paths — their exact names and parameter names are on the tool definitions; read those definitions and use whichever of them does the job.',
  // The parameter names differ between hosts offering the same ability: the
  // built-in reader takes `file_path`, while a republished one may take `path`.
  // Measured 2026-11-29 on a `dsh-ops` host: `ops_inspect_local_file` requires
  // `path`. A model that assumes one spelling calls the tool and gets an argument
  // error, which reads in the journal exactly like "the model refused to read".
  'Do not assume a parameter name: the same job takes `file_path` on one host and `path` on another. Read the schema you were given.',
  // The requirement is stated as a procedure with an observable first step,
  // because "use them" was not enough in practice.
  //
  // Measured 2026-11-29: four consecutive tool-mode runs emitted 92 text-delta
  // chunks and ZERO tool-call chunks. Naming a first step it has to perform is what
  // turns an invitation into a task.
  // A budget, stated as a number.
  //
  // Measured 2026-11-30 08:03: with no stated limit the model spent all 8 steps on 16
  // tool calls and answered nothing — the ceiling ended the run, not the model. A lane
  // that reads forever is indistinguishable from one that cannot answer.
  `BUDGET: you may make at most ${String(VERIFY_TOOL_CALL_BUDGET)} tool calls in total. `
    + 'Spend them on the memories where a read decides the verdict, then STOP CALLING TOOLS '
    + 'and answer with the verdicts you have. Answering with fewer reads is correct and '
    + 'expected; running out of budget without an answer is a failure.',
  'PROCEDURE — follow it in order, and do not skip step 1:',
  '  1. For each memory that cites a file, read that file (or search for the path/identifier when it is incomplete) and look at the result. Do this BEFORE deciding anything about that memory.',
  '  2. Only then decide its verdict from what you saw.',
  'A verdict written without a tool call for a memory that cites a file is not acceptable: it is a guess wearing a verdict\'s clothes, and this lane exists precisely to replace guesses with reads.',
  'Each memory may cite files. Where it does, READ the cited file (or grep for the identifier it names) before judging it — a claim about a line of code is checkable, and guessing defeats the purpose.',
  'For each memory return one verdict:',
  '- "verified": still accurate. Only after you have looked at what it cites.',
  '- "stale": outdated or partly wrong. Provide the corrected "content" (same style, self-contained, no hedging).',
  '- "wrong": plain incorrect or actively harmful. Provide a short "reason".',
  '- "skip": cannot judge. Use this when a tool came back empty or the reference is too vague to resolve.',
  'A cited file that does NOT exist is evidence, not a verdict: a fact can stay true after its file is renamed, and a memory can describe a DIFFERENT repository than this one. Do not answer "wrong" on absence alone.',
  'A row that cites no file at all: judge it from its text alone. "verified" when the claim is a general statement you can accept, "skip" when the text does not let you tell, and never "wrong" — with no evidence there is nothing that could contradict it.',
  'HARD RULE: when every cited reference is missing or unreadable, you must not answer "wrong". Answer "skip" if the claim is plausible on its own terms, or "stale" with corrected content if the text itself shows the fact changed. An archive is irreversible from here and a mistaken one deletes a fact nobody can find again.',
  'Answer "wrong" only when what you read actively CONTRADICTS the memory — the file exists and its content says something else, or the cited line is past the end of a file that does exist.',
  'An AMBIGUOUS reference (several files share the name) means the memory is imprecise, not wrong. Use glob or grep to narrow it; if you cannot, prefer "skip".',
  // Same rule as the paste-mode instruction: a directive is not a code fact, and
  // the path it names is only where the rule was learned.
  'A BEHAVIORAL DIRECTIVE (when to act, how to work, who decides, tool discipline) can only be "verified" or "skip" — never "stale" and never "wrong". A path named inside a directive does NOT make the directive a code fact, and a file failing to corroborate a rule is never grounds to change or archive it.',
  'Changing or archiving requires a CODE FACT you can positively contradict: an API/symbol/path that no longer exists, or a constant that now holds a different value.',
  'Spend at most three tool calls per memory. If the budget runs out before you can decide, answer "skip" for that one and move on — uncertainty is not evidence of staleness.',
  'Reply with ONLY this JSON object after your investigation, with one entry per memory id you were given:',
  '{"verdicts":[{"id":<number>,"verdict":"verified"|"stale"|"wrong"|"skip","files"?:"path/a.ts,path/b.ts","content"?:"...","reason"?:"..."}]}',
  'On a "verified" verdict, ALWAYS include "files": the complete current set of repository files that back this memory, comma-separated, as you actually checked them. That set replaces the mapping future runs use.',
].join('\n')

export const VERIFY_INSTRUCTION = [
  'You are auditing project memories for a coding agent. Each memory may cite files; where it does, the actual filesystem evidence is given below it.',
  'For each memory return one verdict:',
  '- "verified": still accurate. If the evidence shows the cited file and lines, this means the fact still matches them.',
  '- "stale": outdated or partly wrong. Provide the corrected "content" (same style, self-contained, no hedging).',
  '- "wrong": plain incorrect or actively harmful. Provide a short "reason".',
  '- "skip": cannot judge from what you were given.',
  'Use the evidence as fact about the filesystem — it was read moments ago. Do not claim a file exists or lacks something the evidence does not say.',
  'A cited file that is NOT FOUND is evidence, not a verdict. A fact can stay true after its file is renamed, and a memory can legitimately describe a DIFFERENT repository than the one you are looking at — the project root given above is the only tree searched.',
  'A row with NO "Filesystem evidence" block cites no file at all. Judge it from its text alone: "verified" when the claim is a general statement you can accept, "skip" when the text does not let you tell, and never "wrong" — with no evidence there is nothing that could contradict it.',
  'HARD RULE: when EVERY cited reference is NOT FOUND, you must not answer "wrong". Answer "skip" if the claim is plausible on its own terms, or "stale" with corrected content if you can see from the text that the fact itself has changed. An archive is irreversible from here and a mistaken one deletes a fact nobody can find again.',
  'Answer "wrong" only when the evidence actively CONTRADICTS the memory — a cited file exists but its content says something else, or the cited line is past the end of a file that does exist.',
  'An AMBIGUOUS reference (several files share the name) means the memory is imprecise, not wrong. Prefer "skip" or "stale" with a corrected path only if the memory itself makes the right file clear.',
  // The distinction upstream states at verify-prompt.ts:36 and the one this
  // adapter was missing. A directive ("always X", "never Y", "ask before Z") is
  // not a code fact, so a repository file can neither confirm nor refute it — and
  // the file it NAMES is only an illustration of where the rule was learned.
  // Without this line the model reads "the cited line does not say that" as
  // grounds for a verdict, and archives rules that are still in force.
  'A BEHAVIORAL DIRECTIVE (when to act, how to work, who decides, tool discipline) can only be "verified" or "skip" — never "stale" and never "wrong". A path named inside a directive does NOT make the directive a code fact, and a file failing to corroborate a rule is never grounds to change or archive it.',
  'Changing or archiving requires a CODE FACT the file positively contradicts: an API/symbol/path that no longer exists, or a constant that now holds a different value.',
  'On a "verified" verdict, ALWAYS include "files": the complete current set of repository files that back this memory, comma-separated. It may differ from the mapping you were given if a file moved — report what you actually checked against, because that set is what future runs will use.',
  'Reply with ONLY a JSON object: {"verdicts":[{"id":<number>,"verdict":"verified"|"stale"|"wrong"|"skip","files"?:"path/a.ts,path/b.ts","content"?:"...","reason"?:"..."}]}',
].join('\n')

interface Verdict {
  id: number
  verdict: string
  content?: string
  reason?: string
  /**
   * The backing files the model actually verified against.
   *
   * Upstream requires this on `verified` and states why (verify-prompt.ts:51):
   * "files = the COMPLETE current backing set … It may differ from the given
   * mapping if a file moved — record what you actually verified against."
   *
   * Without it the mapping can only ever be as good as `map-memories`'s regex,
   * and a memory whose file moved is re-verified forever: the map points at the
   * old path, the gate never finds a change there, and the new path is invisible.
   */
  files?: string[]
}

/** Parse the verdict manifest, salvaging a truncated array like the sweep does. */
/**
 * Reparse a JSON string literal that the model escaped by hand.
 *
 * A model asked for JSON usually copies text verbatim, and this corpus is full of
 * Windows paths: `C:\Users\yxx\.dsh\profiles`. In JSON `\U`, `\y`, `\.`, `\p` are
 * invalid escapes, so the whole object fails to parse — and the salvage path
 * below fails with it, because it calls `JSON.parse` on the same text.
 *
 * Measured 2026-11-29: `dir:af36666a8eb6` failed `verify` five times in a row
 * (`proc 16`, `parse-failed`) starting the moment the change gate enlarged its
 * pool from 4 rows to 16. Every one of those rows contains a `C:\` path.
 *
 * The repair is deliberately narrow: a backslash that starts no valid escape gets
 * a second backslash, so the character survives as itself. Nothing is invented,
 * nothing is dropped, and a genuinely malformed object still fails.
 */
export function repairBadJsonEscapes(text: string): string {
  const valid = '"\\/bfnrt'
  let out = ''
  let inString = false
  let escaped = false
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i] as string
    if (inString) {
      if (escaped) {
        // `\u` is only valid in JSON when followed by 4 hex digits; otherwise
        // (e.g. Windows path `C:\users\...`) it is literal text and must be doubled.
        const validUnicode = char === 'u' && /^[0-9a-fA-F]{4}/.test(text.slice(i + 1, i + 5))
        if (!valid.includes(char) && !validUnicode) out += '\\'
        out += char
        escaped = false
        continue
      }
      if (char === '\\') {
        out += char
        escaped = true
        continue
      }
      if (char === '"') inString = false
      out += char
      continue
    }
    if (char === '"') inString = true
    out += char
  }
  return out
}

/**
 * Normalize verification file paths to repo-relative POSIX paths (matching
 * upstream `normalizeVerificationFiles`). Converts backslashes to `/`,
 * relativizes absolute paths inside `projectRoot`, and drops absolute paths
 * outside `projectRoot` so `verify-gate`'s POSIX relative git lookups work.
 */
function normalizeVerdictFiles(files: readonly string[], projectRoot?: string): string[] {
  const out: string[] = []
  const resolvedRoot = projectRoot === undefined || projectRoot.length === 0 ? undefined : resolve(projectRoot)
  for (const raw of files) {
    const trimmed = raw.trim()
    if (trimmed.length === 0) continue
    if (isAbsolute(trimmed) || /^[a-zA-Z]:[\\/]/.test(trimmed)) {
      if (resolvedRoot === undefined) continue
      const rel = relative(resolvedRoot, resolve(trimmed))
      if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel)) continue
      out.push(rel.replace(/\\/g, '/'))
    } else {
      out.push(trimmed.replace(/\\/g, '/').replace(/^\.\//, ''))
    }
  }
  return [...new Set(out)]
}

/**
 * The `files` field, in either shape a model produces.
 *
 * The prompt's example shows a comma-separated attribute (`files="a.ts,b.ts"`)
 * because upstream's manifest is XML; a JSON answer naturally carries an array.
 * Accepting both keeps the field usable without making the prompt teach JSON
 * punctuation instead of the task.
 */
function filesOf(value: unknown): string[] | undefined {
  const raw: unknown[] = Array.isArray(value) ? value : typeof value === 'string' ? value.split(',') : []
  const files = raw
    .filter((item): item is string => typeof item === 'string')
    .map(item => item.trim())
    .filter(item => item.length > 0)
  return files.length === 0 ? undefined : [...new Set(files)]
}

export function parseVerdicts(text: string): Verdict[] {
  const start = text.indexOf('{')
  const end = text.lastIndexOf('}')
  if (start < 0 || end <= start) return []
  const slice = text.slice(start, end + 1)
  let parsed: unknown
  try {
    parsed = JSON.parse(repairBadJsonEscapes(slice))
  } catch {
    const arrayStart = slice.indexOf('[')
    if (arrayStart < 0) return []
    const inner = slice.slice(arrayStart + 1)
    const salvaged: unknown[] = []
    let depth = 0
    let objectStart = -1
    let inString = false
    let escaped = false
    for (let i = 0; i < inner.length; i += 1) {
      const ch = inner[i] as string
      if (inString) {
        if (escaped) escaped = false
        else if (ch === '\\') escaped = true
        else if (ch === '"') inString = false
        continue
      }
      if (ch === '"') inString = true
      else if (ch === '{') {
        if (depth === 0) objectStart = i
        depth += 1
      } else if (ch === '}') {
        depth -= 1
        if (depth === 0 && objectStart >= 0) {
          try {
            salvaged.push(JSON.parse(repairBadJsonEscapes(inner.slice(objectStart, i + 1))))
          } catch {
            /* drop an incomplete tail */
          }
          objectStart = -1
        }
      }
    }
    parsed = { verdicts: salvaged }
  }
  const verdicts = (parsed as { verdicts?: unknown }).verdicts
  if (!Array.isArray(verdicts)) return []
  const out: Verdict[] = []
  for (const item of verdicts) {
    const row = item as { id?: unknown; verdict?: unknown; content?: unknown; reason?: unknown; files?: unknown }
    if (typeof row.id !== 'number' || !Number.isInteger(row.id) || row.id <= 0) continue
    if (typeof row.verdict !== 'string') continue
    out.push({
      id: row.id,
      verdict: row.verdict,
      ...typeof row.content === 'string' && row.content.trim().length > 0 ? { content: row.content.trim() } : {},
      ...typeof row.reason === 'string' && row.reason.trim().length > 0 ? { reason: row.reason.trim() } : {},
      // `files` may arrive as an array or as the comma-separated string the
      // prompt's own example uses; both mean the same set.
      ...filesOf(row.files) === undefined ? {} : { files: filesOf(row.files) as string[] },
    })
  }
  return out
}

function renderRow(row: MemoryRecord, evidenceBlock: string): string {
  const content = row.content.length > CONTENT_PREVIEW ? row.content.slice(0, CONTENT_PREVIEW) + '…' : row.content
  return `- id ${String(row.id)} [${row.category}]: ${content.replace(/\s+/g, ' ')}${evidenceBlock}`
}

async function collectText(
  deps: VerifyDeps,
  prompt: string,
): Promise<
  | { ok: true; text: string; tokensUsed: number; toolResults?: ToolLoopOutcome['results'] }
  | { ok: false; why: string; tokensUsed: number; toolResults?: ToolLoopOutcome['results'] }
> {
  const budgetMs = deps.timeoutMs ?? VERIFY_TIMEOUT_MS
  // Hoisted OUT of the deadline callback so the catch below can still report
  // what the provider already charged. It used to be a closure local, so every
  // timeout returned `tokensUsed: 0` while the provider had burned a full input
  // window — measured 2026-11-17 run #41: `deadline no terminal event within
  // 120000ms`, `tokensUsed 0`, actual input ~16k. `dream-runner.ts:319` decides
  // whether a run overspent by comparing THIS number to the task's budget, so a
  // hard 0 does not mean "free", it means "the ceiling cannot trigger" (code
  // analysis P0-5).
  let tokensUsed = 0
  try {
    return await withDeadline(async (signal) => {
      const byIndex = new Map<number, string>()
      let finishKind: string | undefined
      const chunks = deps.llm!.stream({
        provider: deps.route!.provider,
        model: deps.route!.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: prompt }] }],
        maxTokens: VERIFY_MAX_TOKENS,
        sessionId: deps.sessionId,
        purpose: 'compaction',
        signal,
      })
      for await (const raw of chunks) {
        const chunk = raw as { type: string; index?: number; text?: string }
        if (chunk.type === 'text-delta' && typeof chunk.index === 'number' && typeof chunk.text === 'string') {
          byIndex.set(chunk.index, (byIndex.get(chunk.index) ?? '') + chunk.text)
        } else if (chunk.type === 'usage') {
          const reported = (raw as { usage?: Record<string, unknown> }).usage
          for (const value of Object.values(reported ?? {})) {
            if (typeof value === 'number') tokensUsed += value
          }
        } else if (chunk.type === 'finish') {
          const reason = (raw as { reason?: { kind?: string; failure?: { message?: string; code?: string } } }).reason
          finishKind = reason?.kind
          if (reason !== undefined && (reason.kind === 'error' || reason.kind === 'aborted')) {
            const detail = reason.failure?.message ?? reason.failure?.code
            return {
              ok: false as const,
              why: `stream finished (${reason.kind})${detail === undefined ? '' : `: ${detail}`}`,
              tokensUsed,
            }
          }
        }
      }
      const text = [...byIndex.entries()].sort(([a], [b]) => a - b).map(([, value]) => value).join('')
      if (text.length === 0) {
        // Naming the finish reason is the difference between "the model said
        // nothing" and "the stream ended before it could": `max-tokens` means
        // the ceiling cut it off mid-reasoning, `stop` with no deltas means an
        // empty reply. Without it the only visible symptom was a bare
        // "no text deltas" and the cause had to be inferred from `tokensUsed`.
        return {
          ok: false as const,
          why: `stream produced no text deltas`
            + (finishKind === undefined ? ' (stream never reported finish)' : ` (finish ${finishKind})`)
            + `, maxTokens ${String(VERIFY_MAX_TOKENS)}`,
          tokensUsed,
        }
      }
      return { ok: true as const, text, tokensUsed }
    }, budgetMs)
  } catch (error) {
    return {
      ok: false,
      why: error instanceof LlmDeadlineError
        ? `deadline ${error.message} (after ${String(tokensUsed)} accounting tokens)`
        : error instanceof Error ? error.message : String(error),
      // Whatever usage chunks arrived before the abort. Often still 0 (the
      // provider reports at the end), but a partial stream is not free and
      // reporting it as such is the bug, not the missing detail.
      tokensUsed,
    }
  }
}

/**
 * Resolve each reference across every root, preferring the project's own tree.
 *
 * The merge rule, and why it is not "first hit wins":
 *
 *  - exactly one root finds it  → `found`, with that root's relative path;
 *  - no root finds it           → `missing` (the real answer — the file is gone
 *                                 from everywhere this host can see);
 *  - two or more roots find it  → `ambiguous`, listing all of them. A `lib/guard.ts`
 *                                 in two repositories is a coincidence, not
 *                                 evidence; resolving it either way would turn
 *                                 that coincidence into a verdict.
 *
 * Order matters only for reporting: the project root's hit is the one a reader
 * expects to see, and it wins ties against extra roots for `found`-with-one-hit.
 */
/**
 * The tool-mode call: same return shape as `collectText`, different engine.
 *
 * It reports `ok` only when the loop actually finished; a loop cut off by the
 * step ceiling still yields text, and applying verdicts parsed from an
 * interrupted investigation would be applying a half-read answer.
 */
async function collectTextWithTools(
  deps: VerifyDeps,
  prompt: string,
): Promise<
  | { ok: true; text: string; tokensUsed: number; toolResults?: ToolLoopOutcome['results'] }
  | { ok: false; why: string; tokensUsed: number; toolResults?: ToolLoopOutcome['results'] }
> {
  // Order: the LOCAL loop first, then the host turn, then pasted evidence.
  //
  // The local loop is the one with runtime evidence of doing the job: measured
  // 2026-11-30 01:18, `ops_glob` returned 4 019 characters with `isError: false` and
  // `hasToolSet: true` — a dream tick reading a real file. The host-turn path is
  // implemented and reachable (all seven stages complete, route applied) but its child
  // session still produces no messages, so preferring it would trade a working read for
  // an experimental one.
  const useHostTurn = deps.hostTurn
  const tools = deps.tools
  if (tools === undefined || deps.llm === undefined || deps.route === undefined) {
    return { ok: false, why: 'tool loop requested but no tools or route', tokensUsed: 0 }
  }
  try {
    const outcome = await runToolLoop({
      llm: deps.llm as unknown as ToolLoopLlm,
      tools,
      route: deps.route,
      messages: [userMessage(prompt)],
      maxTokens: VERIFY_MAX_TOKENS,
      ...deps.sessionId === undefined ? {} : { sessionId: deps.sessionId },
      maxSteps: VERIFY_TOOL_MAX_STEPS,
      // One journal line per step, carrying the event types the provider actually
      // emitted. Two shape mismatches in this loop each cost a restart to find
      // because nothing recorded them; the sequence is what makes the third one
      // (if any) a single read instead of another round of guessing.
      onStep: (step) => {
        deps.journal.info(
          'dream-verify',
          `verify[tool] step ${String(step.index)}: ${String(step.calls)} call(s), `
            + `${String(step.textChars)} text chars, events [${step.eventTypes.join(' ')}]`
            + `${step.finishKind === undefined ? '' : ` finish=${step.finishKind}`}`
            + `${step.finishFailure === undefined ? '' : ` failure=${step.finishFailure}`}`,
          {
            step: step.index, calls: step.calls, textChars: step.textChars,
            eventTypes: step.eventTypes,
            ...step.finishKind === undefined ? {} : { finishKind: step.finishKind },
            ...step.finishFailure === undefined ? {} : { finishFailure: step.finishFailure },
            ...step.requestShape === undefined ? {} : { requestShape: step.requestShape },
          },
        )
      },
    })
    // The local loop read the files but the model answered nothing (`finish=error`).
    // Try the host's own turn before giving up on tools entirely: it owns the request
    // shape, so it cannot disagree with it the way our assembly did.
    if (useHostTurn !== undefined && outcome.text.trim().length === 0) {
      const turn = await useHostTurn({
        prompt,
        allowTools: deps.readOnlyToolNames ?? [],
        timeoutMs: VERIFY_TOOL_TIMEOUT_MS,
        ...deps.route === undefined ? {} : {
          route: {
            provider: deps.route.provider,
            model: deps.route.model,
          },
        },
      })
      deps.journal.info(
        'dream-verify',
        `verify[tool] host turn: ${String(turn.report.stages.join(' → '))}, `
          + `${String(turn.text.length)} chars`
          + `${turn.report.route === undefined ? '' : `, route ${turn.report.route}`}`
          + `${turn.report.error === undefined ? '' : `, error ${turn.report.error}`}`,
        { ...turn.report },
      )
      if (turn.text.trim().length > 0) return { ok: true, text: turn.text, tokensUsed: 0 }
    }
    if (outcome.truncated) {
      return {
        ok: false,
        why: `tool loop hit the ${String(VERIFY_TOOL_MAX_STEPS)}-step ceiling while still calling tools `
          + `(${String(outcome.calls.length)} calls, last text ${String(outcome.text.length)} chars)`,
        tokensUsed: 0,
      }
    }
    // Empty text with calls means the model spent its whole turn fetching and
    // never answered. Naming that separately from "answered in the wrong shape"
    // matters: one is a step-budget problem, the other a prompt problem, and the
    // generic `manifest unparsable` line cannot tell them apart. Measured
    // 2026-11-29 13:14:51, the first live tool-mode run: 16 memories,
    // `tokensUsed 0`, `manifest unparsable`, and no way to see which had happened.
    if (outcome.text.trim().length === 0) {
      return {
        ok: false,
        why: `tool loop finished with no answer: ${String(outcome.steps.length)} steps, `
          + `${String(outcome.calls.length)} tool calls, last step empty`,
        tokensUsed: 0,
        // The evidence the model had when it stopped. Without it "the model gave up"
        // and "the tools returned nothing" are the same journal line.
        toolResults: outcome.results,
      }
    }
    return { ok: true, text: outcome.text, tokensUsed: 0 }
  } catch (error) {
    return { ok: false, why: error instanceof Error ? error.message : String(error), tokensUsed: 0 }
  }
}

/** Enough for locate-then-read on a few memories, not enough to wander. */



function mergeAcrossRoots(
  references: ReturnType<typeof extractFileReferences>,
  indexes: ReadonlyArray<{ root: string; index: ReturnType<typeof buildFileIndex> }>,
): FileEvidence[] {
  if (indexes.length === 0) return []
  if (indexes.length === 1) {
    const only = indexes[0] as { root: string; index: ReturnType<typeof buildFileIndex> }
    return gatherEvidence(references, only.index.index, { root: only.root })
  }
  // Gather per root, then merge reference by reference (the arrays are aligned
  // because every call gets the same reference list and the same maxReferences).
  const perRoot = indexes.map(entry => gatherEvidence(references, entry.index.index, { root: entry.root }))
  const merged: FileEvidence[] = []
  const width = perRoot[0]?.length ?? 0
  for (let i = 0; i < width; i += 1) {
    const column = perRoot.map(rows => rows[i]).filter((row): row is FileEvidence => row !== undefined)
    const found = column.filter(row => row.status === 'found')
    if (found.length === 1) {
      merged.push(found[0] as FileEvidence)
      continue
    }
    if (found.length > 1) {
      merged.push({
        reference: (found[0] as FileEvidence).reference,
        status: 'ambiguous',
        candidates: found.map(row => row.path ?? '?').slice(0, 5),
      })
      continue
    }
    // No root found it: report missing, unless one root could at least open it.
    const unreadable = column.find(row => row.status === 'unreadable')
    if (unreadable !== undefined) {
      merged.push(unreadable)
      continue
    }
    const ambiguous = column.find(row => row.status === 'ambiguous')
    if (ambiguous !== undefined) {
      merged.push(ambiguous)
      continue
    }
    const first = column[0]
    if (first !== undefined) merged.push(first)
  }
  return merged
}

/**
 * One verify run. Never throws.
 *
 * The pool is "unverified rows that cite at least one file", scanned from the
 * writer's unverified window. A row with no reference is not this task's
 * business, and counting it as scanned would make the run look like it did less
 * than it did.
 */
export async function runVerifyTick(deps: VerifyDeps): Promise<VerifyOutcome> {
  const now = (deps.now ?? Date.now)()
  const writer = deps.writer
  const identity = deps.identity
  const base = { pool: 0, scanned: 0, verified: 0, updated: 0, archived: 0, skipped: 0, unanswered: 0, tokensUsed: 0, referencesFound: 0, referencesMissing: 0, referencesAmbiguous: 0, referencesUnreadable: 0 }
  const stop = (reason: VerifyOutcome['reason'], extra: Partial<VerifyOutcome> = {}): VerifyOutcome => ({ ...base, ...extra, reason })
  if (writer === undefined || identity === undefined || identity.length === 0) return stop('writer-unavailable')
  if (writer.status.readOnly === true) return stop('read-only')
  if (deps.llm === undefined || deps.route === undefined) return stop('no-route')
  if (deps.projectRoot === undefined || deps.projectRoot.length === 0) return stop('no-project-root')

  // The pool is not "unverified rows": it is "rows that need a look", which
  // includes verified rows whose CODE moved. `unverifiedOnly` answered the first
  // half and made the second unreachable — a memory could say
  // "director.py:707 gates the aspect ratio", stay byte-identical, and never be
  // looked at again while the file was rewritten three times.
  const scanLimit = deps.scanLimit
  const all = scanLimit === undefined
    ? writer.listMemories(identity, { now })
    : writer.listMemories(identity, { now, limit: scanLimit })
  const mappings = all.length === 0 ? new Map<number, readonly string[]>() : writer.memoryFileMappings(identity, all.map(row => row.id))
  // `verifiedAt` per row: the gate compares each memory's own verification time,
  // because two rows verified a week apart have different "since" windows.
  const verifiedAtById = new Map<number, number>()
  for (const row of all) {
    const at = typeof row.verifiedAt === 'number' ? row.verifiedAt : 0
    if (at > 0) verifiedAtById.set(row.id, at)
  }
  const gate = deps.projectRoot === undefined || all.length === 0
    ? { inScope: all.map(row => row.id), fresh: [] as number[], reason: 'full' as const }
    : await gateMemories({
      projectDirectory: deps.projectRoot,
      now,
      // A row with no mapping row is mapped-but-unknown, so it goes in scope:
      // `memoryFileMappings` omits ids with no rows at all, and treating those
      // as "file-independent" would silently retire every unmapped memory.
      memories: all.map(row => ({
        id: row.id,
        verifiedAt: verifiedAtById.get(row.id) ?? 0,
        files: mappings.get(row.id) ?? ['__unmapped__'],
      })),
      ...deps.forceBroad === true ? {
        forceBroad: true,
        ...deps.broadCycleStartAt === undefined ? {} : { cycleStartAt: deps.broadCycleStartAt },
        limit: deps.batchSize ?? DEFAULT_BATCH,
      } : {},
    })
  const inScope = new Set(gate.inScope)
  // Fallback to the OLD rule when the gate could not do its job.
  //
  // `gate.reason === 'full'` means git was unavailable (not a repository, no
  // HEAD) and every row came back in scope. Taking that literally would re-check
  // the whole pool on every tick — and in DSH many projects are conversation
  // directories, not repositories, so "unavailable" is the common case, not the
  // edge. In that situation the content-hash skip is the only signal available,
  // and it is the one that was in use before the gate existed.
  const window = gate.reason === 'full'
    ? all.filter(row => (verifiedAtById.get(row.id) ?? 0) === 0)
    : all.filter(row => inScope.has(row.id))
  // Remembered skips apply ONLY when the gate had no evidence signal to offer.
  //
  // `gate.reason === 'full'` means git was unavailable, so `inScope` is "everything" and
  // the content hash is the only thing that can decide. In every other case `inScope`
  // means the cited files CHANGED, and upstream's rule (`verify-gate.ts:254`: "never
  // verified, or skipped evidence changed") re-includes exactly those rows — a skip
  // recorded against old evidence must not survive new evidence.
  //
  // Measured 2026-11-29 21:55: the incremental gate put 341 rows in scope and every one
  // of them was skipped by a remembered hash, so the lane reported "nothing needs a look"
  // on a project where 341 memories cited files that had just moved. That is the one
  // behaviour the incremental mechanism exists to provide, inverted into a permanent
  // latch.
  const skipStates = gate.reason !== 'full' || window.length === 0
    ? undefined
    : writer.verifySkipState(identity, window.map(row => row.id))
  const citing: Array<{ row: MemoryRecord; references: ReturnType<typeof extractFileReferences> }> = []
  for (const row of window) {
    // A remembered skip is stepped over: the sweep already established that the
    // text alone cannot decide, and adding evidence does not help when the
    // problem was the claim, not the file. The hash is re-checked, so a rewritten
    // memory loses its skip.
    // A skip expires. Without an expiry it is permanent, and in the `full` path (git
    // unavailable) there is no other signal to clear it — so a row skipped once would
    // never be verified again, which is exactly what `empty-pool` on a 913-row project
    // meant at 2026-11-29 22:53.
    //
    // The broad lane exists to re-check rows "not visited this cycle", so periodic
    // re-checks are part of the design; the TTL gives a skipped row that same second
    // chance instead of opting it out forever.
    const skip = skipStates?.get(row.id)
    if (skip !== undefined
      && skip.hash === memoryContentHash(row.content)
      && now - skip.at < VERIFY_SKIP_TTL_MS) continue
    citing.push({ row, references: extractFileReferences(row.content) })
    if (citing.length >= (deps.batchSize ?? DEFAULT_BATCH)) break
  }
  if (citing.length === 0) {
    deps.journal.info('dream-verify', 'verify: nothing needs a look', {
      pool: all.length,
      inScope: window.length,
      fresh: gate.fresh.length,
      gate: gate.reason,
    })
    return { ...base, pool: all.length, reason: 'empty-pool' }
  }

  // One index per root, built once. A root that truncates is reported: an index
  // that silently stops early makes absent files look like they never existed,
  // which is exactly the misreading this task is supposed to avoid.
  const roots = [deps.projectRoot, ...(deps.extraRoots ?? []).filter(root => root !== deps.projectRoot)]
  const indexes: Array<{ root: string; index: ReturnType<typeof buildFileIndex> }> = []
  for (const root of roots) {
    const built = buildFileIndex(root)
    if (built.truncated) {
      deps.journal.warn('dream-verify', `verify: index for ${root} hit its file ceiling; references beyond it read as missing`, {
        root,
        scanned: built.scanned,
      })
    }
    indexes.push({ root, index: built })
  }

  let referencesFound = 0
  let referencesMissing = 0
  let referencesAmbiguous = 0
  let referencesUnreadable = 0
  const blocks: string[] = []
  /** The same rows with their evidence pasted, for the tool-mode fallback. */
  const blocksWithEvidence: string[] = []
  /**
   * Per-row evidence tally. Kept so the apply step can refuse an archive that
   * rests on nothing but absence — see the `wrong` branch below.
   */
  const evidenceByRow = new Map<number, { found: number; missing: number; ambiguous: number; unreadable: number }>()
  for (const entry of citing) {
    const evidence = mergeAcrossRoots(entry.references, indexes)
    let found = 0
    let missing = 0
    let ambiguous = 0
    let unreadable = 0
    for (const item of evidence) {
      if (item.status === 'found') {
        referencesFound += 1
        found += 1
      } else if (item.status === 'missing') {
        referencesMissing += 1
        missing += 1
      } else if (item.status === 'ambiguous') {
        referencesAmbiguous += 1
        ambiguous += 1
      } else {
        // UNREADABLE means the file EXISTS but the cited lines could not be read
        // (a line number past the end, a permission error). That is evidence —
        // the file is there and does not say what the memory claims — so it must
        // be counted apart from absence.
        referencesUnreadable += 1
        unreadable += 1
      }
    }
    evidenceByRow.set(entry.row.id, { found, missing, ambiguous, unreadable })
    // Both shapes are built: tool mode names the files and lets the model read,
    // while the fallback below needs the text. Rendering evidence the tool-mode
    // prompt does not use costs no tokens — only this join happens at send time —
    // and it means a failed tool run can retry without re-reading the filesystem.
    const evidenceText = renderEvidence(evidence)
    blocks.push(renderRow(entry.row, deps.tools === undefined ? evidenceText : ''))
    if (deps.tools !== undefined) blocksWithEvidence.push(renderRow(entry.row, evidenceText))
  }

  const instruction = deps.tools === undefined ? VERIFY_INSTRUCTION : VERIFY_TOOL_INSTRUCTION
  const prompt = instruction
    + `\n\nProject identity: ${identity}`
    + `\nProject root: ${deps.projectRoot}`
    + `\nMemories (${String(citing.length)}):\n`
    + blocks.join('\n')
  // Tool mode first, paste mode as a fallback.
  //
  // The fallback is not politeness: tool mode is new (2026-11-29) and its first
  // live run returned a manifest that did not parse, leaving sixteen memories
  // unverified. A lane that can fail that way must not be the only way to verify
  // — the paste prompt is known to work, and paying its token cost is strictly
  // better than applying nothing.
  let call = deps.tools === undefined
    ? await collectText(deps, prompt)
    : await collectTextWithTools(deps, prompt)
  // Fall back whenever the tool attempt produced nothing usable — not only when it
  // reported "no answer".
  //
  // The old condition matched one `why` string, so these all skipped the fallback
  // and applied nothing:
  //   "hit the N-step ceiling while still calling tools"  (a real failure mode)
  //   "requested but no tools or route"                   (a mount problem)
  //   any provider error surfacing through the loop
  // A tool run that yields no verdict is a tool run that verified nothing, and the
  // paste path is known to work: paying its token cost beats applying nothing.
  const toolProducedNothing = deps.tools !== undefined
    && (!call.ok || parseVerdicts(call.text).length === 0)
  if (toolProducedNothing) {
    const reason = call.ok ? 'manifest unparsable' : call.why
    // Record what the tool attempt actually produced, not just that it failed.
    //
    // Measured 2026-11-29: the tool lane returned 92 text-delta events with zero
    // tool calls and 451 characters of prose, then the paste fallback verified
    // three memories. The run LOOKED healthy (items_changed 3) while the tool
    // path had produced nothing at all — and the journal said only "manifest
    // unparsable", which is also what a truncated answer and an empty answer
    // report. Those three need different fixes.
    deps.journal.warn('dream-verify', `verify: tool mode produced nothing: ${reason}`, {
      candidates: citing.length,
      tokensUsed: call.tokensUsed,
      answerChars: call.ok ? call.text.length : 0,
      answerHead: call.ok ? call.text.slice(0, 400) : '',
      hasBrace: call.ok ? call.text.includes('{') : false,
      // What the tools actually returned. Two calls and then silence reads very
      // differently depending on whether those calls produced 0 chars each or a
      // thousand chars the model read and ignored — and only this field says which.
      toolResults: call.toolResults ?? [],
    })
    // `blocksWithEvidence` was built during the same filesystem pass, so this retry
    // re-reads nothing.
    const fallbackPrompt = VERIFY_INSTRUCTION
      + `\n\nProject identity: ${identity}`
      + `\nProject root: ${deps.projectRoot}`
      + `\nMemories (${String(citing.length)}):\n`
      + blocksWithEvidence.join('\n')
    deps.journal.info('dream-verify', `verify: tool mode produced nothing (${reason}); falling back to pasted evidence`)
    call = await collectText(deps, fallbackPrompt)
  }
  if (!call.ok) {
    deps.journal.warn('dream-verify', `verify: call failed, nothing applied: ${call.why}`, {
      candidates: citing.length,
      tokensUsed: call.tokensUsed,
    })
    return {
      ...base,
      scanned: citing.length,
      tokensUsed: call.tokensUsed,
      referencesFound,
      referencesMissing,
      referencesAmbiguous,
      referencesUnreadable,
      reason: 'llm-failed',
    }
  }

  const verdicts = parseVerdicts(call.text)
  if (verdicts.length === 0) {
    // Record WHAT came back, not just that parsing failed.
    //
    // `manifest unparsable` covers at least three different causes and they need
    // different fixes: an empty answer (the provider sent no text-delta), prose
    // with no JSON (the prompt lost the format instruction), or JSON that still
    // will not parse (an escaping or truncation problem the repair did not reach).
    // Without the text, every one of them looks the same in the journal — which is
    // how three runs on three projects could fail while `tokensUsed` reported 0.
    deps.journal.warn('dream-verify', 'verify: manifest unparsable, nothing applied', {
      candidates: citing.length,
      tokensUsed: call.tokensUsed,
      answerChars: call.text.length,
      answerHead: call.text.slice(0, 240),
      hasBrace: call.text.includes('{'),
      parseDetail: verdicts.length === 0 && call.text.length === 0 ? 'empty-answer' : 'no-verdicts',
    })
    return {
      ...base,
      scanned: citing.length,
      tokensUsed: call.tokensUsed,
      referencesFound,
      referencesMissing,
      referencesAmbiguous,
      referencesUnreadable,
      reason: 'parse-failed',
    }
  }

  const known = new Map(citing.map(entry => [entry.row.id, entry.row] as const))
  const verifiedIds: number[] = []
  let updated = 0
  let archived = 0
  let skipped = 0
  for (const verdict of verdicts) {
    const row = known.get(verdict.id)
    // A verdict for a row that was not sent is dropped: the model was not shown
    // that content, so it cannot have judged it.
    if (row === undefined) continue
    if (verdict.verdict === 'verified') {
      verifiedIds.push(row.id)
      // Re-record the backing set when the model reported one it actually read.
      //
      // This is the only path by which a WRONG mapping heals: `map-memories`
      // resolves paths from text with a regex, so a file that moved leaves the map
      // pointing at a path that no longer exists, the gate finds no change there,
      // and the memory is re-verified forever without ever being corrected.
      // Upstream requires it for exactly this reason (verify-prompt.ts:51).
      if (verdict.files !== undefined) {
        const normalizedFiles = normalizeVerdictFiles(verdict.files, deps.projectRoot)
        if (normalizedFiles.length > 0) {
          writer.recordMemoryMapping({
            identity,
            memoryId: row.id,
            files: normalizedFiles,
            now,
            origin: 'host',
          })
        }
      }
    } else if (verdict.verdict === 'stale' && verdict.content !== undefined) {
      const result = writer.updateMemory({ identity, id: row.id, content: verdict.content })
      if (result.ok) updated += 1
    } else if (verdict.verdict === 'wrong') {
      // An archive is irreversible from here, so absence of evidence is not
      // enough to justify one. If every reference the memory made was simply NOT
      // FOUND, the model is inferring staleness from a missing file — which also
      // happens when the memory describes a DIFFERENT repository than the one
      // searched. Measured 2026-11-17: this archived a correct memory whose three
      // cited files lived in a sibling repo.
      //
      // Downgrading to `skip` keeps the row (and remembers the skip against its
      // content hash), so an edit or a later run can still decide.
      // `tally` is undefined for a row that cites no file at all, and `missing
      // === 0` covers the same case: either way the model had no evidence to
      // contradict, so an archive would rest on nothing.
      // Absence means: no reference was FOUND and none was UNREADABLE. A row
      // citing no file at all, a row whose files are all missing, and a row whose
      // names are all ambiguous all qualify — in each case the model had nothing
      // to read, so an archive would rest on nothing.
      //
      // UNREADABLE is deliberately excluded from that set: a file that exists but
      // does not contain the cited lines IS a contradiction, and archiving on it
      // is the point of this task.
      const tally = evidenceByRow.get(row.id)
      const absenceOnly = tally === undefined || (tally.found === 0 && tally.unreadable === 0)
      if (absenceOnly) {
        skipped += 1
        writer.recordVerifySkip({
          identity, id: row.id, contentHash: memoryContentHash(row.content), at: now,
        })
        deps.journal.warn('dream-verify', `verify: downgraded an archive to skip for #${String(row.id)} (no evidence to contradict it)`, {
          id: row.id,
          modelReason: verdict.reason ?? null,
          missing: tally?.missing ?? 0,
        })
        continue
      }
      const result = writer.archiveMemory({ identity, id: row.id, reason: verdict.reason ?? 'verify-wrong' })
      if (result.ok) archived += 1
    } else {
      skipped += 1
      // Remember the skip against the CURRENT content hash, so an edit re-opens
      // the row instead of parking it forever.
      writer.recordVerifySkip({
        identity, id: row.id, contentHash: memoryContentHash(row.content), at: now,
      })
    }
  }
  const verified = verifiedIds.length > 0 ? writer.markVerified(identity, verifiedIds, now) : 0
  // Stamp `memory_verifications.verified_at` alongside `memories.verified_at`
  // (upstream `recordMemoryVerifications`): previously `recordMemoryVerification`
  // had zero callers and all 5,305 rows stayed at `verified_at = 0`.
  for (const memoryId of verifiedIds) {
    writer.recordMemoryVerification?.({ identity, memoryId, now })
  }
  // Ids the model was given and said nothing about.
  //
  // Upstream requires one verdict per input id (verify-prompt.ts:50); a model that
  // answers for a third of the batch is invisible in every other number here,
  // because the other numbers count what it DID say. Those rows are not marked
  // verified, so they return on the next pass — the cost is a repeated read, and
  // the count is what makes the cost visible.
  const answered = new Set(verdicts.filter(verdict => known.has(verdict.id)).map(verdict => verdict.id))
  const unanswered = citing.filter(entry => !answered.has(entry.row.id)).length

  deps.journal.info(
    'dream-verify',
    `verify: ${String(verified)} verified, ${String(updated)} rewritten, ${String(archived)} archived, ${String(skipped)} skipped`
      + (unanswered === 0 ? '' : `, ${String(unanswered)} of ${String(citing.length)} UNANSWERED`),
    {
      scanned: citing.length,
      verified, updated, archived, skipped, unanswered,
      referencesFound, referencesMissing, referencesAmbiguous, referencesUnreadable,
      tokensUsed: call.tokensUsed,
    },
  )
  return {
    pool: window.length,
    scanned: citing.length,
    verified,
    updated,
    archived,
    skipped,
    unanswered,
    tokensUsed: call.tokensUsed,
    referencesFound,
    referencesMissing,
    referencesAmbiguous,
    referencesUnreadable,
  }
}
