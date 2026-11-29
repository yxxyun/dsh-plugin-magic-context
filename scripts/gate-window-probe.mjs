/**
 * The tier-2 criterion, measured on the real corpus instead of the scheduler.
 *
 * "A memory that has already been verified, whose cited file is edited (memory text
 * unchanged), must re-enter the verification pool." The claim is a before/after: with no
 * edit it is NOT in scope, with an edit it IS.
 *
 * This drives `gateMemories` against the real `memories.db` and the real git checkout,
 * because waiting for the two-hour scheduler gave no sample at all — and a criterion that
 * needs luck to observe is not measured.
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { gateMemories } from '../lib/core/verify-gate.js'

const PROJECT = process.env.PROBE_PROJECT ?? 'dir:af36666a8eb6'
const STORE = 'C:/Users/yxx/.local/share/cortexkit/magic-context-dsh-poc/memories.db'
const REPO = process.env.PROBE_REPO ?? 'C:/data/code/dsh-plugin-magic-context'

function filesByMemory() {
  const db = new DatabaseSync(STORE, { readOnly: true })
  const rows = db.prepare(
    `SELECT v.memory_id AS id, v.file_path AS file
       FROM memory_verifications v JOIN memories p ON p.id = v.memory_id
      WHERE p.project_path = ? AND v.file_path <> ''`,
  ).all(PROJECT)
  db.close()
  const map = new Map()
  for (const row of rows) {
    const list = map.get(Number(row.id)) ?? []
    list.push(row.file)
    map.set(Number(row.id), list)
  }
  return map
}

function memoriesOfProject() {
  const db = new DatabaseSync(STORE, { readOnly: true })
  // Real `verified_at`, not 0: with 0 every row reads as never-verified and the whole
  // mapped set lands in scope, which makes the before/after indistinguishable.
  const rows = db.prepare('SELECT id, verified_at FROM memories WHERE project_path = ?').all(PROJECT)
  db.close()
  const mapped = filesByMemory()
  return rows.map(row => ({
    id: Number(row.id),
    verifiedAt: Number(row.verified_at ?? 0),
    files: mapped.get(Number(row.id)) ?? [],
  }))
}

const exists = file => {
  try {
    readFileSync(join(REPO, file))
    return true
  } catch {
    return false
  }
}

const memory = memoriesOfProject()
const withFiles = memory.filter(entry => entry.files.length > 0)
console.log(`池 ${memory.length} 行，其中 ${withFiles.length} 行有文件映射`)

const target = withFiles.find(entry => entry.files.some(exists))
if (target === undefined) throw new Error('没有指向真实存在文件的映射')
const file = target.files.find(exists)
console.log(`目标记忆 id=${target.id}  文件=${file}`)

const dirty = () => execFileSync('git', ['status', '--porcelain', file], { cwd: REPO, encoding: 'utf8' }).trim()
console.log(`该文件当前工作区状态: ${dirty() === '' ? '干净' : dirty()}`)

async function run(label) {
  const result = await gateMemories({
    projectDirectory: REPO,
    memories: memory,
    now: Date.now(),
    limit: 200,
  })
  const hit = result.inScope.includes(target.id)
  console.log(
    `${label}: gate=${result.reason}  inScope=${result.inScope.length}  `
    + `目标 ${target.id} ${hit ? '在池中' : '不在池中'}`,
  )
  return hit
}

const before = await run('改动前')

const path = join(REPO, file)
const original = readFileSync(path)
let after
try {
  appendFileSync(path, '\n// window-sensitivity probe for the incremental gate\n')
  after = await run('改动后')
} finally {
  writeFileSync(path, original)
}

console.log(
  before === false && after === true
    ? '判据成立：改动前不在池，改动后进入池'
    : '判据不成立',
)
console.log(`已还原，工作区状态: ${dirty() === '' ? '干净' : dirty()}`)
