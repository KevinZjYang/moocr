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
- 已真实发布到 `dl.yiun.top`：`moocr` 项目 `stable` 渠道现在是 **0.5.0**（release id=3、asset id=8，125.8 MB，`sha256:cf659794…`），0.4.1 的记录仍在下架前的历史里；权重条目为 `moocr-model-v2`（新权重，asset 7）、`moocr-mmproj`（asset 6）；旧条目 `moocr-model`（asset 5）保留旧字节供 0.4.x 客户端使用。
- 0.5.0 同时把 llama.cpp 升级到 `b13368`、权重对齐上游当前版本（详见 S2.7），安装包内置新运行时。
- 文档：README 的安装 / 联网 / 检查更新说明，新增 `docs/hub-publish.md`（发版清单、凭据、排障）。
- 上游漂移链路：判据抽到 `scripts/lib/weights-drift.mjs`（HF API 的 `lfs.oid` 权威比对，回退 HEAD 比大小，判不出就说判不出）；`hub:release` 在发版前阻断级检查（`--allow-drift` 绕过）；新增 `npm run weights:audit`（检测 / `--evaluate` 下载候选双跑 `m0-bench --quick` 对比 / `--apply` 换文件+改清单+新 slug 上传）。权重条目的 slug 改为从清单的 url 派生，换文件只需改清单一处。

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
- 漂移链路：`npm run weights:audit` 真实网络下判出 `model` DRIFT（HF 的 sha256 `16bcfbc2…` vs 清单 `1e497ff0…`，547,314,592 vs 529,297,664）、`mmproj` OK；`hub:release` 不加 `--allow-drift` 时被拦下并 exit 1，`--dry-run` 仍零请求。
- 候选评估真跑：下载 522.0 MB、sha256 与 HF 声明一致；当前权重基准 13 例全过（整页 6.84–12.88 s、decode 142–174 tok/s、准确率 74.6%–100%）；候选 `llama-server` 加载失败于 `check_tensor_dims: tensor 'blk.0.ssm_beta.weight' not found`，脚本据此给出「不可换」结论。**决定：保持钉住当前权重，hub 不动。**
- 认可链路：没有评估留痕时 `npm run weights:audit -- --accept` 拒绝并 exit 1；跑过一次 `--evaluate`（留下同一上游 sha 的结论）后写档成功，`npm run hub:release` 显示 `DRIFT(已认可)` 并继续走到发版步骤（仅因缺少 Token 停下）。
- 运行时升级：下载 `b13368` 压缩包（30,696,248 字节，`77549767…`，`--version` 报 `1.2.0-dev (build 13368)`）后实测**同时加载**当前权重与上游新权重；`npm run verify:assets` 与 `npm run pack` 均通过。
- 权重切换（同运行时 `b13368`）：13 用例全过、结构检查全过、准确率均值 82.8% → 82.8%、整页 6.83 → 6.89 s、decode 167.9 → 167.4 tok/s、最大重复率 0.1566 → 0.1566。`--apply` 写入 `moocr-model-v2` 条目（asset 7）并更新清单（`totalBytes` 754,661,216）。
- 0.5.0 发布：`hub:release` → release id=3 / asset id=8；`hub:verify -- --deep` **16 通过 / 0 失败**（本项目 2 MB 逐字节比对、Range 206、安装包 sha256 对账全部通过，GitHub 匿名 403 导致漂移比对 SKIP）；真实 `checkForUpdate('0.4.1')` → `{version:'0.5.0', source:'hub', digest:'sha256:cf659794…'}`。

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
- `docs/hub-publish.md`：发版清单（`hub:release` → 权重有变时 `hub:weights` → `hub:verify --deep`）、凭据来源、上游换文件时的处置与排障。

### S2.6 上游漂移：发现、评估、切换

上游会把权重文件原地换掉（`Q4_K_M` 已被换过一次，两个公共镜像同时跟着变），而客户端只认清单里的 sha256。于是「上游变了」既可能让新装用户下载失败，也可能是上游修好了模型——两种情况的处置相反，所以必须**先发现、再评估、后决定**，不能靠看一眼大小。

**判据只有一处**（`scripts/lib/weights-drift.mjs`，`hub:release` 与 `weights:audit` 共用）：

1. 原地址是 `huggingface.co/.../resolve/...` → 查 HF API 的 `lfs.oid`（git-lfs 的 oid 就是内容 sha256）或 `lfs.sha256`，与清单比对。这是权威答案，零下载。
2. 否则退回 `HEAD`：只比 `content-length`。
3. 都拿不到 → `unknown`，**不阻断**任何流程，如实打「判不出来」。

**发版闸（`hub:release`）**：建草稿之前先跑判据。`drift` → 报错退出，除非显式 `--allow-drift`；`unknown` → 只打印。`--dry-run` 跳过这一步（保持「零请求」的承诺）。

**已认可**：上游永久换了文件、评估后又决定不跟时，`npm run weights:audit -- --accept` 把这次漂移按**上游 sha256** 记进 `packages/runtime/upstream-ack.json`（连同时间、评估结论与备注），闸门之后显示 `DRIFT(已认可)` 并放行。按 sha256 而不是按模型记，是为了上游再换一次时闸门会重新亮——否则第一次是提醒、第二次是噪音、第三次就成了肌肉记忆里的一个后缀。

认可还需要**证据**：`--accept` 先查 `.weights-audit/candidate-verdict-<id>.json`，里面记的必须是同一份上游 sha256，否则拒绝并让人先跑 `--evaluate`。没有这一步，「懒得分折」和「评估后决定不跟」在闸门眼里毫无区别——认可机制的安全性不在键做得多细，而在记档前是否强制有证据。

**审计（`npm run weights:audit`）**：

| 用法 | 行为 |
|---|---|
| 无参数 | 只跑判据，打印每个模型 `OK / DRIFT / 未知` 与原因，不下载 |
| `-- --evaluate` | 对漂移的模型把上游文件下到 `<models>/.upstream/<id>-<sha12>/`（复用已下载的），校验 sha256；然后用**当前权重**与**候选权重**各起一次 llama-server，跑同一份 `m0-bench --quick`（13 个用例），对比出结论 |
| `-- --apply` | 结论允许时切换：备份旧文件 → 安装新文件 → 重写清单的 `bytes`/`sha256`/`totalBytes` 与条目地址（新 slug）→ 调 `hub:weights` 把新字节推到下载中心。旧条目不动 |
| `-- --reuse-baseline` | 复用上次的对照基准（对比多个候选时不必重跑） |
| `-- --accept [--note <文本>]` | 决定不跟这次漂移：按上游 sha256 记进 `packages/runtime/upstream-ack.json`，发版闸之后不再为同一份文件拦人。**必须先评估过**（要有同一上游 sha 的评估留痕），不能与 `--evaluate`/`--apply` 同用 |
| `-- --force` | 结论是「更差」仍要切 |
| `-- --port <n>` | 基准用的端口，默认 **8099**（8090 是桌面应用自己的 sidecar 端口，占它等于连到应用上测） |

基准结果按 `<模型 id>-<baseline|candidate>` 命名存放，所以一次审多个模型时 `--reuse-baseline` 不会串；每次跑之前先删掉 `docs/capability-raw.json`，`m0-bench` 非零退出或没写出结果文件都判失败——否则「没测成」会被读成上一轮的结论，进而让「可比」放行 `--apply`。漂移的是 mmproj 时，候选换到 `--mmproj` 位、主模型仍用当前的；漂移的是主模型时反过来。清单里的 `file` 只取 basename 再拼路径。

对比判据（阈值是工程判断，样本只有 13 个用例，不是显著性检验）：失败用例变多、结构检查（OTSL token / JSON / bbox）掉线、参照准确率均值下降 ≥2pp、整页耗时增加 >25%、最大重复率从 ≤5% 升到 >5%、被 `max_tokens` 截断的用例变多 → 判「更差」；准确率提升 ≥2pp 且没变慢 → 「更好」；否则「可比」。

**候选加载失败是一种结论，不是崩溃**：`llama-server` 起不来时脚本从日志里挑出真正的原因行（例如 `check_tensor_dims: tensor 'blk.0.ssm_beta.weight' not found`），判「不可换」并说明这通常意味着新文件用了更新的转换格式、要先升级运行时，然后继续处理下一个模型。

**切换时的兼容约定**：新字节建**新 slug**（`moocr-<id>-v2`、`-v3`…），旧条目保留旧字节，仍钉着旧哈希的老版本客户端还能从下载中心拿到它；新版本清单指向新 slug。因此 `runtime-manifest.json` 是 slug 的唯一事实来源，`hub.mjs` 用 `slugOf(model.url)` 派生，不再另存一份映射。

### S2.7 运行时与权重一起对齐上游（0.5.0）

上游把 `Q4_K_M` 重新转换过（320 → 299 个张量，`size_label` 752M → 773M），旧运行时 `b12110` 加载它会报
`check_tensor_dims: tensor 'blk.0.ssm_beta.weight' not found`。于是「跟不跟上游」变成两件事一起办：**升级运行时** + **换权重**，而且必须分别验证。

1. **运行时**：最新 nightly `b13368`（`llama-b13368-bin-win-vulkan-x64.zip`，30,696,248 字节 / `77549767…`）。实测它能加载**两份**权重——既读得动新文件，也对旧文件向后兼容，所以升级本身不破坏现有安装。清单 `llama.version`、`url`、`bytes`、`sha256` 同步更新；`resources/llama/bin` 换成同一份二进制（打包时随安装包发出）。
2. **权重**：固定同一运行时（`b13368`）再比新旧权重，避免「运行时换了 + 权重换了」把两个变量混在一起。对比结果：13 个用例全过、结构检查全过、参照准确率均值 82.8% = 82.8%、整页 6.83 → 6.89 s、decode 167.9 → 167.4 tok/s、最大重复率 0.1566 相同，逐用例输出几乎逐字相同（仅 `lang-ko` 少 4 个字符）。结论「可比」，因此换。
3. **换的方式**：`weights:audit -- --apply` 完成三步——本地文件替换（旧文件备份到 `<models>/.upstream/old-<sha12>/`）、清单重算（`547,314,592` / `16bcfbc2…` / 条目改为 `moocr-model-v2` / `totalBytes` 754,661,216）、下载中心建新条目并上传。旧条目 `moocr-model` 保留旧字节，0.4.x 客户端仍可下载。
4. **代价**：权重换了就必须发新版本，且已安装用户要重下一次 547 MB（文件本身就变了，旧文件不会被复用）。因此 0.5.0 同时带上了「下载中心优先」的清单，重新下载走 hub，比原来走 HF 快得多。

### S2.8 「一个运行时、两份权重」的对照方法

`weights:audit` 加 `--llama-bin <exe>`：对比权重时固定运行时，对比运行时时固定权重，一次只动一个变量。
否则「新组合比旧组合好」可能只是运行时带来的，换完权重才发现跟运行时无关。

## [S3] Out of Scope

- 不改 llama.cpp 归档来源（仍是 GitHub release 直链；需要时后续在清单里加下载中心镜像）。
- 不做远程运行时清单覆盖：清单仍随包发布，权重 URL 变更需要发版。
- 不自动切换权重或运行时：`--apply` / 换二进制都需要人显式执行（它们会改变所有用户下载的内容并强制一次发版）。
- 不保证旧版本客户端的权重复用：权重文件换了，0.4.x 用户升级到 0.5.0 后必须重下 547 MB。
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
- [x] T10: 权重 slug 只从清单派生（`slugOf(model.url)`，删掉 `hub.mjs` 里的 `SLUGS` 映射） — acceptance: `runtime` 测试断言 slug 与模型 id 对应且互不重复；`hub:weights -- --dry-run` 打印的 slug 与清单一致
- [x] T11: 漂移判据抽成 `scripts/lib/weights-drift.mjs`（HF API `lfs.oid` 权威比对 → 回退 HEAD 大小 → `unknown` 不阻断） — acceptance: 真实网络下 `model` 报 DRIFT、`mmproj` 报 OK
- [x] T12: `hub:release` 加漂移闸（drift 阻断、`--allow-drift` 绕过、`unknown` 只提示、`--dry-run` 不联网） — acceptance: 不加开关时 exit 1 并给出 `weights:audit` 指引；`--dry-run` 输出仍为零请求
- [x] T13: `npm run weights:audit`（检测 / `--evaluate` 双跑基准 / `--apply` 切换新 slug 并同步 hub / `--reuse-baseline` / `--force`） — acceptance: 检测零下载；候选加载失败给出原因行与「不可换」结论而不崩栈
- [x] T14: 对 547 MB 新候选真跑一次评估并记录结论 — acceptance: 结论与证据（张量/元数据/日志）写进本文件与 README 记录
- [x] T15: `docs/hub-publish.md` 与 README 补「上游换文件怎么办」 — acceptance: 文档命令与实现一致
- [x] T16: 认可机制与评估加固（`upstream-ack.json` 按上游 sha256、`--accept`；端口默认 8099 且占用即报错；结果文件按模型命名 + 跑前删旧 JSON；mmproj 漂移时配对正确） — acceptance: 记档后 `hub:release` 显示 `DRIFT(已认可)` 并放行；上游换新 sha 时重新阻断；`npm test` 不再硬编码条目 slug
- [x] T17: 认可必须有证据（`.weights-audit/candidate-verdict-<id>.json` 记同一上游 sha）+ 评估留痕与「大文件目录」分开（留痕放仓库内，不随 `--local-dir` 漂移） — acceptance: 未评估过时 `--accept` 拒绝并 exit 1；评估留痕存在时同一命令成功写档
- [x] T18: 升级 llama.cpp 到 `b13368`（清单 + `resources/llama/bin` + `--llama-bin` 支持） — acceptance: 新运行时可加载两份权重；`npm run verify:assets` 与 `npm run pack` 通过
- [x] T19: 同运行时下对比新旧权重并切换 — acceptance: 13 用例结构检查全过、准确率均值持平、耗时/吞吐/重复率无退化；`weights:audit -- --apply` 生成 `moocr-model-v2` 条目并更新清单
- [x] T20: 打包并发布 0.5.0 — acceptance: `hub:release` 建 release id=3 / asset id=8；`hub:verify -- --deep` 16 项全过；真实 `checkForUpdate('0.4.1')` 返回 `0.5.0 / source=hub` 且 digest 与本地安装包一致

## Journey log

- 决策由用户拍定：权重用「下载条目（/r/ + mirror_first）」而不是 Release 渠道；安装包用 Release 渠道；客户端下载与检查更新都是「下载中心优先、公共站兜底」。理由是权重是内容寻址的静态文件，条目形态能保留原地址并让 VPS 自己抓取，而安装包需要版本清单。
- 真发权重时撞上一件事：Hugging Face 上 `Xiaomi-OCR-0.Q4_K_M.gguf` 已被上传者换成 **547,314,592 字节**的新量化文件（清单固定的是 529,297,664），hf-mirror 也已同步成新文件。也就是说 0.4.1 之后新装用户从两个公共源下载都会 sha256 校验失败——公共源对内容寻址清单不可靠，这正好是本功能要解决的问题。本轮的处置：下载中心存**清单里那一份**（从本机上传），条目的原地址来源保留但带 `expected_size` / `expected_sha256`，上游换了文件时下载中心直接跳过而不是发出错字节。`runtime-manifest.json` 的哈希不改——要不要把清单重新指向新的 547 MB 文件是另一次产品决策，留待单独评估。
- 审查（独立 reviewer，只读）抓到四条真问题，都已修：① `hub:verify` 对「原地址来源」只判断存在不比对哈希，恰好漏掉上面那条最需要盯的路径；② `--dry-run` 只对 `release` 生效，`hub:weights -- --dry-run` 会真上传 500 MB；③ `docs/hub-publish.md` 声称支持 `.hub-token` 文件而脚本只读环境变量；④ `parseHubManifest` 原样返回相对 `assetUrl`，客户端只认 https 会下不了。另采纳两条建议：内容不符不再重试同一 URL（T9），清单非 JSON 时也回退 GitHub。
- 用 PowerShell 的 `Get-Content -Raw`（默认按 ANSI 解码）改本规格文件，把它写成了双重编码的乱码；发现后整篇重写。同一批改动里用 `[System.IO.File]::ReadAllText` 的地方（`.gitignore`、测试文件）没受影响。
- 用户提出「发版时发现上游换了文件要提醒、要测、要同步 hub」，据此加了 S2.6。三项决策：发布闸默认阻断、评估做「与当前权重同轮对比」、切换用新 slug 保留旧条目。
- 对 547 MB 候选真跑了一次：下载 → 校验 sha256 通过（`16bcfbc2…`）→ `llama-server` 加载失败，日志里是 `check_tensor_dims: tensor 'blk.0.ssm_beta.weight' not found`。两份 GGUF 的元数据对比：都是 `general.architecture=qwen35`、名字都是 `Xiaomi OCR 0`，但当前文件 320 个张量 / size_label `752M`，候选 299 个张量 / `773M`——同一个模型的新转换，张量集合变了，当前 llama.cpp `b12110` 不认识。**结论：不换。** 要跟进得先升级运行时再全套重测，不在本轮范围内（已写进 S3）。
- 对照基准本身跑通了（当前权重）：13 个用例全过，整页 6.84–12.88 s、decode 142–174 tok/s、参照准确率 74.6%–100%、重复率最大 0.177（dense-equations 与 handwrite-formula 两例 REPEAT）。这组数字是以后判断「新文件是否值得跟进」的基线。
- 第二轮独立审查（针对漂移链路）抓到 1 条 critical + 5 条 major，都已修：① `packages/runtime/test/run.ts` 仍硬编码 `['moocr-mmproj','moocr-model']`，一旦 `--apply` 换成 `-v2` 测试必红——改成「slug 与模型 id 对应 + 互不重复」；② 发版闸没有认可记忆，永久漂移会让每次发版都要 `--allow-drift`，加入 `upstream-ack.json`；③ `m0-bench` 非零退出时仍会读上一轮的结果文件，改成跑前删、非零即失败；④ 基准端口默认 8090 与应用 sidecar 撞车，改 8099 并在启动前探测占用；⑤ 候选下载在「上游没给 sha」时会把 `sha !== undefined` 判成漂移，白下 500 MB，改为仅在有力证据时严格比对；⑥ mmproj 漂移时把候选当主模型配上旧 mmproj，测的是另一个组合，改为按漂移对象换位。另修：`HF API` 拿不到时回退比大小、`--apply` 打印旧条目名时已被覆盖、路径只取 basename、`main()` 补 catch。
- 因为评估结论是「不可换」，用 `--accept` 把这次漂移记进 `packages/runtime/upstream-ack.json`（备注写明缺的张量与待升级的运行时）。于是发版不再被同一个上游 sha 反复拦，但上游再换文件时会重新阻断。
- 用户随后决定「一起做完再发 0.5.0」：升级运行时 + 换权重 + 发布一次完成。执行的顺序反过来印证了 S2.8 的价值——先确认 `b13368` 能读**两份**权重（向后兼容），再固定 `b13368` 比新旧权重，才敢在同一次发版里动两个变量。切完后 `upstream-ack.json` 失效（清单已与上游一致），删掉它，漂移判据恢复为 `OK`。
- 发版闸在 0.5.0 上是 `OK / OK`：清单已指向 HF 当前那份，所以不需要 `--allow-drift`。这也是「跟上上游」带来的额外好处：闸门回到安静状态。
