---
feature: hub-distribution
status: delivered
updated: 2026-12-18
source: feat/hub-distribution
---

# 下载中心（dl.yiun.top）分发：权重与安装包

## Report

**What was built**

- 权重与安装包的客户端来源改成自建下载中心：`runtime-manifest.json` 的两个模型 `url` 指向 `https://dl.yiun.top/r/moocr-model|mmproj`，两个公共镜像留作兜底；`download.ts` 只在「内容与清单不符」时不再重试同一源（`ContentMismatchError`），网络错误的重试策略不变。
- 更新检查改成双通道：先读 `https://dl.yiun.top/u/moocr/stable/manifest.json`（8 秒超时），成功即短路，404 / 网络失败 / 非 JSON 才回退 `api.github.com`；`UpdateInfo` 增加 `source: 'hub' | 'github'`，界面按来源显示「下载中心 / GitHub」；相对资产地址补成绝对，两条路都失败时把两边原因一起报出来。
- 新增 `scripts/hub.mjs` 与 `npm run hub:release|weights|verify`：安装包走 Release 渠道发布（草稿 → 流式上传带 SHA-256 → 原子发布）；权重走下载条目（VPS 本地备份 + 钉住哈希的原地址兜底，上游换文件时自动改成本机文件上传）；`verify` 只读校验双源哈希、`content-length`、Range 与 `--deep` 的逐字节比对，并与 GitHub 最新 tag 比对漂移。
- 已真实发布到 `dl.yiun.top`：`moocr` 项目 `stable` 渠道 = 0.4.1 安装包（release id=2、asset id=4）；两个权重条目 `moocr-model`（asset 5，本机上传）与 `moocr-mmproj`（asset 6，VPS 抓取）。
- 文档：README 的安装 / 联网 / 检查更新说明，新增 `docs/hub-publish.md`（发版清单、凭据、排障）。

**Verification**

- `npm run typecheck` — PASS。
- `npm test`（9 个套件）— PASS：72 / 137 / 112 / 128 / 92 / 11 / 119 / 133 全绿（runtime 新增 `content mismatch no retry`，desktop 新增 6 条下载中心断言）。
- `npm run hub:release -- --dry-run --file <0.4.1 安装包>` — PASS：只打印版本、文件名、126.9 MB、`sha256:e2048593…`，零网络请求。
- 发布前 `npm run hub:verify` — 7 项 FAIL、exit 1（预期：未发布时清晰报错而非崩栈）。
- `npm run hub:release`（真实）— PASS：`/u/moocr/stable/manifest.json` 的 `version` = `0.4.1`，主文件 `moocr-0.4.1-setup-x64.exe`。
- `npm run hub:weights`（真实）— PASS：Q4_K_M 因上游已换成 522.0 MB 的另一份文件，改由本机上传；mmproj 由 VPS 从 HF 抓取；`--dry-run` 零请求；重跑幂等。
- `npm run hub:verify -- --deep` — **16 PASS / 0 FAIL**：双源哈希、HEAD 大小、Range 206、前 2 MB 逐字节（含从 1 MB 处续传）、安装包 sha256 对账全部通过；GitHub 漂移比对因匿名 403 显示 SKIP。
- 真实网络下 `checkForUpdate('0.4.0')` → `{kind:'newer', version:'0.4.1', source:'hub', digest:'sha256:e2048593…', pageUrl:'https://dl.yiun.top/u/moocr/stable'}`；`checkForUpdate('0.4.1')` → `current`。
- 真实网络下用 `downloadFile` 从 `https://dl.yiun.top/r/moocr-mmproj` 续传（预置 5 MB `.part`）→ 197.7 MB 完成、sha256 通过、`.part` 被 rename，11 秒。
- 独立 reviewer 两轮复审：首轮 4 条 major/critical 全部修复并复验（`verify` 原地址断言、`weights --dry-run`、`.hub-token` 文档与实现、相对 `assetUrl`），二轮确认修复有效、无新语义错误。

## [S1] Problem

权重与更新当前全靠公共站：模型走 `huggingface.co`（镜像 `hf-mirror.com`），检查更新走 `api.github.com`。

两处都会真实失败：700 MB 权重在国内直连经常断流（下载器虽有镜像回退，但两个源都在境外），GitHub API 会 403 限流，那时「检查更新」实际上一次都没查成，用户只看得到失败。

作者已在 VPS 上部署了自建下载中心（`dl.yiun.top`）：能托管「原地址 + 本地备份」两类来源的下载条目，也能按项目/渠道发布 Release，两者都支持 `Range`、`ETag` 与断点续传。但 moocr 一侧完全没有接上——`runtime-manifest.json` 里没有下载中心地址，`updater.ts` 只认 GitHub API，也没有把安装包与权重推到下载中心的发布路径。

目标：让**权重下载**与**应用更新**默认走自建下载中心，公共站降级为兜底；同时保留两条关键保证——下载内容按 sha256 校验、用户能看到来源。

## [S2] Design

### S2.1 下载中心上的资源形态

**安装包 → Release**（项目 `moocr`、渠道 `stable`，需 `release:write` Token）：

| 项 | 值 |
|---|---|
| 固定下载地址 | `https://dl.yiun.top/u/moocr/stable` |
| 版本清单 | `https://dl.yiun.top/u/moocr/stable/manifest.json` |
| 主文件 | `moocr-<version>-setup-x64.exe`（每个 Release 一个主文件） |

清单结构（服务端 `Hub.manifest`）：
`{ project, channel, version, notes, published_at, assets: [{ id, filename, size, sha256, platform, arch, primary, url }] }`，
`url` 目前是绝对地址，客户端仍会把相对路径按 hub 基址补全（见 S2.3）。

**权重 → 下载条目**（Link，需 `links:write` Token，模式 `mirror_first`）：

| slug | 文件名 | 大小 |
|---|---|---|
| `moocr-model` | `Xiaomi-OCR-0.Q4_K_M.gguf` | 529,297,664 |
| `moocr-mmproj` | `Xiaomi-OCR-0.mmproj-bf16.gguf` | 207,346,624 |

每个条目的 `sources` 固定两项（顺序即 `mirror_first` 下的优先级）：

1. `{ kind: "local", asset_id }` —— VPS 本地文件，来自 `POST /api/v1/import-url`（让 VPS 从 Hugging Face 抓）或 `PUT /api/v1/assets`（本机上传），服务端自己算 sha256 并比对；
2. `{ kind: "url", url, expected_size, expected_sha256 }` —— 原地址兜底，**必须带期望值与哈希**：上游随时会把权重文件换成另一份（已发生，见 Journey log），不带期望值时下载中心会把错字节当正品发出去。

公开地址 `https://dl.yiun.top/r/{slug}`；`filename_override` 写成模型文件名，手动下载时文件名正确。
`GET /api/v1/resolve/{slug}` 免认证返回解析后的来源列表（读侧字段名是 `type`，写侧是 `kind`），可用来核对两条来源各自的 `sha256` 与 `size`。

### S2.2 客户端权重来源

`packages/runtime/runtime-manifest.json`：

- `models[].url` → `https://dl.yiun.top/r/moocr-model`、`https://dl.yiun.top/r/moocr-mmproj`；
- `models[].mirrors` 保持 `["https://hf-mirror.com/...", "https://huggingface.co/..."]`；
- `bytes` / `sha256` 不变——下载器仍按清单校验，下载中心给错字节就丢弃并换源重试；
- `llama.archives` 不动（GitHub release 直链，见 S3）。

`download.ts` 的「url → mirrors → 下一轮」顺序不变，所以配置层只要换 URL。但有一处行为要改：
**内容与清单不符的源不再重复尝试**——`finish()` 的校验失败改抛 `ContentMismatchError`，同一 URL
只试一次就换下一个源（旧行为 2 次 × 3 轮会把同一份错字节重下十几遍）。上游换过权重之后，镜像的
典型表现正是「能连通、能下完、哈希不对」，这条区分决定用户是白下 500 MB × 18 次还是 2 次。

### S2.3 客户端更新检查（hub 优先，GitHub 兜底）

`apps/desktop/src/updater.ts` 新增下载中心通道：

1. `GET {HUB}/u/moocr/stable/manifest.json`，8 秒超时（与 GitHub 通道同量级）。
2. 成功且判定为 `newer` / `current` → **不再访问 GitHub**。
3. 「没发布」（404）或「查不成」（网络错误、非 2xx、非 JSON、清单里没有版本号）→ 退回现有 `api.github.com` 路径，行为不变。
4. 两条都失败 → `{ kind: 'failed' }`，`reason` 同时给出两条路各自的原因；GitHub 说「仓库还没发布」而下载中心连不上时，也把下载中心的原因带上，不吞掉。

判定规则：

- 版本比较沿用 `isNewer`（与 GitHub 通道同一套）。
- 资产挑选：优先 `moocr-*-setup-*.exe`，其次 `primary`，再次任意 `.exe`；都没有 → `assetUrl: null`（只提示，不下载）。
- `assetUrl` 用 `new URL(url, hubBase)` 补成绝对地址——清单里若给相对路径，下载侧只认 https，不补就会「verify 绿、客户端装不了」。
- `digest` 由清单里的 `sha256` 拼成 `sha256:<hex>`，于是**下载中心通道永远有摘要可校验**（GitHub 通道的老 Release 可能没有）。
- `notes` 取清单 `notes`（截断 2000 字符）；`pageUrl` 指向 `{HUB}/u/moocr/stable`。
- `UpdateInfo` 增加 `source: 'hub' | 'github'`，界面据此说明来源，而不是硬编码 GitHub。

取舍（明确记录）：下载中心成功即短路，不再查 GitHub。代价是「忘了把版本发到下载中心」会让客户端看不到这次更新；由 `npm run hub:verify` 对比 GitHub 最新 tag 与下载中心版本、落后时报警，以及发布清单里的 hub 步骤兜住。反过来（先查 GitHub 再查 hub）会让国内用户继续承担 GitHub 限流的不确定性，与本功能目的相反。

拨测接口可注入：`checkForUpdate(current, { repo?, hubBase?, fetchImpl? })`，默认值保持现有常量，测试用注入的 `fetchImpl` 断言「hub 成功时不打 GitHub」。

### S2.4 发布脚本 `scripts/hub.mjs`

Node 原生实现（`fetch` + `node:crypto`），无第三方依赖；凭据只从 `HUB_TOKEN` 环境变量或仓库根目录被忽略的 `.hub-token` 读，从不打印。

| 命令 | 行为 |
|---|---|
| `npm run hub:release [-- --dry-run] [--file <path>]` | 版本取 `package.json`；安装包默认 `release/moocr-<version>-setup-x64.exe`。流程：`POST /api/v1/projects/moocr/releases` 建草稿 → `PUT …/assets`（流式，本地算 sha256 走 `X-Content-SHA256`）→ `POST …/publish` 原子发布到 `stable`。publish 之前的任何失败都不会改动渠道；`--dry-run` 只打印版本/文件/大小/sha256，零请求。 |
| `npm run hub:weights [-- --dry-run] [--upload] [--local-dir <dir>]` | 每个模型：`GET /api/v1/links` 找 slug → 已存在且本地来源 sha256 一致则复用；否则先 `HEAD` 原地址比对大小，上游已不是清单那一份就用本机文件 `PUT /api/v1/assets` 上传，仍是则 `POST /api/v1/import-url`（带 `expected_sha256`）。最后 `POST`/`PUT` 条目（local + url 两条来源）。`--dry-run` 只打印计划。 |
| `npm run hub:verify [-- --deep] [--local-dir <dir>] [--file <path>]` | 只读校验：<br>· 权重：`/api/v1/resolve/{slug}` 的**本地来源**与**原地址来源**都必须钉住清单的 `sha256`/`size`；`HEAD /r/{slug}` 必须给出与清单一致的 `content-length`（不给就算 FAIL）；`Range: bytes=0-1023` 必须 206 且长度 1024。<br>· 更新：`/u/moocr/stable/manifest.json` 的 `version` 等于 `package.json`；主文件 sha256 与本地安装包一致；资产 `HEAD` 200 且大小等于清单。<br>· `--deep`：从 `/r/{slug}` 与资产地址各取前 2 MB（第二块是从 1 MB 处续传的那段）与本地文件逐字节比对。<br>· 漂移：读 GitHub `releases/latest` 的 tag，比下载中心版本新就打印 `WARN`（不失败；匿名会被 403 限流，此时显示 `SKIP`，可用 `GITHUB_TOKEN`）。<br>FAIL 走 stderr，有失败即 exit 1。 |

环境变量：`HUB_URL`（默认 `https://dl.yiun.top`）、`HUB_TOKEN`、`GITHUB_TOKEN`（可选）。

### S2.5 文案与文档

- `apps/desktop/src/main.ts`：自动检查更新的提示、安装包确认框不再把来源写成「api.github.com / GitHub Release」，改为按 `info.source` 显示「下载中心 / GitHub」。
- `README.md`：安装章节直接给 `https://dl.yiun.top/u/moocr/stable`；「全程只访问 Hugging Face / GitHub」补上自建下载中心；检查更新说明改为「先查下载中心，失败回退 GitHub」，并写明下载中心通道自带 sha256 摘要。
- `docs/hub-publish.md`：发版清单（`hub:release` → 权重有变时 `hub:weights` → `hub:verify --deep`）、凭据来源与排障。

## [S3] Out of Scope

- 不改 llama.cpp 归档来源（仍是 GitHub release 直链；需要时后续在清单里加下载中心镜像）。
- 不做远程运行时清单覆盖：清单仍随包发布，权重 URL 变更需要发版。
- 不重新指向新的 Q4_K_M 权重：上游已被换成 547,314,592 字节的文件，是否重发清单是另一次产品决策（会强制所有用户重下）。
- 不引入 `electron-updater` / 增量更新；安装包仍是全量 NSIS。
- 不改下载中心服务端代码（`links:write` Token 与 `import-url` 由用户已完成的上游改动提供）。
- 不自动化下载中心的管理页操作：创建项目、签发 Token 仍是人在管理页做一次。
- 不做权重分片 / CDN / 并发加速。

## Tasks

- [x] T1: `runtime-manifest.json` 的模型 `url` 指向 `https://dl.yiun.top/r/{slug}`，`mirrors` 保持两个公共镜像 — acceptance: `npm run hub:verify` 的权重段全部 PASS（依赖 T5、T6）
- [x] T2: `updater.ts` 增加下载中心通道（`parseHubManifest` + `checkForUpdate({hubBase, fetchImpl})` + `UpdateInfo.source`） — acceptance: 新增单测覆盖 hub 优先、hub 失败回退 GitHub、两条都失败；`npm test` 全绿
- [x] T3: `main.ts` 的用户可见文案去掉对「api.github.com / GitHub Release」的硬编码 — acceptance: 托盘/对话框文案按 `info.source` 显示来源，`npm run typecheck` 通过
- [x] T4: `scripts/hub.mjs` 三个子命令 + `package.json` 脚本 + `.gitignore` 忽略 `.hub-token` — acceptance: `hub:release -- --dry-run` 与 `hub:weights -- --dry-run` 都零网络请求；未发布时 `hub:verify` 给出清晰 FAIL 行（exit 1）而不是崩栈
- [x] T5: 在下载中心创建两个权重条目（Q4_K_M 用本机文件上传，mmproj 由 VPS 从 HF 抓取） — acceptance: `GET /api/v1/resolve/moocr-model` 的本地来源 sha256 与清单一致
- [x] T6: 把 0.4.1 安装包发布到 `moocr` 的 `stable` 渠道 — acceptance: `/u/moocr/stable/manifest.json` 的 `version` 为 `0.4.1`，主文件 sha256 与本地一致
- [x] T7: 真实端到端验证 — acceptance: `npm run hub:verify -- --deep` 全绿；`/r/` 与安装包各取 2 MB 与本地逐字节一致
- [x] T8: README 与 `docs/hub-publish.md` 更新 — acceptance: 文档里的地址、命令、凭据来源与实现一致
- [x] T9: 内容与清单不符的源不重复尝试（`ContentMismatchError`） — acceptance: 新单测证明错源只被请求一次、随后从正确镜像成功

## Journey log

- 决策由用户拍定：权重用「下载条目（/r/ + mirror_first）」而不是 Release 渠道；安装包用 Release 渠道；客户端下载与检查更新都是「下载中心优先、公共站兜底」。理由是权重是内容寻址的静态文件，条目形态能保留原地址并让 VPS 自己抓取，而安装包需要版本清单。
- 真发权重时撞上一件事：Hugging Face 上 `Xiaomi-OCR-0.Q4_K_M.gguf` 已被上传者换成 **547,314,592 字节**的新量化文件（清单固定的是 529,297,664），hf-mirror 也已同步成新文件。也就是说 0.4.1 之后新装用户从两个公共源下载都会 sha256 校验失败——公共源对内容寻址清单不可靠，这正好是本功能要解决的问题。本轮的处置：下载中心存**清单里那一份**（从本机上传），条目的原地址来源保留但带 `expected_size` / `expected_sha256`，上游换了文件时下载中心直接跳过而不是发出错字节。`runtime-manifest.json` 的哈希不改——要不要把清单重新指向新的 547 MB 文件是另一次产品决策，留待单独评估。
- 审查（独立 reviewer，只读）抓到四条真问题，都已修：① `hub:verify` 对「原地址来源」只判断存在不比对哈希，恰好漏掉上面那条最需要盯的路径；② `--dry-run` 只对 `release` 生效，`hub:weights -- --dry-run` 会真上传 500 MB；③ `docs/hub-publish.md` 声称支持 `.hub-token` 文件而脚本只读环境变量；④ `parseHubManifest` 原样返回相对 `assetUrl`，客户端只认 https 会下不了。另采纳两条建议：内容不符不再重试同一 URL（T9），清单非 JSON 时也回退 GitHub。
- 用 PowerShell 的 `Get-Content -Raw`（默认按 ANSI 解码）改本规格文件，把它写成了双重编码的乱码；发现后整篇重写。同一批改动里用 `[System.IO.File]::ReadAllText` 的地方（`.gitignore`、测试文件）没受影响。
