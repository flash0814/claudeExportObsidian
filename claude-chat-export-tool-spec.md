# Claude Chat Export Tool — Chrome Extension Spec

## 核心原則

- **資料來源**：攔截 claude.ai API response，取得 100% 原始 markdown。不讀 DOM、不做 HTML→markdown 逆向轉換。
- **Extension 本身 stateless**：所有狀態存在 Obsidian Vault 內，透過 Local REST API 讀寫。Extension 重裝、換電腦不影響狀態。
- **最小 export 單位**：Anchor（單一 user 或 assistant 訊息）。
- **支援 Anchor 內部分段落 export**：以字元範圍追蹤已輸出的部分。
- **Chat 內容不變性**：已發送的訊息原則上不會被修改，只會新增。利用此特性做 incremental sync。唯一例外是 Regenerate，透過 content hash 偵測並標記為 `stale`。
- **不干擾原生操作**：不覆蓋瀏覽器預設的 Ctrl+C 行為，使用獨立快捷鍵 Ctrl+Shift+C。

---

## 1. 名詞定義

| 名詞 | 定義 |
|---|---|
| Anchor | 一則獨立訊息（user 發話或 assistant 回覆），為最小管理單位 |
| Chat | claude.ai 上的一個 conversation，包含多個 Anchors，由 chat_id 識別 |
| 描述檔 | 存在 Vault 中的 JSON 檔案，記錄所有 chat 的 Anchor export 狀態 |
| Vault | Obsidian 的筆記資料夾，透過 Local REST API 可供 Extension 讀寫 |

---

## 2. Anchor 定義與過濾規則

### 納入 Anchor 的內容

- **User 訊息**：使用者發送的文字
- **Assistant 回覆**：Claude 的回覆，原始 markdown
- **Artifact**：Claude 產出的獨立內容（code、HTML、React 等），export 時包成 code block

### 排除的內容

- **Extended thinking / 思考流程**：推理過程，不納入 Anchor
- **Tool use / Tool result**：web search、code execution 等工具呼叫過程及結果
- **User 上傳的圖片**：僅輸出佔位符 `[圖片: filename]`
- **System message**：使用者不可見，排除

### 未來擴展

排除項目可透過 Extension 設定頁開關啟用，但 v1 先不實作。

---

## 3. 資料來源與攔截機制

### 攔截方式

Extension 透過 content script 注入，monkey-patch 瀏覽器原生的 `fetch` 與 `EventSource`，攔截 claude.ai 與後端的通訊。**不使用** `chrome.webRequest`（無法讀取 response body）或 `chrome.debugger`（會顯示侵入性警告條）。

需要攔截的兩種 API：

| API | 用途 | 格式 |
|---|---|---|
| `GET /api/organizations/.../chat_conversations/{id}` | 開啟既有 chat 時載入完整歷史訊息 | JSON |
| `POST /api/.../completion` | 新產生的 assistant 回覆 | SSE stream |

**SSE 回覆的 Anchor 建立時機**：等待整個 SSE stream 結束後，才將該 assistant message 加入 messages array 並建立 Anchor。串流中不建立 Anchor。

### 攔截後的資料結構

Extension 內部維護一個 messages array，與畫面上的 DOM 節點一一對應：

```
messages[0] ↔ DOM 第 1 則（user, 原始文字）
messages[1] ↔ DOM 第 2 則（assistant, 原始 markdown）
messages[2] ↔ DOM 第 3 則（user, 原始文字）
...
```

每個 message 物件至少包含：

```json
{
  "index": 0,
  "role": "user | assistant",
  "content": "原始 markdown 字串",
  "timestamp": "ISO 8601",
  "has_artifact": false
}
```

如果該 Anchor 包含 artifact，artifact 內容以 code block 形式附加在 content 之後。

---

## 4. 描述檔規格

### 儲存位置

`Vault/.claude-sync/export-status.json`

透過 Obsidian Local REST API 讀寫。此檔案會隨 Vault 被 Git 同步至其他電腦。

### 資料結構

```json
{
  "chat_abc123": {
    "title": "碰撞系統討論",
    "url": "https://claude.ai/chat/abc123",
    "total_anchors": 6,
    "last_sync": "2026-02-22T14:30:00Z",
    "anchors": {
      "0": {
        "role": "user",
        "total_chars": 256,
        "content_hash": "a1b2c3d4",
        "exported_ranges": [],
        "status": "none"
      },
      "1": {
        "role": "assistant",
        "total_chars": 2048,
        "content_hash": "e5f6g7h8",
        "exported_ranges": [[0, 2048]],
        "status": "full"
      },
      "2": {
        "role": "user",
        "total_chars": 128,
        "content_hash": "i9j0k1l2",
        "exported_ranges": [[30, 95]],
        "status": "partial"
      }
    }
  }
}
```

### 欄位說明

| 欄位 | 說明 |
|---|---|
| `chat_id` | 從 claude.ai URL 取得，作為 JSON key |
| `title` | Chat 標題，供辨識用 |
| `url` | Chat 的完整 URL |
| `total_anchors` | 當前 chat 的 Anchor 總數 |
| `last_sync` | 上次 Extension 與描述檔同步的時間 |
| `anchors[N].role` | user 或 assistant |
| `anchors[N].total_chars` | 該 Anchor 原始 markdown 的總字元數 |
| `anchors[N].content_hash` | 該 Anchor 原始內容的 hash，用於偵測 Regenerate 導致的內容變更 |
| `anchors[N].exported_ranges` | 已輸出的字元範圍陣列，例如 `[[0, 156], [300, 520]]` |
| `anchors[N].status` | 四狀態：`none`、`partial`、`full`、`stale`（見下方說明）|

### Status 計算規則

- `none`：`exported_ranges` 為空
- `full`：`exported_ranges` 覆蓋 `[0, total_chars]`（整個 Anchor 的字元全被輸出）
- `partial`：介於兩者之間
- `stale`：同步時發現 `content_hash` 與當前內容不符（通常因 Regenerate 導致）。表示先前的 export 可能已過期。`exported_ranges` 保留但不再具參考價值，使用者需手動 Erase 後重新 export

---

## 5. Export 操作

### 5.1 觸發方式

Export 操作有兩種觸發方式：

| 操作 | 效果 |
|---|---|
| 滑鼠 drag 選取一段文字 → Ctrl+Shift+C | Export 該段對應的原始 markdown（部分 export） |
| 點擊 Anchor 旁的狀態 Tag | Export 整個 Anchor 的原始 markdown（整筆 export） |

**狀態 Tag 的點擊行為**（與 Section 6.1 整合）：

| 當前 Status | 點擊效果 |
|---|---|
| `none` | Export 整個 Anchor，status → `full`，更新描述檔 |
| `partial` | Export 整個 Anchor，status → `full`，更新描述檔 |
| `full` | Erase 整個 Anchor，清除 `exported_ranges`，status → `none`，更新描述檔 |
| `stale` | Erase 整個 Anchor（清除過期狀態），status → `none`，更新描述檔 |

**跨 Anchor 選取限制**：UI 層對 drag 選取做 clamp，選取範圍自動限制在單一 Anchor 內，不允許跨 Anchor。資料層不額外驗證。

### 5.2 Ctrl+Shift+C 執行流程

```
1. 使用者在 claude.ai chat 頁面上選取一段文字
2. 按下 Ctrl+Shift+C
3. Extension 取得 DOM selection 的純文字內容
4. 在對應 Anchor 的原始 markdown 中搜尋比對該文字
5. 定位出字元起始與結束位置
6. 擴展至完整的 markdown 語法邊界（例如 **...** 、```...```）
7. 將該範圍的原始 markdown 放入剪貼簿
8. 透過 Local REST API 更新描述檔：
   - 新增 exported_range
   - 重新計算 status
9. 更新前景 UI 的高亮顯示和狀態 tag
```

### 5.3 重複輸出

同一段文字可重複 export。`exported_ranges` 中已存在的範圍不會重複記錄；重疊範圍會被合併。例如：

```
現有: [[0, 100], [200, 300]]
新增: [[80, 250]]
合併後: [[0, 300]]
```

### 5.4 Erase（回復未輸出狀態）

支援清除已輸出狀態：

| 操作 | 效果 |
|---|---|
| Erase 單一 Anchor | 清除該 Anchor 的 `exported_ranges`，status 回到 `none` |
| Erase drag 範圍 | 從 `exported_ranges` 中移除對應的字元範圍 |
| Erase 整個 Chat | 清除描述檔中該 chat 的所有 Anchor 狀態 |

Erase 的觸發方式由 UI 提供（例如右鍵選單或 Anchor 旁的按鈕），spec 不限定具體 UI 實作。

---

## 6. 前景 UI

### 6.1 Anchor 狀態 Tag

在每個 Anchor（每則訊息）旁顯示一個小 tag，標示 export 狀態：

| Status | Tag 顯示 | 視覺風格 | 點擊行為 |
|---|---|---|---|
| `none` | 淡色空心 tag | 不干擾閱讀 | Export 整個 Anchor |
| `partial` | 標示「部分輸出」 | 中間色調 | Export 整個 Anchor（補齊） |
| `full` | 標示「已輸出」| 明確的已完成色調 | Erase 整個 Anchor |
| `stale` | 標示「已變更」| 警告色調 | Erase 整個 Anchor（清除過期狀態） |

Tag 同時作為狀態顯示與操作按鈕，點擊行為詳見 Section 5.1。具體顏色和樣式由實作決定，原則是不干擾 claude.ai 的原有閱讀體驗。

### 6.2 段落高亮

在 Anchor 內部，已 export 過的文字段落以背景高亮標示（類似 GitHub diff 的淺色背景）。高亮以字元為單位，根據描述檔的 `exported_ranges` 渲染。

### 6.3 Erase 操作入口

在 Anchor 旁或右鍵選單中提供 Erase 操作，清除該 Anchor 或選取範圍的已輸出狀態。

---

## 7. 狀態同步機制

### 觸發時機

每次使用者點進（開啟）某個 claude.ai chat 頁面時觸發一次同步。

### 同步流程

```
1. Extension 攔截 API response（GET 歷史載入 或 SSE 新回覆），取得該 chat 的所有 messages
2. 從 URL 取得 chat_id
3. 透過 Local REST API 讀取 Vault/.claude-sync/export-status.json
4. 比對：
   a. 描述檔中無此 chat_id → 建立新條目，所有 Anchor 標記為 none
   b. 描述檔中有此 chat_id → 比對 Anchor 數量與內容
      - messages 數量 > 描述檔記錄 → 新增的 Anchor 補入描述檔，標記為 none
      - 數量一致 → 逐一比對 content_hash
        - hash 一致 → 不需更新
        - hash 不符 → 該 Anchor status 設為 stale（保留 exported_ranges 但標記過期）
5. 更新 last_sync 時間
6. 根據描述檔狀態渲染前景 UI
```

### 不做背景輪詢

同步只在「開啟 chat 頁面」時觸發，不做定時輪詢、不監聽 WebSocket。

---

## 8. Obsidian 連線與 Fallback

### 正常狀態

Obsidian 開啟且 Local REST API plugin 啟用中，Extension 可正常讀寫描述檔和 Vault 檔案。

### Obsidian 未連線時的 Fallback

| 功能 | 行為 |
|---|---|
| Ctrl+Shift+C 複製 | 正常可用，原始 markdown 放入剪貼簿（不依賴 Vault） |
| 狀態追蹤 | 暫時失效，不更新描述檔 |
| 前景 UI | 顯示提示「Obsidian 未連線，狀態未同步」 |
| Anchor 狀態 tag | 不顯示或顯示為未知狀態 |

當 Obsidian 重新連線後，下次開啟 chat 頁面時自動觸發同步，恢復正常。

---

## 9. Extension 設定項

| 設定 | 說明 | 預設值 |
|---|---|---|
| Vault REST API URL | Local REST API 的位址 | `https://127.0.0.1:27124` |
| API Key | Local REST API 的認證金鑰 | （使用者自行填入） |
| 描述檔路徑 | export-status.json 在 Vault 中的位置 | `.claude-sync/export-status.json` |
| Export 快捷鍵 | 觸發 export 的快捷鍵 | `Ctrl+Shift+C` |

---

## 10. Known Limitations

以下為 v1 已知的限制，不影響核心流程，未來視需求處理。

### 10.1 DOM→Markdown 比對的 Edge Cases

DOM 選取的純文字在大多數 markdown 語法下可直接對應回原始 markdown（粗體、連結、code 等內部文字不變）。但以下情境比對可能失敗：

- **數學公式**：`$E = mc^2$` 渲染後 DOM 顯示「E = mc²」，與原始 markdown 文字不同，無法直接搜尋比對。v1 暫不處理數學公式的部分選取；遇到 `$...$` 或 `$$...$$` 區塊建議整塊 export。
- **重複文字消歧義**：同一 Anchor 中出現多次相同文字時，單純搜尋會命中第一個。透過 DOM selection 在 Anchor 內的相對位置（第幾個 match）來消歧義。

### 10.2 export-status.json 並發存取

多個 tab 同時對 export-status.json 進行讀寫可能產生 race condition。實際發生機率極低（需要同時在兩個 tab 按下 export），v1 不處理。未來如需解決，可加入 read-compare-write 樂觀鎖機制。

---

## 11. 實作分期

拆分為兩個 Phase，目的是先驗證技術風險最高的核心機制（API 攔截、DOM→Markdown 比對），確認可行後再疊加完整功能。

### Phase 1 — Core（攔截 + 複製）

驗證核心可行性，Phase 1 完成即為一個獨立可用的工具。

**範圍：**
- Content script 注入，monkey-patch `fetch` / `EventSource` 攔截 API response
- 組裝 messages array（歷史載入 + SSE 新回覆）
- Ctrl+Shift+C：DOM 選取 → 定位對應 Anchor → 取出原始 markdown → 寫入剪貼簿
- 最小 UI：console log 或 Extension badge 顯示攔截到的訊息數量

**不做：**
- Obsidian Local REST API 連線
- 描述檔讀寫與狀態追蹤
- 前景 UI（tag、highlight、erase）
- cross-Anchor 選取 clamp

**Phase 1 驗收標準：**
1. 開啟既有 chat 能正確攔截到所有歷史訊息
2. 新的 assistant 回覆（SSE）結束後能正確加入 messages array
3. 選取一段渲染後的文字，Ctrl+Shift+C 後剪貼簿內容為對應的原始 markdown（含語法標記）

### Phase 2 — Full（Obsidian 整合 + 狀態追蹤 + UI）

在 Phase 1 核心機制驗證通過後，疊加完整功能。

**範圍：**
- 接 Obsidian Local REST API 讀寫描述檔
- `exported_ranges` 追蹤、range merge、status 計算（含 `stale` 偵測）
- 前景 UI：狀態 Tag（含點擊行為）、段落高亮、Erase 操作
- 跨 Anchor 選取 clamp
- Obsidian 斷線 Fallback
- Extension 設定頁

---

## 12. 未來擴展方向（v1 不實作）

- Extended thinking / 思考流程 納入 Anchor 的開關
- Tool use / Tool result 納入 Anchor 的開關
- 圖片 export（下載圖片到 Vault 附件資料夾）
- 「Append to Vault file」模式：直接透過 Local REST API 將選取內容追加到指定 .md 檔案尾部
- CLI 來源整合：解析 Claude Code CLI 輸出的 .md 檔案（標準 Anchor 格式），納入同一套狀態追蹤系統
- Gemini / ChatGPT 支援
