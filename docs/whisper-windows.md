# 本機 Whisper 語音辨識（Windows）

設定後，上課的錄音會由你自己電腦上的 [whisper.cpp](https://github.com/ggml-org/whisper.cpp) 辨識，不送到雲端，也不需要 API Key。沒有設定時，網站照舊使用瀏覽器內建的辨識。

> 這份步驟尚未在 Windows＋NVIDIA 顯卡上實測；程式是在 Linux、只用 CPU 的環境搭配 whisper.cpp 1.9.1 驗證的。

## 1. 看顯卡的顯存

在 PowerShell 執行：

```powershell
nvidia-smi --query-gpu=name,memory.total,memory.used --format=csv
```

## 2. 下載 whisper.cpp

到 [Releases](https://github.com/ggml-org/whisper.cpp/releases) 下載 Windows x64 的 zip。2026 年 12 月查看時，正式版（v1.9.x）只有原始碼，執行檔放在名稱像 `b5907` 的 nightly 版，展開 Assets 才看得到：

| 檔名 | 適用 |
| --- | --- |
| `whisper-bin-win-cuda-12.4.0-x64.zip` | NVIDIA 顯卡，先試這個 |
| `whisper-bin-win-cuda-11.8.0-x64.zip` | 12.4 版無法執行的較舊顯卡或驅動 |
| `whisper-bin-x64.zip` | 只用 CPU，會慢很多 |

解壓縮到例如 `C:\whisper`，確認裡面有 `whisper-server.exe`（可能在子資料夾）。

## 3. 下載模型

從 [Hugging Face](https://huggingface.co/ggerganov/whisper.cpp/tree/main) 下載一個，放進同一個資料夾：

| 顯存 | 模型 | 檔案大小 |
| --- | --- | --- |
| 6 GB 以上 | `ggml-large-v3.bin` | 3.1 GB |
| 約 2–4 GB | `ggml-large-v3-q5_0.bin`（建議先試） | 1.1 GB |
| 更少，或上面的太慢 | `ggml-small.bin` | 0.5 GB |

顯存對照是估計值，請以實測為準。不要選檔名有 `.en` 的模型，那種不能辨識中文。`small` 與 `large-v3-turbo` 測試時會把學生的文法錯誤「順手改對」（`forget bring` → `forget to bring`），老師就糾正不到，所以優先用 `large-v3`。

## 4. 啟動

在 `whisper-server.exe` 所在的資料夾開 PowerShell，保持視窗開著：

```powershell
.\whisper-server.exe -m .\ggml-large-v3-q5_0.bin --host 127.0.0.1 --port 8080
```

啟動訊息裡出現 `CUDA` 與你的顯卡名稱，才是真的用到顯卡。

## 5. 接上網站

在專案的 `.env` 加上這行，再重新啟動網站：

```
WHISPER_URL=http://127.0.0.1:8080
```

## 6. 用自己的聲音測試

打開「設定與裝置檢查」，確認顯示「使用本機 Whisper」，按「測試語音辨識」唸畫面上的句子。結果會列出文字和秒數。想比較模型時，在 PowerShell 按 Ctrl+C，換另一個模型重新啟動再測一次，頁面不要重新整理，前後結果就會列在一起。

第一次辨識可能比較慢，請以第二次之後為準。

## 常見狀況

- **顯示「沒有回應或還在載入模型」**：等模型載入完，再按「重新檢查」。
- **顯存不足或一啟動就關閉**：換小一點的模型，或先關掉其他吃顯卡的程式。
- **上課途中 Whisper 停掉**：網站會提示並改用瀏覽器辨識（聲音可能傳到瀏覽器廠商的雲端）；重新啟動 Whisper 後重新整理頁面即可換回。
