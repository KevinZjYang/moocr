---
feature: hub-distribution
status: in-progress
updated: 2026-12-18
source: feat/hub-distribution
---

# 涓嬭浇涓績锛坉l.yiun.top锛夊垎鍙戯細鏉冮噸涓庡畨瑁呭寘

## Report
[Not finalized yet]

## [S1] Problem

鏉冮噸涓庢洿鏂板綋鍓嶅叏闈犲叕鍏辩珯锛氭ā鍨嬭蛋 `huggingface.co`锛堥暅鍍?`hf-mirror.com`锛夛紝妫€鏌ユ洿鏂拌蛋 `api.github.com`銆?
涓ゅ閮戒細鐪熷疄澶辫触锛?00 MB 鏉冮噸鍦ㄥ浗鍐呯洿杩炵粡甯告柇娴侊紙涓嬭浇鍣ㄨ櫧鏈夐暅鍍忓洖閫€锛屼絾涓や釜婧愰兘鍦ㄥ澶栵級锛孏itHub API 浼?403 闄愭祦锛岄偅鏃躲€屾鏌ユ洿鏂般€嶅疄闄呬笂涓€娆￠兘娌℃煡鎴愶紝鐢ㄦ埛鍙湅寰楀埌澶辫触銆?
浣滆€呭凡鍦?VPS 涓婇儴缃蹭簡鑷缓涓嬭浇涓績锛坄dl.yiun.top`锛夛細鑳芥墭绠°€屽師鍦板潃 + 鏈湴澶囦唤銆嶄袱绫绘潵婧愮殑涓嬭浇鏉＄洰锛屼篃鑳芥寜椤圭洰/娓犻亾鍙戝竷 Release锛屼袱鑰呴兘鏀寔 `Range`銆乣ETag` 涓庢柇鐐圭画浼犮€備絾 moocr 涓€渚у畬鍏ㄦ病鏈夋帴涓娾€斺€擿runtime-manifest.json` 閲屾病鏈変笅杞戒腑蹇冨湴鍧€锛宍updater.ts` 鍙 GitHub API锛屼篃娌℃湁鎶婂畨瑁呭寘涓庢潈閲嶆帹鍒颁笅杞戒腑蹇冪殑鍙戝竷璺緞銆?
鐩爣锛氳**鏉冮噸涓嬭浇**涓?*搴旂敤鏇存柊**榛樿璧拌嚜寤轰笅杞戒腑蹇冿紝鍏叡绔欓檷绾т负鍏滃簳锛涘悓鏃朵繚鐣欎袱鏉″叧閿繚璇佲€斺€斾笅杞藉唴瀹规寜 sha256 鏍￠獙銆佺敤鎴疯兘鐪嬪埌鏉ユ簮銆?
## [S2] Design

### S2.1 涓嬭浇涓績涓婄殑璧勬簮褰㈡€?
**瀹夎鍖?鈫?Release**锛堥」鐩?`moocr`銆佹笭閬?`stable`锛岄渶 `release:write` Token锛夛細

| 椤?| 鍊?|
|---|---|
| 鍥哄畾涓嬭浇鍦板潃 | `https://dl.yiun.top/u/moocr/stable` |
| 鐗堟湰娓呭崟 | `https://dl.yiun.top/u/moocr/stable/manifest.json` |
| 涓绘枃浠?| `moocr-<version>-setup-x64.exe`锛堟瘡涓?Release 涓€涓富鏂囦欢锛?|

娓呭崟缁撴瀯锛堟湇鍔＄ `Hub.manifest`锛夛細
`{ project, channel, version, notes, published_at, assets: [{ id, filename, size, sha256, platform, arch, primary, url }] }`锛?`url` 涓?`/f/{asset_id}/{filename}`锛屼笅杞藉甫 `Content-Disposition` 涓?`Range` 鏀寔銆?
**鏉冮噸 鈫?涓嬭浇鏉＄洰**锛圠ink锛岄渶 `links:write` Token锛屾ā寮?`mirror_first`锛夛細

| slug | 鏂囦欢鍚?| 澶у皬 |
|---|---|---|
| `moocr-model` | `Xiaomi-OCR-0.Q4_K_M.gguf` | 529,297,664 |
| `moocr-mmproj` | `Xiaomi-OCR-0.mmproj-bf16.gguf` | 207,346,624 |

姣忎釜鏉＄洰鐨?`sources` 鍥哄畾涓ら」锛堥『搴忓嵆 `mirror_first` 涓嬬殑浼樺厛绾э級锛?
1. `{ kind: "local", asset_id }` 鈥斺€?VPS 鏈湴鏂囦欢锛岀敱 `POST /api/v1/import-url` 浠?Hugging Face 鎶撳彇锛堝甫 `expected_sha256`锛屾湇鍔＄鑷繁绠楀苟姣斿锛屼笉缁忚繃鏈満涓婅锛夛紱
2. `{ kind: "url", url: "https://huggingface.co/...", expected_size, expected_sha256 }` 鈥斺€?鍘熷湴鍧€鍏滃簳銆?
鍏紑鍦板潃 `https://dl.yiun.top/r/{slug}`锛沗filename_override` 鍐欐垚妯″瀷鏂囦欢鍚嶏紝鎵嬪姩涓嬭浇鏃舵枃浠跺悕姝ｇ‘銆?`GET /api/v1/resolve/{slug}` 鍏嶈璇佽繑鍥炶В鏋愬悗鐨勬潵婧愬垪琛紝鍙敤鏉ユ牳瀵规湰鍦版潵婧愮殑 `sha256` 涓?`size`銆?
### S2.2 瀹㈡埛绔潈閲嶆潵婧?
`packages/runtime/runtime-manifest.json`锛?
- `models[].url` 鈫?`https://dl.yiun.top/r/moocr-model`銆乣https://dl.yiun.top/r/moocr-mmproj`锛?- `models[].mirrors` 淇濇寔 `["https://hf-mirror.com/...", "https://huggingface.co/..."]`锛?- `bytes` / `sha256` 涓嶅彉鈥斺€斾笅杞藉櫒浠嶆寜娓呭崟鏍￠獙锛屼笅杞戒腑蹇冪粰閿欏瓧鑺傚氨涓㈠純骞舵崲婧愰噸璇曪紱
- `llama.archives` 涓嶅姩锛圙itHub release 鐩撮摼锛岃 S3锛夈€?
`download.ts` 鐨勩€寀rl 鈫?mirrors 鈫?涓嬩竴杞€嶉€昏緫涓嶅彉锛屾墍浠ヨ繖鏄函閰嶇疆鏀瑰姩锛氫笅杞戒腑蹇冧紭鍏堬紝涓や釜鍏叡闀滃儚鍏滃簳銆?
### S2.3 瀹㈡埛绔洿鏂版鏌ワ紙hub 浼樺厛锛孏itHub 鍏滃簳锛?
`apps/desktop/src/updater.ts` 鏂板涓嬭浇涓績閫氶亾锛?
1. `GET {HUB}/u/moocr/stable/manifest.json`锛? 绉掕秴鏃讹紙涓?GitHub 閫氶亾鍚岄噺绾э級銆?2. 鎴愬姛 鈫?`parseHubManifest(json, current)` 鍒ゅ畾锛?*涓嶅啀璁块棶 GitHub**銆?3. 澶辫触锛堢綉缁滈敊璇?/ 闈?2xx / 瑙ｆ瀽澶辫触 / 娓呭崟閲屾病鏈夌増鏈彿锛夆啋 閫€鍥炵幇鏈?`api.github.com` 璺緞锛岃涓轰笉鍙樸€?4. 涓ゆ潯閮藉け璐?鈫?`{ kind: 'failed' }`锛宍reason` 鍚屾椂缁欏嚭涓ゆ潯璺悇鑷殑鍘熷洜銆?
鍒ゅ畾瑙勫垯锛?
- 鐗堟湰姣旇緝娌跨敤 `isNewer`锛堜笌 GitHub 閫氶亾鍚屼竴濂楋級銆?- 璧勪骇鎸戦€夛細浼樺厛 `moocr-*-setup-*.exe`锛屽叾娆′换鎰?`.exe`锛涢兘娌℃湁 鈫?`assetUrl: null`锛堝彧鎻愮ず锛屼笉涓嬭浇锛屼笌鐜版湁琛屼负涓€鑷达級銆?- `digest` 鐢辨竻鍗曢噷鐨?`sha256` 鎷兼垚 `sha256:<hex>`锛屼簬鏄?*涓嬭浇涓績閫氶亾姘歌繙鏈夋憳瑕佸彲鏍￠獙**锛圙itHub 閫氶亾鐨勮€?Release 鍙兘娌℃湁锛夈€?- `notes` 鍙栨竻鍗?`notes`锛堟埅鏂?2000 瀛楃锛夛紱`pageUrl` 鎸囧悜 `{HUB}/u/moocr/stable`銆?- `UpdateInfo` 澧炲姞 `source: 'hub' | 'github'`锛岀晫闈㈡嵁姝よ鏄庢潵婧愶紝鑰屼笉鏄‖缂栫爜 GitHub銆?
鍙栬垗锛堟槑纭褰曪級锛氫笅杞戒腑蹇冩垚鍔熷嵆鐭矾锛屼笉鍐嶆煡 GitHub銆備唬浠锋槸銆屽繕浜嗘妸鐗堟湰鍙戝埌涓嬭浇涓績銆嶄細璁╁鎴风鐪嬩笉鍒拌繖娆℃洿鏂帮紱鐢?`npm run hub:verify` 瀵规瘮 GitHub 鏈€鏂?tag 涓庝笅杞戒腑蹇冪増鏈€佽惤鍚庢椂鎶ヨ锛屼互鍙婂彂甯冩竻鍗曢噷鐨?hub 姝ラ鍏滀綇銆傚弽杩囨潵锛堝厛鏌?GitHub 鍐嶆煡 hub锛変細璁╁浗鍐呯敤鎴风户缁壙鎷?GitHub 闄愭祦鐨勪笉纭畾鎬э紝涓庢湰鍔熻兘鐩殑鐩稿弽銆?
鎷ㄦ祴鎺ュ彛闇€瑕佸彲娉ㄥ叆锛歚checkForUpdate(current, { repo?, hubBase?, fetchImpl? })`锛岄粯璁ゅ€间繚鎸佺幇鏈夊父閲忥紝娴嬭瘯鐢ㄦ敞鍏ョ殑 `fetchImpl` 鏂█銆宧ub 鎴愬姛鏃朵笉鎵?GitHub銆嶃€?
### S2.4 鍙戝竷鑴氭湰 `scripts/hub.mjs`

Node 鍘熺敓瀹炵幇锛坄fetch` + `node:crypto`锛夛紝鏃犵涓夋柟渚濊禆锛涘嚟鎹粠鐜鍙橀噺璇伙紝浠庝笉鎵撳嵃 Token銆?
| 鍛戒护 | 琛屼负 |
|---|---|
| `npm run hub:release [-- --dry-run] [--file <path>]` | 鐗堟湰鍙?`package.json`锛涘畨瑁呭寘榛樿 `release/moocr-<version>-setup-x64.exe`銆傛祦绋嬶細`POST /api/v1/projects/moocr/releases` 寤鸿崏绋?鈫?`PUT /api/v1/releases/{id}/assets?filename=鈥?primary=1`锛堟湰鍦扮畻 sha256 璧?`X-Content-SHA256`锛夆啋 `POST /api/v1/releases/{id}/publish` 鍙戝竷鍒?`stable`銆備换浣曚竴姝ュけ璐ラ兘涓嶅彂甯冦€俙--dry-run` 鍙墦鍗扮増鏈?鏂囦欢/澶у皬/sha256锛屼笉鍙戣姹傘€?|
| `npm run hub:weights` | 瀵规竻鍗曢噷姣忎釜妯″瀷锛歚GET /api/v1/links` 鎵?slug 鈫?涓嶅瓨鍦ㄥ垯 `POST /api/v1/import-url {url, filename, expected_sha256}` 鎶撳彇锛屽啀 `POST /api/v1/links` 寤烘潯鐩紱宸插瓨鍦ㄤ絾鏈湴鏉ユ簮 sha256 涓庢竻鍗曚笉涓€鑷?鈫?閲嶆柊 import 鍚?`PATCH /api/v1/links/{id}` 鏇挎崲 sources銆?|
| `npm run hub:verify` | 鍙鏍￠獙锛岃緭鍑?PASS/FAIL 琛屼笌鎬绘暟锛?br>路 鏉冮噸锛歚/api/v1/resolve/{slug}` 鐨勬湰鍦版潵婧?`sha256`/`size` 涓庢竻鍗曚竴鑷达紱`HEAD /r/{slug}` 200 涓?`Content-Length` 涓€鑷达紱`Range: bytes=0-1023` 杩斿洖 206 涓旈暱搴?1024銆?br>路 鏇存柊锛歚/u/moocr/stable/manifest.json` 鐨?`version` 绛変簬 `package.json`锛涗富鏂囦欢 sha256 涓庢湰鍦板畨瑁呭寘涓€鑷达紙鏈湴娌℃湁鍒欏彧鎶ユ竻鍗曚晶锛夛紱璧勪骇 `HEAD` 200銆?br>路 婕傜Щ锛氳 GitHub `releases/latest` 鐨?tag锛屾瘮涓嬭浇涓績鐗堟湰鏂板氨鎵撳嵃璀﹀憡锛堜笉澶辫触锛夈€?|

鐜鍙橀噺锛歚HUB_URL`锛堥粯璁?`https://dl.yiun.top`锛夈€乣HUB_TOKEN`锛堝啓鎿嶄綔蹇呴渶锛夈€乣GITHUB_TOKEN`锛堝彲閫夛紝浠呯敤浜庢紓绉绘瘮瀵归伩寮€闄愭祦锛夈€?
### S2.5 鏂囨涓庢枃妗?
- `apps/desktop/src/main.ts`锛氳嚜鍔ㄦ鏌ユ洿鏂扮殑鎻愮ず銆佸畨瑁呭寘鏍￠獙纭妗嗕笉鍐嶆妸鏉ユ簮鍐欐垚銆宎pi.github.com / GitHub Release銆嶏紝鏀逛负銆屼笅杞戒腑蹇冧笌 GitHub銆嶈繖绫讳笉缁戝畾鍗曚竴绔欑偣鐨勮娉曘€?- `README.md`锛氬畨瑁呯珷鑺傜洿鎺ョ粰 `https://dl.yiun.top/u/moocr/stable`锛涖€屽叏绋嬪彧璁块棶 Hugging Face / GitHub銆嶈ˉ涓婅嚜寤轰笅杞戒腑蹇冿紱妫€鏌ユ洿鏂拌鏄庢敼涓恒€屽厛鏌ヤ笅杞戒腑蹇冿紝澶辫触鍥為€€ GitHub銆嶏紝骞跺啓鏄庝笅杞戒腑蹇冮€氶亾鑷甫 sha256 鎽樿銆?- `docs/hub-publish.md`锛氬彂鐗堟竻鍗曪紙`npm run hub:release` 鈫?鏉冮噸鏈夊彉鏃?`npm run hub:weights` 鈫?`npm run hub:verify`锛変笌澶辫触鎺掗殰銆?
## [S3] Out of Scope

- 涓嶆敼 llama.cpp 褰掓。鏉ユ簮锛堜粛鏄?GitHub release 鐩撮摼锛涢渶瑕佹椂鍚庣画鍦ㄦ竻鍗曢噷鍔犱笅杞戒腑蹇冮暅鍍忥級銆?- 涓嶅仛杩滅▼杩愯鏃舵竻鍗曡鐩栵細娓呭崟浠嶉殢鍖呭彂甯冿紝鏉冮噸 URL 鍙樻洿闇€瑕佸彂鐗堛€?- 涓嶅紩鍏?`electron-updater` / 澧為噺鏇存柊锛涘畨瑁呭寘浠嶆槸鍏ㄩ噺 NSIS銆?- 涓嶆敼涓嬭浇涓績鏈嶅姟绔唬鐮侊紙`links:write` Token 涓?`import-url` 鐢辩敤鎴峰凡瀹屾垚鐨勪笂娓告敼鍔ㄦ彁渚涳級銆?- 涓嶈嚜鍔ㄥ寲涓嬭浇涓績鐨勭鐞嗛〉鎿嶄綔锛氬垱寤洪」鐩€佺鍙?Token 浠嶆槸浜哄湪绠＄悊椤靛仛涓€娆°€?- 涓嶅仛鏉冮噸鍒嗙墖 / CDN / 骞跺彂鍔犻€熴€?
## Tasks

- [ ] T1: `runtime-manifest.json` 鐨勬ā鍨?`url` 鎸囧悜 `https://dl.yiun.top/r/{slug}`锛宍mirrors` 淇濇寔涓や釜鍏叡闀滃儚 鈥?acceptance: `npm run hub:verify` 鐨勬潈閲嶆涓夐」妫€鏌ュ叏閮?PASS锛堜緷璧?T5銆乀6锛?- [ ] T2: `updater.ts` 澧炲姞涓嬭浇涓績閫氶亾锛坄parseHubManifest` + `checkForUpdate({hubBase, fetchImpl})` + `UpdateInfo.source`锛?鈥?acceptance: 鏂板鍗曟祴瑕嗙洊 hub 浼樺厛銆乭ub 澶辫触鍥為€€ GitHub銆佷袱鏉￠兘澶辫触锛沗npm test` 鍏ㄧ豢
- [ ] T3: `main.ts` 鐨勭敤鎴峰彲瑙佹枃妗堝幓鎺夊銆宎pi.github.com / GitHub Release銆嶇殑纭紪鐮?鈥?acceptance: 鎵樼洏/瀵硅瘽妗嗘枃妗堟敼涓恒€屼笅杞戒腑蹇冧笌 GitHub銆嶏紝`npm run typecheck` 閫氳繃
- [ ] T4: `scripts/hub.mjs` 涓変釜瀛愬懡浠?+ `package.json` 鑴氭湰 + `.gitignore` 蹇界暐 `.hub-token` 鈥?acceptance: `npm run hub:release -- --dry-run` 鎵撳嵃鐗堟湰/鏂囦欢鍚?澶у皬/sha256 涓旈浂缃戠粶璇锋眰锛沗npm run hub:verify` 鍦ㄦ湭鍙戝竷鏃剁粰鍑烘竻鏅扮殑 FAIL 琛岃€屼笉鏄穿鏍?- [ ] T5: 鍦ㄤ笅杞戒腑蹇冨垱寤轰袱涓潈閲嶆潯鐩紙import-url 鎶?HF + 鏈湴鏉ユ簮锛?鈥?acceptance: `GET /api/v1/resolve/moocr-model` 鐨勬湰鍦版潵婧?sha256 涓庢竻鍗曚竴鑷?- [ ] T6: 鎶?0.4.1 瀹夎鍖呭彂甯冨埌 `moocr` 鐨?`stable` 娓犻亾 鈥?acceptance: `/u/moocr/stable/manifest.json` 鐨?`version` 涓?`0.4.1`锛屼富鏂囦欢 sha256 涓庢湰鍦颁竴鑷达紝`/u/moocr/stable` 杩斿洖 200
- [ ] T7: 鐪熷疄绔埌绔獙璇侊紙渚濊禆 T1鈥揟6锛?鈥?acceptance: `npm run hub:verify` 鍏ㄧ豢锛涗粠 `/r/{slug}` 涓?`/u/moocr/stable` 鍚勫彇 1 MB 骞剁画浼犱竴娈碉紝瀛楄妭涓庢湰鍦颁竴鑷?- [ ] T8: README 涓?`docs/hub-publish.md` 鏇存柊 鈥?acceptance: 鏂囨。閲岀殑鍦板潃銆佸懡浠ゃ€佽仈缃戣鏄庝笌瀹炵幇涓€鑷?
## Journey log

- 鍐崇瓥鐢辩敤鎴锋媿瀹氾細鏉冮噸鐢ㄣ€屼笅杞芥潯鐩紙/r/ + mirror_first锛夈€嶈€屼笉鏄?Release 娓犻亾锛涘畨瑁呭寘鐢?Release 娓犻亾锛涘鎴风涓嬭浇涓庢鏌ユ洿鏂伴兘鏄€屼笅杞戒腑蹇冧紭鍏堛€佸叕鍏辩珯鍏滃簳銆嶃€傜悊鐢辨槸鏉冮噸鏄唴瀹瑰鍧€鐨勯潤鎬佹枃浠讹紝鏉＄洰褰㈡€佽兘淇濈暀鍘熷湴鍧€骞惰 VPS 鑷繁鎶撳彇锛岃€屽畨瑁呭寘闇€瑕佺増鏈竻鍗曘€?- 鐪熷彂鏉冮噸鏃舵挒涓婁竴浠朵簨锛欻ugging Face 涓?`Xiaomi-OCR-0.Q4_K_M.gguf` 宸茶涓婁紶鑰呮崲鎴?**547,314,592 瀛楄妭**鐨勬柊閲忓寲鏂囦欢锛堟竻鍗曞浐瀹氱殑鏄?529,297,664锛夛紝hf-mirror 涔熷凡鍚屾鎴愭柊鏂囦欢銆備篃灏辨槸璇?0.4.1 涔嬪悗鏂拌鐢ㄦ埛浠庝袱涓叕鍏辨簮涓嬭浇閮戒細 sha256 鏍￠獙澶辫触鈥斺€斿叕鍏辨簮瀵瑰唴瀹瑰鍧€娓呭崟涓嶅彲闈狅紝杩欐濂芥槸鏈姛鑳借瑙ｅ喅鐨勯棶棰樸€傛湰杞殑澶勭疆锛氫笅杞戒腑蹇冨瓨**娓呭崟閲岄偅涓€浠?*锛堜粠鏈満涓婁紶锛夛紝鏉＄洰鐨勫師鍦板潃鏉ユ簮淇濈暀浣嗗甫 `expected_size`/`expected_sha256`锛屼笂娓告崲浜嗘枃浠舵椂涓嬭浇涓績鐩存帴璺宠繃鑰屼笉鏄彂鍑洪敊瀛楄妭銆俙runtime-manifest.json` 涓嶅仛鏀瑰姩鈥斺€旇涓嶈鎶婃竻鍗曢噸鏂版寚鍚戞柊鐨?547 MB 鏂囦欢鏄彟涓€娆′骇鍝佸喅绛栵紙浼氬己鍒舵墍鏈夌敤鎴烽噸涓嬫潈閲嶏級锛岀暀寰呭崟鐙瘎浼般€?