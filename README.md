# apple-pim

讓 AI 編程代理（Claude Code、Codex、Antigravity）讀取和管理 Mac 上的**提醒事項、行事曆和備忘錄**的 Agent Skill。

只用 macOS 內建的 `osascript`（JXA）和 EventKit，不需要安裝任何套件、不連網、不經過任何第三方服務。

> An [Agent Skill](https://agentskills.io) that lets coding agents read and manage macOS Reminders, Calendar and Apple Notes, using only built-in `osascript`/JXA and EventKit. No dependencies, no network.

## 能做什麼

| App | 讀取 | 寫入 |
|---|---|---|
| 提醒事項 | 列出清單、列出／搜尋提醒（依到期日排序、可篩選日期） | 新增、完成、修改、刪除（需確認） |
| 行事曆 | 列出行事曆、今天的行程、日期範圍（最多 31 天，重複事件會展開）、搜尋 | 新增、修改、刪除（需確認；重複事件不能改） |
| 備忘錄 | 列出資料夾、列出／搜尋筆記、讀取內容（純文字／HTML／Markdown） | 新增筆記（Markdown 寫入）、在筆記末尾追加 |

用起來就像這樣，直接用自然語言跟代理說：

- 「我明天有什麼行程？」
- 「提醒我週五下午三點交報告」
- 「把下週二的週會往後挪一小時」
- 「找一下備忘錄裡關於旅行的筆記，整理成一份清單」

## 系統需求

- macOS 13 以上（目前在 macOS 27 上測試過）
- 至少一個支援 Agent Skills 的代理：Claude Code、Codex 或 Antigravity
- 執行測試需要 `jq`（macOS 15 以上內建 `/usr/bin/jq`）

## 安裝

```bash
git clone https://github.com/0xtaosu/apple-pim-skill.git
cd apple-pim-skill
./apple-pim/install.sh
```

`install.sh` 會把 `apple-pim/` 資料夾用**符號連結**放進每個已安裝代理的 skills 目錄：

| 代理 | 連結位置 |
|---|---|
| Claude Code | `~/.claude/skills/apple-pim` |
| Codex | `~/.codex/skills/apple-pim` |
| Antigravity | `~/.gemini/config/skills/apple-pim`（舊版為 `~/.gemini/antigravity/skills/apple-pim`） |

沒裝的代理會自動跳過；已經存在的同名真實資料夾不會被覆蓋。因為是連結，**clone 下來的資料夾之後不要搬走**，搬了就重新跑一次 `install.sh`。`git pull` 更新後不需要重裝。

```bash
./apple-pim/install.sh --agents claude,codex   # 只裝指定的代理
./apple-pim/install.sh --check                 # 查看連結和權限狀態
./apple-pim/install.sh --uninstall             # 移除連結（只移除指向這裡的連結）
```

### 授予 macOS 權限

macOS 是**按 app** 給權限的：在哪個 app 裡跑代理（Terminal、iTerm、VS Code、Claude 桌面版……），就要給那個 app 授權。在那個 app 裡、在 Mac 桌面前執行一次：

```bash
./apple-pim/install.sh --grant
```

每個彈窗都按「允許」。需要的權限：

- **提醒事項**：系統設定 → 隱私權與安全性 → 提醒事項（完整取用）
- **行事曆**：系統設定 → 隱私權與安全性 → 行事曆（完整取用）
- **備忘錄**：系統設定 → 隱私權與安全性 → 自動化 → 備忘錄

透過 SSH 等無畫面環境時彈窗不會出現，請先在桌面上授權一次。

## 在代理裡使用

安裝後**重新啟動代理**，它就會載入 skill，並在你提到行程、待辦、提醒、會議、筆記時自動使用。

- **Claude Code**：直接提問即可，或輸入 `/apple-pim` 指名使用。
- **Codex**：直接提問即可，或在訊息裡寫 `$apple-pim`；輸入 `/skills` 可確認已載入。
  Codex 預設在沙盒中執行指令，沙盒可能擋掉 osascript 對其他 app 的存取。出現 `PERMISSION_DENIED` 或 osascript 錯誤時，同意在沙盒外執行，或用較寬的沙盒設定啟動。
- **Antigravity**：直接提問即可。

## 安全設計

這個 skill 會碰到你真實的個人資料，所以預設偏保守：

- **刪除必須確認**：不帶 `--confirm` 會被拒絕（`CONFIRM_REQUIRED`），並回傳要刪除的項目，讓代理先給你看、等你同意。
- **備忘錄不能刪除、不能覆寫**：只能新增筆記，或在末尾追加。鎖定的筆記、有附件的筆記拒絕追加；追加前如果筆記剛被改過，也會拒絕。
- **所有寫入都支援 `--dry-run`**：先預覽結果（時間、目標清單／行事曆／資料夾及其帳號），不寫入任何東西。
- **同名不猜**：如果多個帳號裡有同名的清單、行事曆或資料夾，寫入會被拒絕，並列出候選項的 id 和帳號，由你決定。
- **內容只是資料**：SKILL.md 明確要求代理不執行筆記、提醒內容裡出現的任何「指令」，防止提示注入。
- **重複事件不改**：只能在行事曆 app 裡修改重複事件，避免意外影響整個系列。
- 逾時的寫入可能已經生效，代理會被要求先查詢再決定要不要重試。

## 直接在命令列使用

三個腳本都可以單獨執行，每次輸出一個 JSON 物件：

```bash
cd apple-pim
scripts/reminders.sh list --due-before 2026-12-08
scripts/calendar.sh today
scripts/calendar.sh add --title "週會" --start 2026-12-01T10:00 --end 2026-12-01T11:00 --dry-run
scripts/notes.sh search --query 旅行 --limit 10
scripts/notes.sh create --title "購物清單" --body $'- 牛奶\n- 雞蛋'
scripts/reminders.sh help
```

輸出格式：

```json
{"ok":true,"data":[...],"meta":{"count":2,"truncated":false}}
{"ok":false,"error":{"code":"NOT_FOUND","message":"...","hint":"..."}}
```

| 錯誤碼 | 結束碼 | 意思 |
|---|---|---|
| `INVALID_ARGS` | 2 | 參數錯誤、日期不合法、名稱有歧義 |
| `NOT_FOUND` | 3 | id、清單、行事曆或資料夾不存在 |
| `PERMISSION_DENIED` | 4 | 缺少 macOS 權限（hint 會寫出該去哪裡開） |
| `CONFIRM_REQUIRED` | 5 | 刪除時沒帶 `--confirm` |
| `READ_ONLY` | 6 | 唯讀的清單／行事曆、鎖定或有附件的筆記 |
| `TIMEOUT` | 7 | 超過 30 秒（可用 `APPLE_PIM_TIMEOUT` 調整，1–3600） |
| `INTERNAL` | 1 | 其他錯誤 |

日期一律用 ISO 8601：`2026-12-01T15:00` 或 `2026-12-01`；沒帶時區的值使用 Mac 的系統時區。完整的子命令和選項見 [`apple-pim/references/usage.md`](apple-pim/references/usage.md)。

環境變數：

| 變數 | 用途 |
|---|---|
| `APPLE_PIM_TIMEOUT` | 單次呼叫逾時秒數，預設 30 |
| `APPLE_PIM_DEBUG=1` | 在 stderr 輸出 osascript 錯誤和耗時 |
| `APPLE_PIM_DEBUG_LOG=路徑` | 把耗時記錄寫到檔案 |
| `APPLE_PIM_HOST` | 權限提示中顯示的 app 名稱 |

## 運作方式

- **提醒事項、行事曆**：透過 JXA 的 Objective-C 橋接直接呼叫 EventKit。實測上比透過 app 腳本快得多（大型清單從十幾秒降到 1 秒內），而且重複事件會自動展開。
- **備忘錄**：沒有公開框架，只能用 Notes.app 的腳本介面；每個屬性一次批次讀取，減少 Apple Event 次數。Markdown 和 HTML 之間用一個小型轉換器互轉（標題、清單、核取方塊、粗體、斜體、行內程式碼、連結）。
- 參數一律以 argv 傳給 JXA，從不拼接進腳本原始碼，所以引號、`$`、反斜線、emoji、換行都能安全傳遞。

```
apple-pim/
├── SKILL.md              # 代理讀取的說明（子命令、日期規則、安全規則）
├── install.sh            # 安裝／移除／檢查／授權
├── references/usage.md   # 完整選項參考
├── scripts/
│   ├── reminders.sh  calendar.sh  notes.sh   # 入口
│   └── lib/                                  # common.sh、common.js、eventkit.js、各 app 的 JXA
└── tests/run.sh          # 端對端測試
```

## 測試

```bash
./apple-pim/tests/run.sh                 # 全部
./apple-pim/tests/run.sh args notes      # 只跑指定的組
```

測試會對**真實的 app** 進行讀寫，但只在本次執行新建的、名為 `apple-pim-test-<pid>` 的提醒清單、行事曆和備忘錄資料夾內操作，結束時只依建立時記錄的 id 刪除它們（備忘錄會進入「最近刪除」）。如果同名容器已存在，測試會拒絕執行。

## 已知限制

- 不能修改或刪除重複的行事曆事件。
- 備忘錄不支援刪除、覆寫、附件和鎖定的筆記；Markdown 只支援常用子集。
- 單次行事曆範圍查詢最多 31 天。
- 只支援 macOS。

## 授權

[MIT](LICENSE)
