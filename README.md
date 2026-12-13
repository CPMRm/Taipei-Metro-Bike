# 雙北捷運 YouBike（v2026.12.12-5）

臺北／新北捷運「下一班」＋ YouBike 即時車數的單頁網站，資料來自交通部
**TDX 運輸資料流通服務平臺**官方 API。與既有雙北公車網站（Taipei-eBus /
`bus-api-tw` Worker）完全獨立：新 repo、新 Worker，不共用程式、不互相影響。

## 功能（v1）

- **首頁**：通勤收藏卡（localStorage，捷運下一班＋YouBike 車數）、附近捷運站與
  YouBike（定位；拒絕定位時以臺北車站為預設中心並可搜尋）、營運通告、
  路線快速入口、熱門站。深／淺色（記住選擇，首次跟隨系統），手機直向優先。
- **捷運**（TRTC 臺北捷運＋NTMC 新北捷運）：站名搜尋（臺／台正規化、同名轉乘站
  合併一列）、路線瀏覽（路線色）、車站頁顯示所屬路線、方向一律寫「往終點站」。
  下一班三層並逐項標示來源：
  1. LiveBoard 有資料 →「列車進站中」（即時看板）
  2. StationTimeTable 推導下一班發車（含跨午夜深夜班次、末班後指向明日首班）
  3. 無站別時刻表（如文湖線）→ Frequency 班距推估，誠實標示「班距推估」
  另顯示首末班與營運通告。
- **推估列車位置**（路線頁站序條）：依起站發車時刻＋S2STravelTime 站間行駛／
  停靠秒數推估列車目前在哪兩站之間，LiveBoard 進站中的站以「進站中（即時看板）」
  校正標示。**UI 明確標示「依時刻表推估，非即時 GPS」**。無時刻表路線只顯示
  班距、不畫推估列車。
- **YouBike**（Taipei＋NewTaipei）：站名搜尋、附近查詢（距離排序）、可借／可還
  數量（含電輔車數，若資料有提供）、沒車／滿站／車輛很少／暫停營運狀態色、收藏。
- **跨運具**：捷運車站頁顯示出站附近 YouBike 即時車數；YouBike 站頁顯示最近
  捷運站。Leaflet 地圖標記。
- **錯誤分流**：查無資料與「資料來源忙碌」嚴格分開；忙碌時退避重試、
  保留舊畫面，絕不把忙碌誤報成查無（公車站學到的教訓）。

## 為什麼「下一班」不能只靠 LiveBoard（重要限制）

TDX `LiveBoard` 只支援 TRTC／KRTC／TYMC／KLRT；且 **TRTC 只列即將進站的列車**
（`EstimateTime` 恆為 0、單位分鐘），大多數站當下不在清單內是正常現象、不是
錯誤。NTMC 完全不支援 LiveBoard（Worker 直接擋下並回明確說明）。所以下一班
以站別時刻表推導為主、LiveBoard 為校正、班距為 fallback。

## 真即時列車位置（v2 候選，需另申請）

TDX 的 `LivePosition` 只支援高雄輕軌（KLRT），TRTC／NTMC 會回 400，
**沒有列車 GPS 座標**，所以 v1 只能做時刻表推估。
臺北捷運公司自家 API 有「列車位置（以車號查下一站與剩餘時間）」
「列車到站倒數」「車廂擁擠度」，但需另外申請會員與金鑰，不在本次 TDX 範圍。
若之後申請到，可作為 v2：Worker 加一條北捷 API proxy（金鑰一樣放 Secret），
站序條改用真實到站倒數校正推估位置，並加上擁擠度顯示。

## 架構

```
index.html（GitHub Pages 單檔前端，Leaflet 地圖）
   │  GET /api/metro/...  /api/bike/...
worker/src/index.js（Cloudflare Worker：metro-bike-api-tw）
   │  TDX token（Secret）+ 白名單 + 快取 + stale fallback
TDX 官方 API（tdx.transportdata.tw）
```

Worker 白名單（其餘一律 400/404，不當開放跳板）：

- Metro：`Station / Line / StationOfLine / LiveBoard（僅 TRTC）/ Alert /
  StationTimeTable / FirstLastTimetable / Frequency / ODFare / S2STravelTime`
  × 系統 `TRTC / NTMC`
- Bike：`Station / Availability` × 城市 `Taipei / NewTaipei`
- 參數：僅 `$filter`（限定形式）、`$spatialFilter=nearby(lat,lon,m)`、
  `$top`（1–2000）、`$format`
- 快取：靜態資料 6 小時（Frequency/S2STravelTime 24 小時）、Alert 10 分鐘、
  LiveBoard 15 秒、YouBike 車數 30 秒；上游 429/5xx 時回 stale 副本
  （即時資料最多 10 分鐘、靜態最多 1 天），沒有副本才回 429＋`Retry-After`。
  **token 與回應快取走 KV（binding `METRO_CACHE`）跨 isolate 共用**；
  workers.dev 上 Cache API 存不住（2026-12-13 實證），未綁 KV 時 fallback
  記憶體＋Cache API 不會壞、但尖峰會撞 TDX 限流。回應標頭 `X-Cache`
  （HIT/MISS/STALE）＋`X-Cache-Source`（kv/cache-api）可驗證快取是否真生效。
  即時資料 KV 寫入節流（stale 副本最多每 5 分鐘刷新，省免費 KV 寫入額度）。
- CORS：只允許 `ALLOWED_ORIGINS`（預設 `https://cpmrm.github.io`）。

## 部署步驟（Chang 照做即可）

> 全程不碰 `bus-api-tw` 與 `tg-order-bot` 兩個既有 Worker。

1. **建 GitHub repo**：在 GitHub 建公開 repo `CPMRm/Taipei-Metro-Bike`，
   把本專案的 `index.html`、`manifest.json`、`sw.js`、`icon.svg`、`README.md`
   （要的話連 `worker/`、`test/`）推上去。
2. **開 GitHub Pages**：repo → Settings → Pages → Source 選 `main` 分支根目錄。
   網址會是 `https://cpmrm.github.io/Taipei-Metro-Bike/`。
3. **建 KV**：Cloudflare 後台 → Workers & Pages → KV → Create namespace，
   名稱填 `metro-cache`。（與公車的 `bus-cache` 分開，不要共用。）
4. **建新 Cloudflare Worker**：Cloudflare 後台 → Workers → Create →
   名稱填 `metro-bike-api-tw`，把 `worker/src/index.js` 全文貼上並 Deploy。
   （或本機 `cd worker && npx wrangler deploy`。）
5. **綁 KV**：該 Worker → Settings → Bindings → Add → KV namespace，
   Variable name 填 `METRO_CACHE`、namespace 選 `metro-cache`，
   Save and deploy。**沒綁這步快取等於沒做**（Cache API 在 workers.dev 存不住）。
6. **加 Secret 與變數**（在新 Worker 的 Settings → Variables and Secrets）：
   - Secret：`TDX_CLIENT_ID`、`TDX_CLIENT_SECRET`（用你既有的 TDX 金鑰即可，
     值只貼在 Cloudflare，不要貼進程式或聊天）
   - Variable：`ALLOWED_ORIGINS` = `https://cpmrm.github.io`
7. **改前端 API 網址那一行**：`index.html` 最上方
   `const API_BASE = 'https://metro-bike-api-tw.example.workers.dev/api';`
   改成你的 Worker 網址（例如
   `https://metro-bike-api-tw.<你的子網域>.workers.dev/api`），commit 上去。
8. **驗證**：先開 `https://<worker>/health` 應回
   `{"ok":true,"service":"metro-bike-api-tw"}`；再循序打兩次同一個靜態查詢
   （如 `/api/metro/Line/TRTC`），第二次應回 `X-Cache: HIT` 且
   `X-Cache-Source: kv`，才算 KV 真生效；最後開 Pages 網站搜「板橋」，
   確認頁尾版本與下一班正常、無忙碌橫幅。

### 本機預覽／測試

- 不部署也能看版面：本機開靜態伺服器後加 `?demo=1`
  （例：`python3 -m http.server 8000` → `http://localhost:8000/?demo=1`），
  畫面會明確標示「示範資料模式」，數字不是真的。
- 接真實 Worker 本機測：`?api=https://<worker>/api`，並暫時把
  `http://localhost:8000` 加進 Worker 的 `ALLOWED_ORIGINS`，測完移除。
- 單元測試：`npm test`（Worker mock TDX/KV＋前端純邏輯，37 項）。

## 真實資料驗證（2026-12-12，經已部署 Worker 循序查詢）

- StationTimeTable TRTC/NTMC：`ServiceDay` 同時有 `ServiceTag`（平日/假日）與星期布林；
  `Timetables[].DepartureTime` 為 "HH:MM"（NTMC 另有 ArrivalTime）；同站同方向可有多個終點
  （全程車＋區間車，如 BL12 往頂埔/亞東醫院/南港展覽館/昆陽，昆陽僅平日）。
  **終點站 ID 欄位 TDX 拼成 `DestinationStaionID`（少一個 t）**，前端已相容兩種拼法。
- 文湖線 BR01 StationTimeTable 回空陣列，確認無站別時刻表，走 Frequency 班距 fallback；
  BR 班距實測存在（尖峰 2–4 分、離峰 4–10 分、23:00 後 12 分）。
- S2STravelTime：包裝形狀 `[{LineID, RouteID, TravelTimes:[...]}]`，同線多 RouteID；
  `RunTime`/`StopTime` 為秒，StopTime 是 FromStation 停靠秒數（起站段為 0）。
- Frequency：`Headways[{StartTime,EndTime,MinHeadwayMins,MaxHeadwayMins}]`，末段 EndTime "00:00"。
- FirstLastTimetable：`FirstTrainTime`/`LastTrainTime`，同樣是 `DestinationStaionID` 拼法。
- Line：`LineColor` 帶 `#`；StationOfLine 無 LineName（前端由 Line 資料補），Stations 含 Sequence。
- Alert：正常營運回 `{Alerts:[{Title:"正常營運",Status:1}]}`，前端已濾掉不當通告顯示。
- LiveBoard 進站中列車 `ServiceStatus=0`，前端只看 EstimateTime、不以 ServiceStatus 過濾。
- YouBike 雙北：Station/Availability 欄位相符，站名帶 `YouBike2.0_` 前綴（顯示時去掉），
  電輔明細 `AvailableRentBikesDetail{ElectricBikes}` 存在。

## 待真實資料實測清單（部署後確認）

以下欄位是依 TDX 文件與社群 SDK 文件（tdx-taiwan docs/metro.md 等）撰寫、
程式已做防禦性處理，但**尚未用真實 TDX 資料驗證**：

- TRTC `StationTimeTable` 實際欄位形狀（`ServiceDay` 星期布林 vs `ServiceTag`、
  `Timetables[].DepartureTime`），以及文湖線確實無站別時刻表。
- NTMC 各 endpoint 資料完整度（時刻表／首末班／班距／Alert 是否都有；
  Alert 文件只列 TRTC 等系統，NTMC 可能無通告，前端只查 TRTC 通告）。
- `S2STravelTime` 實際形狀（扁平陣列 vs `TravelTimes` 包裝、
  `RunTime`/`TravelTime`/`StopTime` 欄位名）— 推估列車位置準確度取決於此。
- `Frequency` 的 `Headways` 欄位形狀與時段切分。
- `Alert` wrapper（`{Alerts:[...]}`）與 `Status` 語意（1=正常營運）。
- YouBike `ServiceStatus` 語意（1 正常／2 暫停／0 停止）、
  `AvailableRentBikesDetail` 電輔車欄位、`$spatialFilter` 在 Bike Station 的行為。
- 手機真實定位、PWA 安裝與更新提示、深淺色在手機上的實際觀感。

## 檔案

| 檔案 | 說明 |
| --- | --- |
| `index.html` | 前端單檔（v2026.12.12-5） |
| `manifest.json` / `sw.js` / `icon.svg` | PWA |
| `worker/src/index.js` / `worker/wrangler.toml` | Cloudflare Worker proxy |
| `test/worker.test.mjs` / `test/frontend.test.mjs` | 單元測試（`npm test`） |

## v2026.12.12-3：資料來源忙碌常態化修復（只改前端，Worker 未動）

2026-12-12 21:29 正式站實測：首頁附近／通告／路線全忙碌、YouBike 搜尋失敗，
單一 Availability 請求也 429。根因是 TDX 金鑰與公車站/App 共用、瞬間上限低，
而舊版首頁冷啟動約 9 個請求（附近捷運 Station×2＋YouBike Station/Availability×4
＋Alert＋Line×2）由四個區塊平行轟出，站頁約 11 個；Frequency、YouBike 站點
搜尋每次重打，沒有前端快取。

修法（`index.html`）：

- **全域請求佇列**：同時最多 2 個、啟動間隔 350ms、相同 URL 去重合併；
  429/5xx/網路錯誤指數退避重試最多 3 次（約 1s/2.5s/5s＋jitter，
  尊重 `Retry-After`），重試期間 banner 顯示「正在自動重試」。
- **快取**：靜態資料（捷運 Station/Line/StationOfLine、StationTimeTable、
  FirstLast、Frequency、S2STravelTime、YouBike Station）localStorage 快取
  12–24 小時（帶版本號、站點清單只存必要欄位），SWR 先渲染再背景更新；
  即時資料（LiveBoard 30s、Availability 45s、Alert 60s）記憶體短快取，
  失敗時有舊副本先用舊副本。
- **首頁分級載入**：先框架＋熱門站＋收藏卡＋地圖初始化，再循序
  附近 → 通告 → 路線 → 收藏即時資訊；各區塊部分成功先顯示，
  失敗有重試按鈕並 10 秒後自動重試一次。
- **YouBike 搜尋/附近**改走快取站點清單本機搜尋與距離計算，
  只查命中站的 Availability（StationUID or 批次），不再每次打雙市 contains/spatial。
- 附帶修復：首末班獨立區塊（失敗顯示重試、不消失）、搜尋結果卡片滿寬、
  地圖初始化與 invalidateSize 時機、僅平日方向（如往昆陽）假日白天隱藏、
  平日顯示「平日限定」標示。

預期請求數：首頁冷啟動仍約 9 個唯一請求但循序節流送出；
快取暖機後首頁約 3 個（Availability×≤2＋Alert），搜尋約 ≤2 個，
捷運站頁約 3 個（LiveBoard＋附近 Availability×≤2）。
部署後需驗證：正式站冷/暖啟動、搜尋板橋與 YouBike、站頁首末班、
手機定位、429 窗口下重試與舊資料顯示。

## v2026.12.12-4：忙碌 banner 生命週期修復

正式站 v3 實測資料全正常，但站頁「正在自動重試」橫幅在資料齊全後不消失：
重試時只掛橫幅、成功後沒人清除（附近 YouBike 在下一班之後載入，
其重試橫幅成功後一直掛著）。改為每請求 token 計數的狀態機
（`createBusyBannerTracker`）：任一請求重試中顯示重試、全部結束且無失敗
自動清除、只有最終失敗才留下「自動重試後仍載入失敗」訊息；
有舊資料可用視同成功清除；背景更新不碰橫幅；並發成功不誤清他人狀態。

## v2026.12.12-5：忙碌常態化根治（Worker 改 KV＋前端橫幅分級）

2026-12-13 23:31 Chang 手機實測：板橋站下一班明明正常，頁面卻掛著
「資料來源忙碌，自動重試後仍載入失敗」大橫幅。循序打正式 Worker 證實
StationTimeTable/Station/Line 等回 429 `API rate limit exceeded`，且同 URL
連打 `X-Cache` 永遠 MISS。根因與同日下午 `bus-api-tw` 事故相同：
**workers.dev 上 Cache API 存不住**，token 幾乎每次重換＋回應無快取，
撞 TDX 瞬間限流；前端佇列只能減緩、擋不住跨 isolate 重換 token。

修法：

- **Worker 改 KV 版**（binding `METRO_CACHE`，namespace `metro-cache`）：
  token 與回應快取走 KV 跨 isolate 共用（條目帶 savedAt/ttl/staleTtl，
  expirationTtl 對齊 stale 上限）；429/5xx 有 stale 回 stale、沒有才回
  429＋`Retry-After`；即時資料 KV 寫入節流（stale 副本 5 分鐘刷新一次，
  省免費額度）；未綁 KV fallback 記憶體＋Cache API 不會壞。
  Frequency/S2STravelTime 快取拉長到 24 小時。
- **前端橫幅分級**：全域忙碌橫幅只在主資料失敗（下一班本體/搜尋無結果/
  詳情主體）時顯示；輔助請求（Frequency/首末班/LiveBoard/附近 YouBike/
  通告/收藏即時資訊）失敗只在該區塊顯示失敗＋重試，不再嚇人。
- **YouBike 全量清單壓縮**：站點清單壓成陣列列存 localStorage（約縮到
  1/3，雙市都存得下，不再配額爆掉每次重打）；附近查詢先載所在城市、
  邊界地帶才補另一市，首頁不再同時載雙市全量。
- **站頁少打一發**：Frequency 只在無時刻表方向（文湖線等）才查，
  有時刻表的站不再每次站頁都打全系統班距。

預期請求數：Worker KV 暖機後靜態查詢幾乎不打 TDX（6–24 小時一發）、
token 一天約一發；前端站頁冷啟動 3 發（時刻表＋首末班＋LiveBoard，
Frequency 省下）、暖機只剩 LiveBoard＋附近車數；首頁附近 YouBike
全量由雙市降為單市（邊界才雙市）。
部署步驟見上方「部署步驟」3–5（建 KV `metro-cache`、綁 `METRO_CACHE`、
貼新版 Worker 程式），前端推 GitHub 後確認頁尾 v2026.12.12-5。

### v2026.12.12-5 追加（同版未部署）：行駛動畫＋擁擠度元件預留

- 路線站序條列車標記平滑行駛動畫：每秒在本機以時刻表＋S2STravelTime
  重算推估位置，transform＋1s linear transition，零新增 API 請求；
  標記上限 24、切頁/切路線清 timer、分頁隱藏暫停更新、
  prefers-reduced-motion 靜態定位。UI 明標依時刻表推估、不是即時 GPS。
- 車廂擁擠度 UI 元件 `renderCrowding(cars)` 預留（高運量 6 節/文湖線
  4 節、4 等級綠黃橘紅＋人形密度＋文字標籤）；無真實資料時不顯示，
  不假造；`?demo=1` 顯示示範資料並明標。真實擁擠度待臺北捷運公司
  API 會員申請核准後接入，申請文件草稿見 `docs/trtc-api-application/`。
