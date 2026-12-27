/**
 * Generate the self-hosted DSH plugin market index from the built package
 * snapshots on `market-packages`, following the official format-1 reader.
 *
 * Each snapshot commit's root is the unpacked `npm pack` output of one
 * released version, so DSH can install a fixed Git SHA without building
 * TypeScript or depending on the npm package name owned by the upstream author.
 */
import fs from 'node:fs'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const PACKAGE_NAME = 'dsh-plugin-magic-context'
export const REPO = 'yxxyun/dsh-plugin-magic-context'
export const INDEX_URL = 'https://yxxyun.github.io/dsh-plugin-magic-context/index.json'
const REPO_URL = `https://github.com/${REPO}`
const SNAPSHOT_SUBJECT = /^v(\d+\.\d+\.\d+) sha256:([0-9a-f]{64})$/
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

function compareVersions(left, right) {
  const a = left.split('.').map(Number)
  const b = right.split('.').map(Number)
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] - b[index]
  }
  return 0
}

/**
 * @param {(args: string[]) => string} git - reads git objects from the checkout.
 * @param {string} ref - branch/tip containing only built-package snapshots.
 * @param {{ iconSvg?: Buffer | string }} [options]
 */
export function buildMarketFromGit(git, ref, options = {}) {
  const log = git(['log', '--reverse', '--format=%H%x1f%ct%x1f%s', ref]).trim()
  if (!log) throw new Error(`No snapshots found on ${ref}`)
  const seen = new Map()
  const versions = []
  for (const line of log.split('\n')) {
    const [commit, timestamp, subject] = line.split('\x1f')
    const match = SNAPSHOT_SUBJECT.exec(subject ?? '')
    if (!match || !/^[0-9a-f]{40}$/.test(commit ?? '')) {
      throw new Error(`Invalid market snapshot commit: ${line}`)
    }
    const [, version, digest] = match
    if (seen.has(version)) throw new Error(`Duplicate market version v${version}: ${seen.get(version)} and ${commit}`)
    seen.set(version, commit)

    const manifest = JSON.parse(git(['show', `${commit}:package.json`]))
    if (manifest.name !== PACKAGE_NAME) throw new Error(`${commit}: package name ${manifest.name} is not ${PACKAGE_NAME}`)
    if (manifest.version !== version) throw new Error(`${commit}: package version ${manifest.version} != v${version}`)
    if (!manifest.dsh?.bundle?.patch) throw new Error(`${commit}: package does not declare dsh.bundle`)
    const dsh = manifest.engines?.dsh
    if (typeof dsh !== 'string' || dsh.trim().length === 0) {
      throw new Error(`${commit}: package does not declare engines.dsh`)
    }
    for (const required of ['lib/index.js', 'lib/client.js', 'cordis.patch.yml']) {
      git(['cat-file', '-e', `${commit}:${required}`])
    }
    const seconds = Number(timestamp)
    if (!Number.isFinite(seconds) || seconds <= 0) throw new Error(`${commit}: invalid commit timestamp ${timestamp}`)
    versions.push({
      version,
      publishTimestamp: Math.floor(seconds),
      source: { type: 'git', url: REPO_URL, commit },
      engines: { dsh },
    })
  }
  if (versions.length === 0) throw new Error(`No built release snapshots on ${ref}`)
  versions.sort((left, right) => compareVersions(right.version, left.version))

  const iconBytes = options.iconSvg === undefined
    ? fs.readFileSync(path.join(ROOT, 'icon.svg'))
    : Buffer.isBuffer(options.iconSvg) ? options.iconSvg : Buffer.from(options.iconSvg)
  const icon = `data:image/svg+xml;base64,${iconBytes.toString('base64')}`

  return {
    format: 1,
    title: { en: 'yxxyun DSH plugins', zh: 'yxxyun DSH 插件源' },
    description: {
      en: 'Pinned prebuilt releases of Magic Context for DeepSeek Harness.',
      zh: 'Magic Context 面向 DeepSeek Harness 的固定提交预构建版本。',
    },
    metadata: { categories: {}, labels: {}, sortKeys: {} },
    plugins: [{
      name: PACKAGE_NAME,
      title: { en: 'Magic Context', zh: 'Magic Context' },
      description: {
        en: 'Reversible context reclaim, out-of-band historian, project memories and baseline compaction for DeepSeek Harness.',
        zh: '为 DeepSeek Harness 提供可恢复的上下文回收、后台 historian、项目记忆与基线压缩。',
      },
      author: 'wukai; DSH adapter by yxxyun',
      homepage: `${REPO_URL}#readme`,
      repository: { url: REPO_URL },
      icon,
      versions,
    }],
  }
}

function landingHtml() {
  return `<!doctype html>
<html lang="zh">
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>yxxyun DSH 插件源</title>
<main>
  <h1>yxxyun DSH 插件源</h1>
  <p>DSH → 插件 → 实验性插件 → 自定义插件市场 → 发现 → 添加索引源。</p>
  <p>索引：<a href="index.json">index.json</a>，复制此链接的完整地址添加。</p>
  <p><code>${INDEX_URL}</code></p>
  <p>收录 Magic Context 的正式版本；每个版本的源码固定到 <code>market-packages</code> 分支上的完整 Git 提交，快照内容是该版本 <code>npm pack</code> 的预构建产物。</p>
  <p><a href="https://github.com/${REPO}">源码与安装说明</a></p>
</main>
</html>
`
}

function argument(name) {
  const position = process.argv.indexOf(name)
  return position >= 0 ? process.argv[position + 1] : undefined
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const ref = argument('--ref') || process.env.MARKET_REF || 'refs/remotes/origin/market-packages'
  const out = argument('--out') || process.env.MARKET_OUTPUT || 'market-dist'
  const git = (args) => execFileSync('git', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })
  const index = buildMarketFromGit(git, ref)
  fs.mkdirSync(out, { recursive: true })
  fs.writeFileSync(path.join(out, 'index.json'), `${JSON.stringify(index, null, 2)}\n`)
  fs.writeFileSync(path.join(out, 'index.html'), landingHtml())
  console.log(`Generated ${index.plugins[0].versions.length} pinned market versions from ${ref}`)
}
