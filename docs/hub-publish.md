# 发版到自建下载中心（dl.yiun.top）

安装包与权重都托管在自建下载中心（`dl.yiun.top`），它是客户端的第一下载来源；
GitHub Releases 与 Hugging Face 只作备份。本文只讲怎么发、怎么验，为什么这么设计见
[下载中心分发](compose/spec/hub-distribution.md)。

固定的公开地址：

| 用途 | 地址 |
|---|---|
| 当前版本安装包 | `https://dl.yiun.top/u/moocr/stable` |
| 当前版本清单（版本号 / 更新说明 / 各文件 sha256） | `https://dl.yiun.top/u/moocr/stable/manifest.json` |
| Q4_K_M 权重 | `https://dl.yiun.top/r/moocr-model` |
| mmproj 权重 | `https://dl.yiun.top/r/moocr-mmproj` |

应用内下载顺序是「下载中心 → hf-mirror → huggingface」，落盘前一律按
`packages/runtime/runtime-manifest.json` 里的 sha256 校验；更新检查顺序是「下载中心清单 → GitHub Releases 最新 Release」。

## 一次发版要做什么

```bash
npm run pack                                    # typecheck + 资源校验 + 打包，产物在 release/
npm run hub:release                             # 发布到 moocr/stable（可先加 -- --dry-run 看清单）
npm run hub:verify -- --deep                    # 只读校验：条目、渠道、Range、字节比对
```

权重只在**换了模型文件**时才需要重发：

```bash
npm run hub:weights                             # 下载中心自己从 HF 抓；抓不到才用本机文件
npm run hub:weights -- --upload                  # 明确用本机 resources/models 里的文件上传
```

`hub:weights` 会先比对清单与上游：上游已经和清单不是同一份（上传者换过权重）就直接用本机
文件上传并打印原因，而不是等下载中心抓完 500 MB 才因 sha256 不符失败。加 `-- --dry-run`
只打印将建的条目与期望字节，不发请求。

## 上游权重换文件了怎么办

Hugging Face 上这类量化文件会被上传者原地替换，两个公共镜像会一起变，而客户端只认清单里的
sha256。`hub:release` 因此在发版前会先查一次上游（权威判据是 HF API 给的 `lfs.oid`，也就是内容
sha256，零下载）：

```bash
npm run hub:release
# DRIFT 权重 model：HF 上的 sha256 是 16bcfbc2…，清单是 1e497ff0…（547314592 字节 vs 529297664）
# OK    权重 mmproj：HF 的 lfs.sha256 与清单一致（207346624 字节）
# 错误：上游权重已不是清单里的那一份
```

看到 `DRIFT` 就**先别发**，按下面三步走：

```bash
# 1) 只查：哪些模型漂了、为什么（零下载）
npm run weights:audit

# 2) 评估：下载候选，用当前权重与候选权重各跑一遍同一套 13 用例基准
npm run weights:audit -- --evaluate

# 3) 只有结论不是「更差」时才切：换本地文件 + 改清单 + 建新条目上传
npm run weights:audit -- --apply
```

- 第 2 步会打印失败用例数、结构检查、参照准确率、整页耗时、decode tok/s、最大重复率的对照表，
  结论是「更好 / 可比 / 不建议换」。候选根本加载不了时它会给出 `llama-server` 日志里的原因行
  （例如 `check_tensor_dims: tensor 'blk.0.ssm_beta.weight' not found`），结论直接是「不可换」——
  那通常意味着新文件用了更新的转换格式，要先升级 llama.cpp 运行时，不是改个哈希就行。
- 第 3 步按约定**新建带版本后缀的条目**（`moocr-model-v2`、`-v3`…），旧条目保留旧字节，仍钉着旧
  哈希的老版本客户端还能从下载中心拿到它。清单里的条目地址因此是 slug 的唯一来源。
- 切完必须发一次新版本（客户端清单是随包发布的）：提版本 → `npm run pack` → `npm run hub:release` → `npm run hub:verify -- --deep`。
- 评估过、决定**不跟**这次上游替换（比如只是上游重新转换了权重）：把它记下来，发版时就不用每次加开关：

  ```bash
  npm run weights:audit -- --accept
  ```

  它按上游 sha256 记进 `packages/runtime/upstream-ack.json`（连同时间、评估结论与备注），
  之后 `hub:release` 会显示 `DRIFT(已认可)` 并放行。上游下次再换文件（sha256 变了）时闸门会重新亮。
  提交这个文件，团队里其他人发版也认这条决定。
  注意：`--accept` 只认**评估过**的结论——脚本会检查 `.weights-audit/` 里有没有这次上游文件的评估留痕，
  没有就直接拒绝并让你先跑 `--evaluate`。否则「懒得分折」和「评估后决定不跟」在闸门眼里长得一模一样。
- 只想这一版先过：`npm run hub:release -- --allow-drift`，下次发版还会再查。

## 凭据

只需要环境变量，不要把 Token 写进仓库：

| 变量 | 用途 |
|---|---|
| `HUB_URL` | 下载中心地址，默认 `https://dl.yiun.top` |
| `HUB_TOKEN` | 写操作必需。`hub:release` 要 `release:write`（项目 `moocr`），`hub:weights` 要 `links:write`；一个 Token 同时勾两项最省事 |
| `GITHUB_TOKEN` | 可选，仅 `hub:verify` 的版本漂移比对，用来避开匿名限流（匿名会 403，那一项显示 `SKIP`） |

在下载中心管理页「API Token」里签发；泄露后在同一页面吊销。
`.gitignore` 已忽略 `.hub-token`，所以也可以把 Token 写进仓库根目录的 `.hub-token`（脚本在
`HUB_TOKEN` 未设置时读它），这样每次发版不用再 export 一遍。

## 脚本行为

`scripts/hub.mjs` 三个子命令，全部走下载中心的 Bearer Token 接口，不碰管理页密码：

- `release`：`POST /api/v1/projects/moocr/releases` 建草稿 → `PUT …/assets`（本地算 sha256 走 `X-Content-SHA256`，服务端再算一次比对）→ `POST …/publish` 原子发布到 `stable`。任何一步失败都不发布，草稿留在管理页可删。更新说明取 `.github/release-notes-<version>.md`。
- `weights`：条目按 slug 幂等，已存在就替换来源；本地来源是 VPS 上的对象文件，原地址来源带 `expected_size` / `expected_sha256`，上游换成别的文件时下载中心会**跳过**它而不是把错字节发出去。
- `verify`：只用公开接口，模拟真实客户端的取法——解析条目、`HEAD` 大小、`Range` 续传、以及
  `--deep` 时取前 2 MB 与本地文件逐字节比对（第二块是从 1 MB 处续传的那一段）。发现下载中心
  落后于 GitHub 最新 tag 时打印 `WARN` 提醒去发版。

## 排障

- **`release` 报 401 / 403**：Token 不是 `moocr` 项目的 `release:write`，或项目 slug 不是 `moocr`。
- **`weights` 报「下载内容 SHA256 校验失败」**：上游已经不是清单里那一份文件了。用
  `npm run hub:weights -- --upload` 直接用本机 `resources/models` 里的文件；本机也没有的话，
  先把文件放回去（或重新 `npm run fetch`）。
- **`weights` 报 413 / 507**：超出配额（默认 10 GB）或 VPS 磁盘不足。
- **`verify` 报渠道清单 404**：这个渠道还没发布过；跑一次 `npm run hub:release`。
- **`verify` 报 Range 不是 206**：反向代理把 `Range` 吃掉了；检查 Nginx 站点是否关闭了缓冲、
  是否放到 `_hub_files` 的 `X-Accel-Redirect` 路径之后。
- **应用内更新看不到新版本**：先跑 `npm run hub:verify`，看是不是 `WARN GitHub 已发布…`——客户端
  在下载中心有结论时就不再问 GitHub，忘了发版就会漏。
