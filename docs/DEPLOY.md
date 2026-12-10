# 部署與開發環境設定

這份文件涵蓋三件事：**Google OAuth 用戶端設定**、**Apps Script 後端部署**、
**GitHub Pages 前端部署**。三個都設定完，Google 登入才會正常運作。

> LINE 催繳提醒（每週自動點名未提出的人）是獨立的選用功能，設定步驟另見
> [`LINE-REMINDER.md`](LINE-REMINDER.md)。

> 只想先看 UI、還不想設定這些？把 `frontend/js/config.js` 保持預設
> （`PASTE_...`）就會進入**示範模式**：跳過 Google 登入，用
> `demo-data.js` 的假資料模擬一位員工與一位管理員，流程完全相同。

---

## A. 建立 Google OAuth 用戶端 ID

1. 打開 [Google Cloud Console](https://console.cloud.google.com/)，
   建立（或選擇）一個專案。
2. 「API 和服務 > OAuth 同意畫面」先設定好（外部 / External，填入應用程式
   名稱與支援 Email 即可）。

   > **本店目前採「測試使用者」方式，發布狀態維持在「測試中 (Testing)」。**
   > 員工只有 11 位，測試使用者上限 100 人綽綽有餘，不用先處理發布流程。
   >
   > 做法：新 UI 在「Google Auth Platform > 對象 (Audience)」、舊 UI 在
   > 「OAuth 同意畫面」，找到「測試使用者」按 **Add users**，把 11 位員工的
   > Gmail 一次貼上去。**沒加進名單的帳號會看到「存取遭封鎖」**，而店主自己
   > 通常已經在名單內，所以只用自己的帳號測試不會發現這件事。
   >
   > 常聽到的「測試模式 7 天就失效」對這個 app 沒有影響 —— 那是 refresh
   > token 的限制，這個 app 只用 ID Token（1 小時效期），不碰 refresh token。
   >
   > 因為只用到 `email` / `profile` / `openid` 這些**非機密範圍**，
   > 員工登入時也**不會看到「Google 尚未驗證這個應用程式」的警告畫面**。
   >
   > **什麼時候該改成「正式版」？** 等到「每進一位新員工就要去加一次測試
   > 使用者」開始嫌麻煩的時候。切正式版一樣**不需要送 Google 審查**，
   > 但要先把「品牌 (Branding)」頁的必填欄位補完：應用程式名稱、
   > 使用者支援電子郵件、開發人員聯絡資訊。
   > ⚠ 「應用程式首頁 / 隱私權政策 / 服務條款」這三個網址欄請**全部留空**，
   > 一旦填了就會強制要求「授權網域」，而 `github.io` 屬於公開字尾清單、
   > 無法驗證擁有權，反而會卡住。
3. 「API 和服務 > 憑證 > 建立憑證 > OAuth 用戶端 ID」，類型選
   **網頁應用程式**。
4. **Authorized JavaScript origins（承認済みの JavaScript 生成元）**
   填入以下四個來源：

   ```
   https://bob3endeavor.github.io
   http://127.0.0.1:5500
   http://localhost:5500
   http://localhost:4173
   ```

   | 來源 | 用途 |
   | --- | --- |
   | `https://bob3endeavor.github.io` | 正式環境（GitHub Pages） |
   | `http://127.0.0.1:5500` | VS Code Live Server（預設就是這個位址） |
   | `http://localhost:5500` | 同上，但用 `localhost` 開啟時 |
   | `http://localhost:4173` | `npm run dev`（`npx serve`） |

   > **只填到網域為止，不要帶路徑。** 正式環境實際開啟的網址會是
   > `https://bob3endeavor.github.io/ramen-shift-app/frontend/index.html`，
   > 但 origin 不包含路徑，所以只填 `https://bob3endeavor.github.io`。
   > 多填了 `/ramen-shift-app/...` 會被判定為無效的來源。
   >
   > **`127.0.0.1` 和 `localhost` 對 Google 來說是不同的 origin**，
   > 兩個都要填才不會因為開啟方式不同而登入失敗。
   >
   > **`Authorized redirect URIs` 這一欄留空即可。** Google Identity
   > Services 的 One Tap / 按鈕流程不會用到轉址。

   生成元之後隨時可以再新增，修改後通常幾分鐘內生效（偶爾要等久一點）。

   > **先只填本機那幾個也沒問題**，等要上 GitHub Pages 時再回到
   > 「API 和服務 > 憑證」編輯同一組用戶端 ID、把正式環境的 origin 加上去，
   > **不需要另外建一組新的用戶端 ID**。
   >
   > 事實上正式與本機請務必共用同一組：後端是拿 ID Token 的 `aud` 去跟
   > Script Properties 裡**單一個** `GOOGLE_CLIENT_ID` 比對，分成兩組的話
   > 每次切換環境都得同時改 `config.js` 與 Script Properties，很容易
   > 變成 `token_audience_mismatch`。
5. 建立後複製 **用戶端 ID**（`xxxxx.apps.googleusercontent.com`），
   等一下前後端都要用到同一組。

---

## B. Apps Script 後端

### B-1. 第一次部署（在新的試算表上）

1. 用**店主的 Google 帳號**到 [sheets.new](https://sheets.new) 建立一份
   **新的空白試算表**，取個名字（例如「Ming Ramen Bar 員工排班表」）。
2. 「擴充功能 (Extensions) > Apps Script」，會開啟**綁定這份試算表**的專案。
3. 把 `apps-script/Code.gs` 的內容整份貼進去（取代預設的 `myFunction`），儲存。

   > `SPREADSHEET_ID` 保持留空即可 —— 留空代表「用綁定的這份試算表」。
   > 只有做成獨立 (standalone) 指令碼、要指定外部試算表時才需要填 ID。

4. **建立排班分頁**：函式下拉選單選 `setupNewSpreadsheet`，按執行 ▶
   （首次會要求授權，點「進階 > 前往...(不安全)」再允許）。

   會自動建立「本月」「下個月」兩個分頁，版面如下：

   |  | A | B | C | D | E | … |
   |---|---|---|---|---|---|---|
   | 1 | 職稱 | 姓名 | Email | 1 | 2 | … |
   | 2 | 2026 年 9 月 | | | 二 | 三 | … |
   | 3 | 經理 | 王小明 | | | | |
   | 4 | 內場組長 | 張小龍 | | | | |

   員工名單來自 `Code.gs` 最上面的 `SETUP_STAFF`。**跟實際名單不一樣的話，
   執行前先改 `SETUP_STAFF`**，或是執行後直接在試算表上編輯 A/B 欄
   （之後增減人員都是直接改試算表，不用再動程式碼）。

   C 欄 Email 留空即可，員工第一次 Google 登入綁定後會自動寫入；
   也可以先手動預填既有員工的 Email。

5. **讓之後的月份自動補上**：函式下拉選單選 `installMonthSheetTrigger`，
   按執行 ▶ 一次就好。

   這會建立一個「每週一 4 時台」的時間驅動觸發器，自動執行
   `ensureUpcomingMonthSheets()`（把「本月 + 下個月」補齊，名單與 C 欄
   Email 沿用最新的既有分頁）。已存在的分頁不會被覆蓋，所以空跑沒有副作用。

   同一支函式也會處理**跨月的那一週**：月底落在週中間時，當月分頁的最後
   面會補上下個月的欄位（到週日為止，例如 `10月` 後面多一欄 `11/1`）。
   那幾欄是下個月分頁的鏡像公式（文字是灰色 + 僅警告的保護），要改請到
   下個月的分頁改。標題（第 1〜2 列）跟本月的日期欄同一套配色（週末與
   國定假日紅底），資料列不上底色。
   12 月不補（跨年要的是另一份年度試算表）。

   > 標題兩列的**星期、週末・國定假日紅底**都是這支函式維護的
   > （星期也每次重寫：分頁名「12月排班班表」沒有年份，跨年沿用時
   > 只有顏色會按當年重算，星期會留在去年而對不上）。
   > 國定假日**不讀外部日曆**，用 `Code.gs` 裡的 `TW_HOLIDAYS_BY_YEAR`
   > （人事行政總處「政府行政機關辦公日曆表」抄進去的表，含補假）。
   > 所以不需要日曆授權，但**每年要補一年**—— 確認方式見下面的
   > B-3 第 4 步。

   **這一步漏掉的話，月底就會出現「下個月的分頁不存在，員工選不到跨月那
   幾天」**。確認方式是執行 `whichSpreadsheet()`，看「自動補分頁」那一行
   是不是「已設定（每週一）」。

   - 新分頁建立時會發一則 LINE 給店主（收件帳號＝管理頁「05 提交通知」
     連結的那個），訊息裡附上**直接開在新分頁的試算表連結**，點一下就能
     調整名單。沒連結的話就只留在執行紀錄，分頁照樣會建立。
   - 要單獨補一個月可以手動執行 `addNextMonthSheet()`；要停掉自動補分頁
     就執行 `removeMonthSheetTrigger()`。

6. 確認 `setupProperties()` 裡的四個值（`API_TOKEN` 與 `GOOGLE_CLIENT_ID`
   已經填好；`ADMIN_EMAILS` 和 `JOIN_CODE` 是預留值，要自己在
   「專案設定 > 指令碼屬性」填上 —— 這個 repo 是公開的，這兩個不寫進程式碼），
   然後在函式下拉選單選 `setupProperties`，按執行 ▶：

   | Script Property | 用途 |
   | --- | --- |
   | `API_TOKEN` | 簡易共享密鑰，擋掉隨機亂打的請求。前端 `config.js` 要填同一組 |
   | `GOOGLE_CLIENT_ID` | A 步驟拿到的 OAuth 用戶端 ID。後端用它檢查 ID Token 的 `aud` |
   | `ADMIN_EMAILS` | 管理員 Email，逗號分隔，例如 `owner@gmail.com,manager@gmail.com` |
   | `JOIN_CODE` | 綁定碼。員工第一次綁定姓名時要輸入，店長私下告訴新人。自己想一組英數字即可，**不要用文件或程式碼裡出現過的字串**（這個 repo 是公開的，範例字串會被第一個試） |
   | `DAILY_HOURS_API_KEY` |（選用）taipei-salesreport 的日報要拿「那一天的工時」時才需要。值跟對面同名的 Secret 一致，用**長的亂數**。沒設定的話 `action=getDailyHours` 一律被拒絕（其他功能不受影響） |

   設定完可在「專案設定 > 指令碼屬性 (Script Properties)」確認或修改，
   **改管理員名單與綁定碼都不需要重新部署程式碼**。

   > ⚠ `JOIN_CODE` 沒設定的話，**綁定一律被拒絕**（錯誤碼
   > `join_code_not_configured`）。這是刻意的：忘記設定時要卡住，
   > 而不是退回成「任何人都能認領別人的姓名」。

   > ⚠ **對照表的分頁會自動改名**：舊版叫「LINE連携」（日文），2026-10-18
   > 之後的版本叫「LINE綁定」。第一次有人用到對照表時，程式會把舊分頁改名接手，
   > **資料不會動，員工也不用重新綁定**。
   >
   > 要把程式退回改名前的舊版時，**順序很重要**：
   > 1. 先在試算表把分頁名稱手動改回 `LINE連携`
   > 2. 再貼回舊版的 Code.gs
   >
   > 只退程式的話，舊版找不到分頁，會另外開一個空的，看起來就像所有綁定都消失了。

   > 要用 LINE 催繳提醒的話，這裡再多執行一次 `setupLineReminder()`
   > （會多要一個「建立觸發器」的授權）。細節見
   > [`LINE-REMINDER.md`](LINE-REMINDER.md)。

7. 右上角「部署 (Deploy) > 新增部署作業」，類型選「網頁應用程式」：
   - 執行身分：**我**（指令碼要用你的權限寫試算表）
   - 誰可以存取：**任何人 (Anyone)**

   > 這裡選「任何人」是刻意的：真正的身分驗證由 Google ID Token 負責
   > （後端每次都會驗簽章、有效期與 `aud`），Web App 本身的存取權限
   > 若收成「僅限本網域」，反而會讓外部 Gmail 帳號的員工連不上。

8. 部署完成會拿到一個 Web App 網址，複製起來。

   > 做到這裡，排班、LINE 催繳提醒等既有功能都可以動。想用「AI 自動排班」
   > 的話，`Code.gs` 旁邊還要貼一份 `apps-script/AutoShift.gs`——詳見下面
   > 的 B-3（AutoShift.gs 的 4 個設定分頁會在第一次打開管理頁的「03 AI
   > 自動排班」時自己建立，不需要另外執行建置函式）。

### B-2. 填入前端設定

把 A、B 拿到的三個值填進 `frontend/js/config.js`：

```js
const CONFIG = {
  API_URL: 'https://script.google.com/macros/s/AKfy.../exec',
  API_TOKEN: '跟 Script Properties 的 API_TOKEN 一模一樣',
  GOOGLE_CLIENT_ID: 'xxxxx.apps.googleusercontent.com',
};
```

### B-3. 改完 Code.gs / AutoShift.gs 之後：手動貼回 Apps Script

**本專案不使用 clasp**，`apps-script/Code.gs` 跟 `apps-script/AutoShift.gs`
改完之後要自己貼回去。後端現在是**兩個檔案**（`Code.gs` 負責路由與大部分
功能，`AutoShift.gs` 是 AI 自動排班用的新檔案），貼的步驟也變成兩份：

**只有第一次**（Apps Script 編輯器裡原本沒有 `AutoShift` 這個檔案時）要先
建立檔案：

0. Apps Script 編輯器左側「檔案」旁邊的 **＋ > 指令碼**，取名 `AutoShift`
   （`.gs` 副檔名是自動加的，不用自己打）。

之後每次改 `Code.gs` 或 `AutoShift.gs`（**哪一個改了都一樣**）：

1. 在 VS Code 打開 `apps-script/Code.gs`，`Ctrl+A` → `Ctrl+C`，貼到 Apps
   Script 編輯器的 `Code` 檔案，`Ctrl+A` → `Ctrl+V` → `Ctrl+S`
2. 同樣把 `apps-script/AutoShift.gs` 整份貼到 `AutoShift` 檔案
   （即使這次只改了其中一個檔案，**兩個都貼一次**比較安全——兩個檔案互相
   呼叫對方的函式，只貼一半、另一半是舊版的話，會在執行到新函式名稱時
   找不到函式而整支壞掉）
3. **「部署 > 管理部署作業」→ 既有部署的鉛筆（編輯）→ 版本選「新版本」→ 部署**

   ⚠ **只按 `Ctrl+S` 是不夠的。** Web App 的 `/exec` 網址是綁在
   **特定版本**上的，程式碼存檔並不會改變 `/exec` 實際執行的內容。
   一定要走上面第 3 步發一個新版本，`/exec` 才會跑到新的程式碼。

   > 用「管理部署作業 > 編輯」而不是「新增部署作業」。
   > 前者網址不變，後者會發一組新網址，還得回頭改 `config.js`。

4. **執行一次 `whichSpreadsheet()`，看最後的檢查行。**
   不用執行別的函式：`setupProperties()` / `setupNewSpreadsheet()`
   只在第一次建置時跑，之後改程式碼都不用再跑。

   為什麼還要跑這一支：`appsscript.json` **沒有寫死 `oauthScopes`**，
   權限是 Google 從程式碼推斷的，所以貼進來的程式碼用到**新的服務**時，
   店主要再同意一次授權。**沒有再同意的話，那個服務的呼叫會丟例外**，
   而程式為了不整支壞掉會接住它 —— 於是「功能默默不動」看起來像成功。
   從編輯器執行任何函式都會跳出授權畫面，`whichSpreadsheet()` 是其中
   最安全的一支（只讀，不改試算表），而且它會把結果印出來：

   | `whichSpreadsheet()` 的那一行 | 要是這樣 |
   | --- | --- |
   | `自動補分頁` | `已設定（每週一）`。否則補跑 `installMonthSheetTrigger()` |
   | `國定假日` | `表內有今年與明年（本月 N 天）`。`（表裡缺年份！…）` 的話標題只會把週末塗紅，國定假日不會紅 → 去 `Code.gs` 的 `TW_HOLIDAYS_BY_YEAR` 補那一年 |
   | `API_TOKEN` / `GOOGLE_CLIENT_ID` / `ADMIN_EMAILS` / `JOIN_CODE` | 都是「已設定」 |

   > 觸發器也要留意：`installMonthSheetTrigger()` 這種「建立觸發器」的
   > 函式，在那個環境**還沒跑過一次**的話要補跑（觸發器是存在專案裡的
   > 設定，不會跟著貼上的程式碼一起來）。跑過一次之後就不用再管。
   >
   > ⚠ **缺年份會先咬到觸發器。** 每週一的
   > `ensureUpcomingMonthSheets()` 是背景執行，沒人看畫面，
   > 所以「祝日表缺那一年」只會留在執行紀錄裡
   > （`祝日表が足りない…`），班表看起來只是「國定假日沒紅」。
   > 貼回之後跑一次 `whichSpreadsheet()` 就是在替它確認。
   > 明年的辦公日曆表大約每年 6〜7 月公告，出了就補進表裡。

> ⚠ **前端與後端會不同步。** 前端 push 到 GitHub 就自動上線，但後端要手動
> 貼上＋發版本。只更新其中一邊的話，新加的欄位對不上，可能出現
> 「管理員變成沒有權限」這類症狀。**動到 `Code.gs` 或 `AutoShift.gs`
> 就一定要做完上面 1、2（兩個檔案都貼）跟 3（發新版本）。**
>
> 怎麼確認後端真的更新了？開 `{API_URL}?action=ping`，看回傳的
> `version` 是不是 `Code.gs` 裡的 `CODE_VERSION`（改 `Code.gs` 的時候
> 要一起把這個常數往上帶）。沒有換成新值就是**新版本沒有發出去**。
> 要看得見的證據的話，挑一個「新版才有」的變化，例如管理頁全員班表底下
> 的「在 Google 試算表開啟」綠色按鈕 —— 那個連結是後端回傳 `sheetUrl`
> 才會出現的。

需要下面這些情況才要改 Apps Script：

| 改了什麼 | 要貼回 Apps Script？ |
| --- | --- |
| `frontend/` 底下任何檔案 | 不用（push 就上線） |
| `apps-script/Code.gs` | **要** |
| `apps-script/AutoShift.gs` | **要**（記得 `Code.gs` 也一起貼，見上面的說明） |
| 管理員名單、API_TOKEN 等設定值 | 不用（改「指令碼屬性」即可） |
| 員工名單（增減人員） | 不用（直接改試算表） |
| LINE 提醒的星期／時段／開關 | 不用（在管理頁的「04 LINE 催繳提醒」改） |

> ⚠ **改了 `css/` 或 `js/` 底下的檔案，記得一起換版本號。**
> HTML 裡引用它們的地方都帶著 `?v=20260925` 這種日期版本號：
>
> ```html
> <link rel="stylesheet" href="css/style.css?v=20260925">
> <script src="js/app.js?v=20260925"></script>
> ```
>
> 檔名沒變的話，瀏覽器（尤其是 LINE 內建的瀏覽器）會繼續用舊的快取，
> 員工可能看到舊版面配上新 HTML 的怪畫面。把日期換成當天的，
> 網址就變成另一個，一定會重新抓。
>
> 四個 HTML 都要換（`frontend/` 三個 ＋ `docs/richmenu.html`），
> 用編輯器整份取代舊日期最快。只改 HTML、沒動 css/js 的話不用換。
>
> **同一天內改第二次**，日期會跟上一版一樣、等於沒換，所以後面加一個
> 字母：`?v=20260925` → `?v=20260925b` → `?v=20260925c`。

### B-4. （選用）用 clasp 自動同步

```bash
npm install -g @google/clasp
clasp login          # 用你的 Google 帳號登入（會開瀏覽器授權）
```

在 Apps Script 編輯器網址列可以看到 script ID：
`https://script.google.com/.../projects/<SCRIPT_ID>/edit`

```bash
cd apps-script
clasp clone <SCRIPT_ID> --rootDir .
```

`clasp clone` 會把雲端上的專案（含 `appsscript.json`）抓下來，可能會
覆蓋掉這個資料夾裡的版本，請自行 diff 一下再決定保留哪份。之後的開發
流程：

```bash
# 改完 Code.gs 之後同步到雲端
clasp push

# 需要重新部署（更新既有 Web App 網址內容）時
clasp deployments        # 查看現有部署，取得 deploymentId
clasp deploy -i <deploymentId> -d "說明文字"

# 或建立全新的部署（會得到新網址，記得更新 config.js）
clasp deploy -d "說明文字"
```

> `.clasp.json` 內含你的 `scriptId`，屬於個人專案識別資訊，已加進
> `.gitignore`，不會被提交。專案裡的 `.clasp.json.example` 只是範本。

---

## C. 前端部署到 GitHub Pages

1. 把這個 repo 推上 GitHub。
2. repo 的「Settings > Pages」：
   - Source 選 **Deploy from a branch**
   - Branch 選 `main`，資料夾選 **`/ (root)`**
3. 因為前端在 `frontend/` 子目錄，網址會是：

   ```
   https://bob3endeavor.github.io/ramen-shift-app/frontend/index.html   員工頁
   https://bob3endeavor.github.io/ramen-shift-app/frontend/admin.html   管理員頁
   ```

   想要短一點的話有兩個做法：
   - 把 Pages 的資料夾設定改成 `/docs`，並把 `frontend/` 改名成 `docs/`；或
   - 在 repo 根目錄放一個 `index.html` 轉址到 `frontend/index.html`。
4. 不論路徑怎麼改，**origin 都是 `https://bob3endeavor.github.io`**，
   A-4 已經填過就不用再改。只有在改用自訂網域時才需要新增 origin。

> `config.js` 會被推上公開 repo，裡面的 `API_TOKEN` 等於是公開的。
> 這是刻意的取捨：它只是防亂打的門檻，真正決定「你是誰、能改誰的班表」
> 的是 Google／LINE 的 ID Token。不要把任何真正的機密放進 `config.js`。
>
> 同樣的理由，**綁定碼 (`JOIN_CODE`) 絕對不要寫進 `config.js` 或程式碼**。
> 它是由員工自己輸入的，所以只放在 Script Properties 才有意義。

### C-1. 根目錄的 `.nojekyll`（不要刪）

repo 根目錄有一個空檔案 `.nojekyll`。有它，GitHub Pages 就**不經過 Jekyll**、
直接把檔案原樣發佈。

刪掉它會怎樣：Jekyll 會把**沒有 front matter 的 `.md` 也當成頁面處理**，
於是 `docs/` 裡面只要出現連續兩個左大括號（例如說明 `textV2` 的轉義規則時），
Liquid 就會把它當成變數的開頭而**整站建置失敗**。

失敗的代價不只是那一個 docs 檔：

- **整個網站都不會更新**，Pages 繼續發舊版（前端的修正也到不了員工手上）
- `git push` 本身是成功的，所以**本機完全看不出問題**，要去 GitHub 的
  Actions 頁才知道

2026-11-05 就是這樣白跑了兩個禮拜的更新。真的需要讓 Jekyll 處理的話，
先把那些地方用 Liquid 的 **raw 標籤**（`raw` / `endraw`）包起來再刪。

> 這份文件裡故意**不寫出** raw 標籤的完整寫法 —— 寫出來的話，這個檔案
> 自己就成了下一顆地雷（而且 `npm run check` 會一直亮警告）。
> 實際的寫法看 `docs/LINE-REMINDER.md` 裡 `textV2` 那一段。

### C-2. push 之前：`npm run check`

```bash
npm run check
```

檢查兩件事：`.nojekyll` 還在，以及 `.md` / `.html` 裡沒有沒被 raw 標籤
包起來的 Liquid 記號。有 `.nojekyll` 的時候第二項只會警告（因為實際上無害）；
`.nojekyll` 不見了就會直接失敗。

> **push 之後畫面沒變的話**，先確認 Pages 到底有沒有重新建置：
> repo 的 Actions 分頁找「pages build and deployment」，或是直接看
> 發佈出去的檔案的 `Last-Modified`：
>
> ```bash
> curl -sI https://bob3endeavor.github.io/ramen-shift-app/frontend/liff-shift.html | grep -i last-modified
> ```
>
> 日期還是舊的就表示建置失敗或還沒跑，**不是瀏覽器快取的問題**。

---

## D. 本機開發

兩種方式都可以，對應的 origin 在 A-4 都已經註冊過了。

**方式一：VS Code Live Server**

專案的 `.vscode/settings.json` 已經把 host / port / root 固定好
（`127.0.0.1:5500`，根目錄指到 `frontend/`），直接在 `frontend/index.html`
按右鍵 > Open with Live Server 即可：

```
http://127.0.0.1:5500/index.html   員工頁
http://127.0.0.1:5500/admin.html   管理員頁
```

> 沒有固定 port 的話，5500 被佔用時 Live Server 會自動改用 5501、5502…，
> 那樣 origin 就跟註冊的對不上，會出現「登入按鈕有出現但按了沒反應」。

**方式二：npx serve**

```bash
npm run dev        # = npx serve frontend -l 4173
```

然後開啟 http://localhost:4173/index.html 或
http://localhost:4173/admin.html。

> ⚠ **不要在 VS Code 的預覽視窗（iframe）裡測試登入流程。**
> Google Identity Services 在 iframe 內通常無法正常運作，請直接用
> 瀏覽器開啟本機網址或部署後的網址測試。

---

## E. 測試檢查清單

1. `{API_URL}?action=ping` 回應
   `{"ok":true,"message":"Ming Ramen Bar Shift API is running"}`
   → Web App 部署正常。
2. 開啟 `index.html`，沒有出現「示範模式」黃色橫幅 → `config.js` 已填好。
3. 用**還沒綁定過的 LINE 帳號**從官方帳號的選單打開班表 → 應該進入
   「第一次使用，請先綁定」畫面。姓名的下拉選單已經不存在（不把名單送到
   前端），要自己輸入班表上的姓名＋綁定碼。
   - 綁定碼留空 → 送出鈕按不下去。打錯 → 「綁定碼不對（還可以試 N 次）」，
     連錯 5 次會被擋 15 分鐘。
   - 輸入正確 → 「LINE綁定」分頁會出現 `(姓名, userId)` 這一列。
   - 用 Google 帳號打 `linkAccount` → 一律回 `bind_via_line_only`（已廢止的路徑）。
4. 同一個帳號重新整理 → 應該直接進入主畫面，姓名不可更改。
5. 選一天送出班別 → 試算表對應儲存格寫入 `10:30\n15:30`；
   「工時試算」的「下週希望排班」跟著變動。
6. 用 `ADMIN_EMAILS` 裡的帳號登入 `index.html` → 應該看到「你是管理員，
   請前往管理頁」的提示，而不是被當成一般員工。
7. 同一個管理員帳號開 `admin.html` → 看得到全員班表。
   用員工帳號開 `admin.html` → 應該被擋下來。
8. 在 Apps Script 編輯器執行 `whichSpreadsheet()` → `自動補分頁` 是
   「已設定（每週一）」、`國定假日` 是「表內有今年與明年（本月 N 天）」、
   四個 Script Properties 都是「已設定」。
9. 打開當月的分頁 → **標題兩列**的週六、週日與國定假日是紅底，
   第 2 列的星期跟第 1 列的日期對得上，
   **資料列（第 3 列以下）沒有被塗任何底色**。
   （紅的只有週末 = 祝日表缺那一年，回到第 8 點看那一行。）

---

## F. 常見錯誤

| 錯誤訊息 / 現象 | 可能原因 |
| --- | --- |
| 畫面一直顯示示範模式 | `config.js` 的 `API_URL` 或 `GOOGLE_CLIENT_ID` 還是預設的 `PASTE_...` |
| 登入按鈕沒出現 / 按了沒反應 | 目前網址的 origin 沒有加進 OAuth 用戶端的 Authorized JavaScript origins；或正在 iframe/預覽視窗裡測試 |
| 店員看到「存取遭封鎖」，只有自己登得進去 | 該店員的 Gmail 還沒加進「測試使用者」名單 → 到「對象 (Audience) > 測試使用者 > Add users」補上（見 A-2） |
| 測試使用者加了還是被拒 | 店員實際登入的 Google 帳號跟登記的那個不一樣（工作用 / 私人用混淆），請他確認手機上登入的是哪一個 |
| 上線後突然全部登不進去 | GitHub Pages 的 origin (`https://bob3endeavor.github.io`) 忘了加進生成元 |
| `token_audience_mismatch` | `config.js` 的 `GOOGLE_CLIENT_ID` 跟 Script Properties 的 `GOOGLE_CLIENT_ID` 不是同一組 |
| `server_missing_client_id` | Apps Script 的 Script Properties 還沒設定 `GOOGLE_CLIENT_ID` |
| `token_expired` | ID Token 約 1 小時過期，頁面會自動退回登入畫面，重新登入即可 |
| `unauthorized` | `config.js` 的 `API_TOKEN` 跟 Script Properties 的 `API_TOKEN` 不一致 |
| `verify_throttled` | 後端暫時停止向外驗證 id_token（10 分鐘內失敗 20 次就會跳閘，保護 UrlFetch 的每日額度）。等幾分鐘就會自己恢復；一直出現的話去「執行數」看 `id_token の外部検証が…` 那筆 `console.error`，確認是不是有人在外面亂打 |
| `not_registered` | 這個 Email 還沒綁定員工姓名（正常情況會自動導向首次登入畫面） |
| `name_already_linked` | 這個姓名已經被別的帳號綁定（C 欄的 Email 或「LINE綁定」分頁的那一列），需要店長手動清掉才能重新綁定 |
| `invalid_join_code` | 綁定碼打錯了。空白與大小寫不影響，請確認是不是舊的那一組 |
| `too_many_attempts` | 綁定碼連錯 5 次，同一個帳號被擋 15 分鐘（等時間過或換個帳號） |
| `join_code_not_configured` | Script Properties 還沒設定 `JOIN_CODE`。設定前綁定一律被拒絕 |
| `bind_via_line_only` | 用 Google 帳號呼叫了綁定。綁定只走 LINE（LIFF）；Google 要對應員工時由店長把 Email 填進 C 欄 |
| `sheet_or_date_not_found` | 目標日期所在月份的分頁（例如「9月排班班表」）還沒建立，或分頁命名不符規則 |
| `staff_not_found` | 試算表 B 欄的姓名前後有多餘空格，或該月分頁少了這個人 |
| 本月累計時數是 0 | 本月分頁還沒建立，或該分頁裡沒有你的姓名（畫面會標示原因） |
| 管理頁的「04 LINE 催繳提醒」說後端沒這個功能 | `Code.gs` 貼回去之後忘了建立新版本的部署（B-3） |
| 標題只有週末變紅，**國定假日沒變紅** | `Code.gs` 的 `TW_HOLIDAYS_BY_YEAR` 裡沒有那一年（跨年最常見）。執行 `whichSpreadsheet()` 看 `國定假日` 那一行，照人事行政總處的辦公日曆表補一年（含補假），再跑 `ensureUpcomingMonthSheets()` |
| 第 2 列的星期跟第 1 列的日期對不上（例如週五是紅的） | 有兩種原因，先跑 `whichSpreadsheet()` 看「標題列」那一行分辨：①**日期欄被整批移動**（有人在中間插了一欄），那一行會說缺哪個日期或哪個重複 → 照原本的欄把標題擺回去，**不要重編號**；②單純是跨年沿用分頁、星期留在去年 → 貼上新版後跑一次 `ensureUpcomingMonthSheets()` |
| `whichSpreadsheet()` 的「標題列」說有問題 | 某個分頁第 1 列的日期有缺或有重複。**讀寫會找不到欄位，或寫到別的一天**，請把缺的標題補回原本的欄、清掉多出來的那個（例如 2026-12 事故後殘留的第二個 `31`）。程式刻意不自己修——自己修會讓標題跟資料差一欄 |
| 補上班的星期六（補班日）也是紅底 | 把那天加進 `Code.gs` 的 `TW_MAKEUP_WORKDAYS_BY_YEAR`，該日即使是週六也不會紅（2026・2027 已取消補班，所以兩年都是空的） |
| 標題的顏色一直沒更新 | 標題只在「新分頁建立」「每週一的觸發器」「跨月欄位整理」時重塗。想立刻看結果就手動執行 `ensureUpcomingMonthSheets()` |
| 資料列還留著舊版的粉紅／淺藍 | 執行一次 `manualClearOldWeekendBg()`（只清 `#fdeaea`／`#eaf1fb`，手塗的黃綠不動；11月分頁跳過） |
| LINE 提醒相關的錯誤（`line_*`） | 見 [`LINE-REMINDER.md`](LINE-REMINDER.md) 最後的對照表 |
