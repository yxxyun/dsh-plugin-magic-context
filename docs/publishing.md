# 发布到各插件市场（2026-12-21 核查）

本文只记录当前可核查的事实与入口；各市场规则会变，操作前以对应仓库的 `CONTRIBUTING.md` / README 为准。

## 2026-12-28 更新：自有 Git 快照索引（与 dsh-purge 同路线）

- `.github/workflows/market-snapshot.yml` 在推送稳定版 tag（`vX.Y.Z`）时执行完整门禁、构建、`npm pack`，把解包后的预构建包树提交到 `market-packages` 分支；每个快照提交不可变，提交信息为 `vX.Y.Z sha256:<tgz>`。
- `.github/workflows/market.yml` 由快照工作流成功后的 `workflow_run`、`main` push、手动触发或定时任务在默认分支运行；因为 `github-pages` 环境保护规则不允许 tag ref 部署，它负责生成索引并部署 Pages。`scripts/build-market.mjs` 从 `market-packages` 快照生成官方 format-1 索引（`source.type="git"`，固定到完整 40 位 commit，`engines.dsh` 取自快照的 `package.json`），`market/validate.mjs` 用官方 `@deepseek-ai/dsh-plugin-market-index@0.4.0-rc.1` 校验并打印 `marketInstallTarget`。
- 索引地址（仓库启用 Pages 并完成首次部署后）：`https://yxxyun.github.io/dsh-plugin-magic-context/index.json`。在 DSH「插件 → 实验性插件 → 自定义插件市场 → 发现 → 添加索引源」添加，然后安装 **Magic Context**。
- 为什么不用 npm：`dsh-plugin-magic-context` 同名 npm 包仍属于原作者（2026-12-28 查 latest `0.11.5`，maintainer `wk544863858`），本仓库 `package.json` 为 `0.12.1` 且 `lib/` 在 `.gitignore` 中。Git 快照路线既不需要抢 npm 包名，也不需要用户构建 TypeScript。
- 一次性设置：GitHub 仓库 **Settings → Pages → Build and deployment → Source** 选 **GitHub Actions**（2026-12-28 已由用户启用，`has_pages: true`）。部署工作流必须在默认分支运行，tag 直接部署会被 Pages 环境拒绝。
- 发布新版：提交改动后 `git tag v0.12.1 && git push origin v0.12.1`。市场工作流不依赖 npm 发布是否成功；tag 必须是 `main` 历史且与 `package.json` 版本一致。
- `v0.12.1` tag 的 `snapshot` job 已成功创建 `market-packages` 分支和预构建快照；预发布 tag（含 `-`）不会生成市场快照。
- 现有 `.github/workflows/release.yml` 仍是 npm 路线，同名包归属原作者，推送 tag 时其中的 `npm publish` 可能失败；市场索引工作流独立运行，不依赖它成功。

下文是 2026-12-21 的渠道核查与社区目录投稿路线；npm 同名冲突的判断仍然成立，自有索引采用上面的 Git 快照方案。

## 结论

**npm 不是硬门槛，但它是这条线最省事的分发方式。** DSH 的打包指南给出三种分发方式：npm 预构建包、GitHub Release 的 `.tgz`、GitHub 源码（需要 `prepare` 脚本，且用户要为构建授权）。对本仓库来说：

- npm 同名包 `dsh-plugin-magic-context` 属于原作者仓库 `wk544863858/dsh-plugin-magic-context`（2026-12-21 查 `npm view`：latest 0.11.4，maintainer `wk544863858`），**不能直接发布到这个名称**，必须先选一个新的包名。
- 本仓库 `lib/` 在 `.gitignore` 中，且 `package.json` 只有 `prepublishOnly: npm run build`、没有 `prepare`，所以 `dsh plugin add github:yxxyun/dsh-plugin-magic-context` 拿到的是没有构建产物的源码，装完不能加载。发 npm（`files` 已包含 `lib`、`locale/*.json`、`icon.svg`、`cordis.patch.yml`）或发 GitHub Release 的预构建 `.tgz` 才可靠。
- 真正决定“能不能在社区市场一键装”的收录入口是 [awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 的一个 PR；它同时驱动 awesome-dsh-plugin.com、dsh-market 和一份给 DSH「发现」标签页用的 format-1 索引。

## 渠道一览

| 渠道 | 是否需要 npm | 投稿/收录方式 | 现状 |
|---|---|---|---|
| DSH 官方「发现」`@deepseek-ai/dsh-plugin-market` | 索引条目的 npm 版本需要；Git 版本也可，但要求仓库能安装 | DSH 不内置任何索引源，也没有面向第三方插件的官方商店投稿入口；用户自行「添加索引源」。官方 `official: true` 的 bundle 只有随 DSH 发布的 `@deepseek-ai/*` 包（本机 `plugin_manager list_bundles` 47 条，`official: true` 全是 `@deepseek-ai/*`） | 本机 profile 已启用自定义索引 `@deepseek-ai/dsh-experimental-plugin-market-bundle`，已配置索引 `plugin-market.indexes`（dsh-purge）；本仓库未列入任何索引 |
| dshmarket 社区可视化市场（`dshmarket@1.88.8` / dshmarket.com） | 推荐 npm；也接受 GitHub Release 预构建 tarball；最后回退 GitHub 源码 | **不直接收稿**。市场 README：「The plugin list comes from the curated awesome-dsh-plugin registry — to get your plugin listed in the market, open a PR there… Please don't PR plugin entries against this repo.」「Installs are restricted to sources listed in the curated awesome-dsh-plugin registry」 | 未收录；本机已装 dshmarket |
| awesome-dsh-plugin（awesome-dsh-plugin.com / GitHub） | 不强制；不发 npm 时在条目加 `tarball:` 指向 GitHub Release 的 `.tgz` | 向 [awesome-dsh-plugin/awesome-dsh-plugin](https://github.com/awesome-dsh-plugin/awesome-dsh-plugin) 提 PR，只新增 `data/plugins/<owner>__<repo>.yml`；**不要手改 README** | 未提交 PR；准备文件见 `docs/awesome-dsh-plugin-entry.yml` |
| awesome-dsh-plugin 发布的 format-1 索引（`https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json`） | npm 版本才会进入该索引；GitHub-only 条目只留在列表页 | 同一个 awesome PR 合并后自动生成 | 未收录；2026-12-21 查该索引共 8781 条，`magic-context` 仅命中 `@elvisw/dsh-magic-context` |
| 其他第三方聚合站（1024 Store / deepseek1024.com、dshplugin.store、dshfind.com、dsh.deepseek404.com 等） | 1024 Store 的安装命令只读 npm；其余多为自动聚合 | 多数自动抓 GitHub topic `dsh-plugin` 和 npm；各自规则以下文/站点为准，未逐一实测 | 本仓库 `topics: []`（GitHub API 2026-12-21），未加 `dsh-plugin` |

### DSH 官方「发现」的索引格式（不是商店投稿）

依据本机安装的 `@deepseek-ai/dsh` 0.3.0-rc.4 内 `docs/user/guide/plugin-market.zh.md`：

- 打开方式：插件 → 实验性插件 → 自定义插件索引，之后出现「发现」标签页；或配置 `plugin-market.indexes`。
- 索引是 UTF-8 JSON，`format: 1`，顶层 `title` / `plugins`；每个插件 `name`、可选 `title`/`description`/`icon`/`author`/`homepage`/`repository`/`metadata`，以及至少一个 `versions` 条目；版本来源只能是 `{ "type": "npm", "registry"?: ... }` 或 `{ "type": "git", "url": "...", "commit": "<40 hex>", "path"?: "..." }`。
- 索引直接由静态主机以 HTTPS 提供（≤128 MiB，2xx，无重定向），图标可内联 data URL 或相对索引 URL 的文件。
- 参考生成器在 DSH 仓库 `apps/plugin-market-generator`，但本地 app.asar 里没有该源码；手动按格式写即可。进入 dsh-plugin-catalog 索引后只需让用户添加 `https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json` 即可看到本插件。

## 路径 A（推荐）：发布 npm 预构建包 + 提交 awesome 条目

### 1. 定新包名

npm 用户 `yxxyun` 目前不存在（`https://registry.npmjs.org/-/user/org.couchdb.user:yxxyun` 返回 `{"ok":false}`），需先注册 npm 账号 `yxxyun`（或改名后对应自己的账号）。候选名 2026-12-21 查均为 404 未占用：

- **推荐** `@yxxyun/dsh-plugin-magic-context`（作用域干净，前提是 npm 账号名为 `yxxyun` 且 scope 没被他人注册）
- 无作用域备选 `dsh-plugin-magic-context-yxx`、`dsh-magic-context-yxx`

改包名需要同步改动（缺一不可）：

- `package.json` 的 `name`
- `cordis.patch.yml` 里 `- id: magic-context-dsh` 的 `name`（当前是 `'dsh-plugin-magic-context'`）
- `src/client/index.js` 的 `PKG_NAME`（`plugins.bundle.config` 按它匹配已安装 bundle）
- 本机 profile 的 `package.json` 依赖 key 与 `dsh plugin --profile desktop add <新包名>@<版本>` 重装；profile 补丁里对 `magic-context-dsh` 的覆盖行若写有 `name` 也要改。
- 改完跑 `npx vitest run`、`npm run typecheck`、`npm run build`，并用临时 profile 安装新包验证。

### 2. npm 发布

仓库已有 `.github/workflows/release.yml`（tag `v*` 触发，检查 tag == `package.json` 版本、tag 在 `main`、版本未发布过，然后门禁 + `npm pack --dry-run` + `npm publish --access public --provenance`），认证走 npm Trusted Publishing（OIDC，无长期 token）：

1. 在 npmjs.com 为新包名建立包（首次可手工 `npm publish` 一次，或一次性 `NPM_TOKEN`），并在包设置里绑定 Trusted Publisher：repository `yxxyun/dsh-plugin-magic-context`、workflow 文件 `release.yml`。CONTRIBUTING 记录了 0.10.0 首发布的一次性 token 已在绑定后删除。
2. 版本已在本次文档更新中升到 `0.12.0`（`package.json` 与 `package-lock.json`）。
3. `git tag v0.12.0 && git push origin v0.12.0`（当前未打 tag、未推送），等 **Release** 工作流完成。
4. 核对：`npm view <新包名> version dsh.bundle` 返回 `dsh.bundle.patch`；`dist.tarball` 可下载；在干净 profile 里 `dsh plugin --profile <tmp> add <新包名>@0.12.0` 实测（pnpm 可能跳过发布 24 小时内的最新版，必须写明确版本号）。

### 3. 提交 awesome-dsh-plugin

1. 给 GitHub 仓库 `yxxyun/dsh-plugin-magic-context` 加 topic `dsh-plugin`（以及 `deepseek-harness`、`dsh` 可选）——当前 `topics: []`，需仓库管理员在 GitHub 网页或 API 操作。
2. Fork `awesome-dsh-plugin/awesome-dsh-plugin`，新建 `data/plugins/yxxyun__dsh-plugin-magic-context.yml`，内容直接使用 [awesome-dsh-plugin-entry.yml](awesome-dsh-plugin-entry.yml)。规则（查 `contributing.md`）：
   - 一个 PR 一个文件、一个条目，不改 README（README 由 `data/plugins/*.yml` 生成）；
   - 仓库必须有 `dsh.bundle` 声明（本仓库有：`cordis.patch.yml`）；
   - 仓库创建满 1 天（本仓库 2026-11-08 创建，满足）；有真实可用代码、在活跃维护；描述准确、无营销词；分类贴合功能（用 `memory`）；
   - 如果走 npm，确认新包 latest 的 `dist-tags` 与 tarball 可用后再提；
   - 如果暂时不发 npm，可在条目加 `tarball: https://github.com/yxxyun/dsh-plugin-magic-context/releases/download/v0.12.0/dsh-plugin-magic-context-0.12.0.tgz`（必须挂在 GitHub Release；`latest/download/` 要求资产名不带版本号，否则下次发版 404）。
3. 合并后约一天内 awesome-dsh-plugin.com、dsh-market 同步；同时生成 format-1 索引，用户可在 DSH 发现里添加 `https://cdn.jsdelivr.net/npm/dsh-plugin-catalog/index.json` 看到条目。

## 路径 B（不发 npm，保留现有包名）

1. 构建后 `npm pack` 生成 `dsh-plugin-magic-context-0.12.0.tgz`，在 GitHub Releases 建 `v0.12.0` 并附上该 `.tgz`（资产名可带版本号，条目里用固定 tag URL；或资产名不带版本用 `latest/download/`）。
2. awesome 条目的 `tarball:` 字段指向该附件；dshmarket 会优先展示 tarball 安装而不是源码构建。
3. 局限：DSH 自带的「发现」索引只接受 `npm` / `git` 两种版本来源，不读取 `tarball:`；awesome 的 jsdelivr 索引也只列 npm 已发布的插件，因此走 tarball 只能进 dshmarket / 列表页，不会出现在 Discover 的社区索引中。可以另外托管一份自己的 format-1 索引并把 git 版本固定到 commit，但 git 安装同样需要仓库能安装（加 `prepare` 或把构建产物纳入仓库），并让用户放行 `allowBuilds`。
4. 也可以只加 `prepare` 脚本（执行 `npm run build`）让源码 git 安装可用，但这要求用户 profile 的 `pnpm-workspace.yaml` 写 `allowBuilds`，首次 `dsh plugin add` 会失败一次；不是首选。

## 本次已做 / 未做

- 已做：`package.json` 与 `package-lock.json` 升到 `0.12.0`；`engines.dsh` 改为 `^0.3.0-rc.4`（本机 DSH `0.3.0-rc.4`）；`files` 加入 `CHANGELOG.md`；补齐 `locale/en.json`、`locale/zh.json` 的 `meta.description`（用途、入口、额外模型请求、数据位置、关闭后的行为）；更新中英文 README 与 CHANGELOG；新增本文件和 `docs/awesome-dsh-plugin-entry.yml`。
- 未做（需要你确认/外部账号权限）：npm 账号注册与改名发布、GitHub Release/tag、给仓库加 `dsh-plugin` topic、向 awesome-dsh-plugin 提 PR。npm 发布（对外可见）和改包名（影响本机 profile 与测试）先不做，等选好包名后再实施。
