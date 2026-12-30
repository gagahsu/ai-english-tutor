# 交接檔（2026-12-30）

給接手的新對話：先讀本檔，再讀 `CLAUDE.md` 和 `docs/SRS.md`（v1.4）。

## 分支狀態

- `main` 已合併 PDF 課程（原 `claude/intelligent-lamport-row7gi`）。
- `feature/live-voice`：即時語音課，尚未合併。
- `claude/trusting-darwin-jpahdz`（Groq Whisper）：辨識程式已搬進本分支並改為自動判斷語言，原分支不需再合併。
- `claude/upbeat-thompson-4ys2ax`（本機 Whisper）：保留，未使用。

## 已完成

即時對話（Gemini Live）、備援語音（Groq）、逐句中英對照、片語卡、配對題、講義跟著題目翻頁、連線續接、課後刪除聽錯的修正。

已用假的 Gemini 伺服器在真瀏覽器跑過：連線、打字回答、糾正卡、換小節、配對、結束與摘要。

## 第一次真人上課的回饋（2026-12-30）

使用者反映：像失憶、跳轉怪、一次問兩題、角色扮演跳句、出現醫療警語。已改為整堂課單一連線、工具只在背景記錄、台詞編號、禁止免責聲明（原因見 `CLAUDE.md`）。**改版後還沒有真人上過課。**

## 尚未驗證（需要真的 key 和麥克風）

- AT-17 至 AT-24，特別是插話手感、回音、中英混講、上滿 30 分鐘。
- 若 Google 拒絕連線，先在 `.env` 設 `GEMINI_LIVE_API_VERSION=v1alpha`：官方文件寫 v1beta，SDK 卻警告只支援 v1alpha。
- 每分鐘 65K tokens 是否會在課程後半碰到。

## 注意事項

- 講義是私人資料，本 repo 是公開的：不要提交內容，測試只用虛構教材。
- 用繁體中文回覆；沒有明確要求就不要開 PR。
- 第一次啟動會自動升級資料庫，先備份 `data`。
