# 雅登髮型工作室 線上預約（Vercel 正式版）

客人開連結就能預約，你在手機「店家管理」即時看到預約。
一位設計師，週一至週六 10:00–20:00，週日公休，系統自動擋重疊時段。

需要兩個免費帳號：**Supabase**（存預約資料）＋ **Vercel**（放網頁）。
照下面順序做，大約 15 分鐘。

---

## 第一步：建立 Supabase 資料庫

1. 到 https://supabase.com 註冊 / 登入（可用 Google 帳號）。
2. 點 **New project**，名字填 `yadeng-booking`，密碼自己設一個並記下來，地區選 **Singapore** 或 **Tokyo**，按 **Create new project**，等它建好（約 1–2 分鐘）。
3. 左邊選單點 **SQL Editor** → **New query**。
4. 打開本專案的 `supabase-schema.sql`，**整份複製貼上**，按右下角 **Run**。
   看到 Success 就表示建表完成，預設服務（剪髮、洗髮、洗+剪、染頭髮、燙髮、護髮）也建好了。
5. 左邊選單點 **Settings**（齒輪）→ **API**，把這兩個值複製下來備用：
   - **Project URL**（長得像 `https://xxxx.supabase.co`）
   - **service_role** 金鑰（在 Project API keys 裡面，點眼睛圖示顯示）
   
   ⚠️ service_role 金鑰是最高權限，**不要貼給任何人、不要放進網頁程式裡**，只填在下一步 Vercel 的環境變數。

## 第二步：部署到 Vercel

1. 到 https://vercel.com 登入（你股票賬本用的帳號）。
2. 右上角 **Add New… → Project**。
3. 部署方式二選一：
   - **GitHub（建議，之後改版方便）**：先把這個資料夾上傳到 GitHub 建一個 repo，再在 Vercel 選 Import 這個 repo。
   - **直接上傳**：在電腦安裝 Vercel CLI 後，在專案資料夾執行 `vercel --prod`，照畫面選 Create new project。
4. Framework Preset 選 **Other**，其他不用改，按 **Deploy** 之前，先做第三步填環境變數（或部署後再填再 Redeploy）。

## 第三步：填環境變數（最重要）

在 Vercel 專案 → **Settings → Environment Variables**，逐一新增這四個：

| Name | Value |
|---|---|
| `SUPABASE_URL` | 第一步複製的 Project URL |
| `SUPABASE_SERVICE_KEY` | 第一步複製的 service_role 金鑰 |
| `ADMIN_PASSWORD` | 第一位管理員密碼（自己設） |
| `ADMIN_PASSWORD_2` | 第二位管理員密碼（自己設） |

填完按 **Save**，再到 **Deployments** 頁面，點最新一筆右邊的 **⋯ → Redeploy**，讓環境變數生效。

## 第四步：測試

1. 打開 Vercel 給你的網址（例如 `https://yadeng-booking.vercel.app`）。
2. 客人端：選服務 → 選日期時間 → 填姓名電話 → 確認預約，應該拿到 6 碼預約代碼。
3. 頁面最下面點 **店家管理** → 輸入管理員密碼登入，應該看到剛才那筆預約。
4. 到「服務項目管理」改時間、填價格（留空不顯示）、新增燙髮項目（例如溫塑燙）。

## 第五步：放到手機桌面（一格圖示）

1. 手機 Safari 打開預約網址。
2. 點下方 **分享** 按鈕 → **加入主畫面**。
3. 名稱會顯示「線上預約」，圖示是雅登髮型工作室那張圖，跟其他 App 一樣一格大小。
4. 客人也是同一個連結，可以印成 QR Code 放在店裡掃。

---

## 之後怎麼改版

- 改程式後重新部署即可，網址不變，預約資料存在 Supabase 不會消失。
- 用 GitHub 的話，推送上去 Vercel 會自動更新。
- 改服務、價格、店休不用改程式，直接在「店家管理」裡改。

## 注意事項

- 兩位管理員共用同一個店家管理，各用自己的密碼登入。
- 客人查詢/取消預約要用「電話 + 預約代碼」，看不到別人的預約。
- Supabase 免費版：專案若長時間完全沒人用可能會被暫停，到 Supabase 後台按一下 Restore 就好；正常營業使用不會有問題。
- 密碼忘了：到 Vercel 環境變數改 `ADMIN_PASSWORD`，再 Redeploy 一次。
