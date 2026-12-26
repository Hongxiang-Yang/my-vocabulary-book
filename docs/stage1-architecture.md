# 阶段 ① 架构与规格说明（Stage 1 Architecture）

本文档记录 PM 拍板的全部决策与六项修正，作为阶段 ① 验收与后续阶段 ②–④ 的契约。

## 1. 备份安全策略（修正 ①）
- 真实 111 词快照 **严禁提交到公开仓库**：已通过 `.gitignore` 屏蔽 `backup/`、`*.local.json`、`*.local.csv`。
- 仓库内仅保存脱敏合成样本 `tests/fixtures/words-legacy-sanitized.json`（111 条合成学术词，完整复刻 `74/37` 状态比例、`56/55` 来源比例、59 条异常 `createdAt`、30 条空 `reviewCount`、Youdao 多行噪声、DeepL 2 字释义、以及 1 条错位例句异常词）。
- 本地私有备份哈希（用于完整性核验，不暴露词条内容）：
  - `backup/words-legacy-2026-12-25.json`：`109,056` bytes，SHA-256 `5729b4d06e312eeaed4fcae86dd54286e0778de1e601d70915d0d4c72764e391`
  - `backup/words-legacy-2026-12-25.csv`：`81,146` bytes，SHA-256 `ce5db8b87ecc46f59fafacb73651b37f9807f704bddb651fa65a68e41d356147`
  - 校验：总计 `111` 条 / 唯一词 `111` / 重复 `0` / `learning: 74` / `mastered: 37` / `Vocabulary web: 56` / `Easydict: 55`。

## 2. `meta_json` 存储规格、冲突策略与大小上限（修正 ②）
- **存储位置**：Google Sheet 保留前 11 列（`id` … `status`）顺序完全不变，在表头末尾追加单列 **`meta_json`**（第 12 列），**每行一个 JSON 字符串**。
- **版本号与审计字段**：
  - `schemaVersion`: 固定为 `2`
  - `metaRev`: 单调递增整数（从 `1` 起，每次有效写入 +1）
  - `updated_at`: UTC ISO 8601 时间戳（如 `2026-12-25T20:00:00.000Z`）
  - `lastActionIds`: 最近 20 个已处理 `action_id` 列表，用于服务端行级幂等去重
- **并发冲突策略**：
  1. 服务端写入前获取 `LockService.getScriptLock()`（最多等待 10s），杜绝 Web 与 Easydict 并发覆盖。
  2. 若请求 `action_id` 已在 `lastActionIds` 或全局缓存中出现，直接返回 `{ ok: true, duplicate: true, record }`（幂等）。
  3. 对比 `incoming.metaRev` / `incoming.updated_at` 与服务端当前行：
     - 服务端为空（如 Easydict 新写入）或 `incoming` 更新（`metaRev` 更大，或 `metaRev` 相等时 `updated_at` 更新）：接受写入并合并去重 `review_log`。
     - 服务端 `metaRev` 更高：拒绝覆盖核心 SRS 状态，返回 `{ ok: false, conflict: true, record: serverRecord }`；前端将双方 `review_log` 按 `(at, rating)` 去重合并，采用较新的 SRS 快照并保留未上传的新原句/备注。
- **大小上限估算（Google Sheets 单单元格硬上限为 `50,000` 字符）**：

| 字段组 | 典型大小（bytes / chars） | 上限控制 |
| :--- | :---: | :--- |
| 版本/时间戳/幂等 ID（`schemaVersion`, `metaRev`, `updated_at`, `lastActionIds[20]`） | ~450 | 最多 20 个短 ID |
| SRS 参数（`srsState`, `due_at`, `interval`, `stability`, `difficulty`, `reps`, `lapses`） | ~220 | 固定结构 |
| 精简释义（`short_meaning`, `pos`, `phonetic`, `dataFlag`） | ~140 | `short_meaning` ≤ 80 chars |
| 常用搭配（`collocations`） | ~180 | 最多 6 条 |
| 原句与来源（`context_sentence`, `context_source`, `note`） | ~350–1,000 | 原句建议 ≤ 600 chars，备注 ≤ 600 chars |
| 复习日志（`review_log`，最近 30 条 × ~100 bytes） | ~3,000 | 超过 30 条自动滚动丢弃最旧 |
| **合计（典型 / 极端）** | **~1.5–4.6 KB** | **软上限 `12,000` 字符 / 硬上限 `45,000` 字符**（余量 > 4×） |

`serializeMetaWithCap()` 在序列化前会自动按 `review_log` 从老到新裁剪，确保永不触发 Google Sheets 50,000 字符写入失败。

## 3. GAS `POST` Spike 与 `action_id` 幂等（修正 ③）
### 实测 CORS Spike 结果（只读探测，未向线上表写入任何数据）
- **`OPTIONS` 预检**：返回 `HTTP/2 200`，响应头为 `allow: HEAD, GET, POST`，**不包含任何 `Access-Control-Allow-Origin` / `Access-Control-Allow-Methods` / `Access-Control-Allow-Headers`**。
  - **结论**：浏览器直接发送 `Content-Type: application/json` 会触发 CORS 预检并**必然失败**。
- **`GET` 响应**：`HTTP/2 302`（含 `access-control-allow-origin: *`）重定向到 `script.googleusercontent.com`，最终返回 `HTTP/2 200`、`content-type: application/json; charset=utf-8`、`access-control-allow-origin: *`。
  - **结论**：前端 `fetch()` 读取可直接用 JSON（保留 JSONP 兜底）；写入 `POST` **必须使用 `Content-Type: text/plain;charset=utf-8`**（CORS 简单请求，无预检）配合 `redirect: 'follow'`，由 `gas/Code.gs` 的 `doPost(e)` 解析 `JSON.parse(e.postData.contents)`。
- **待部署验证项**：当前线上 GAS 尚未部署本补丁，未向生产端点发送可能误插空白行的 `POST`；部署 `gas/Code.gs` 后运行 `{ action: 'ping' }` 即可完成端到端 POST 冒烟验证。

### `pendingActions` 幂等协议
- 每条离线/在线写操作生成唯一 `action_id`（`act_<timestamp>_<random/uuid>`）。
- 客户端入队前按 `action_id` 去重；断网/失败**保留在队列**，联网或切回前台时批量补传，仅在服务端返回 `ok: true`（含 `duplicate: true`）时移除。

## 4. 决策 4：Easydict 鉴权确认结论
- **平台事实**：Google Apps Script Web App 的 `doGet(e)` 与 `doPost(e)` **无法读取自定义 HTTP 请求头**（如 `Authorization: Bearer ...`），`e` 对象仅暴露 `parameter`、`parameters`、`queryString`、`postData`、`contentLength`、`contextPath`。
- **可行方式**：若要启用口令鉴权，口令只能通过 URL 参数 `?token=...` 或 POST JSON 体 `{ token: ... }` 传递。
- **当前范围**：在确认你本地 **Easydict 导出脚本/快捷指令能否在请求 URL 或 Body 中附加 `token`** 之前，`gas/Code.gs` 内置 `SYNC_TOKEN` Script Property 检查但**默认关闭**（留空即不拦截），绝不硬编码任何密钥到前端或仓库。

## 5. `Europe/London` Today 队列、日界线与快照规则（修正 ④）
- **时区**：固定默认 `Europe/London`（使用原生 `Intl.DateTimeFormat('en-CA', { timeZone: 'Europe/London', ... })` 自动适配 GMT/BST 夏令时切换）。
- **日界线（rolloverHour）**：默认 **`04:00` 伦敦时间**（凌晨 0–3 点熬夜读论文仍归属上一学习日，避免复习到一半突然换日）。
- **每日默认上限**：**`10` 词**（`DAILY_LIMIT_DEFAULT = 10`，约 2 分钟）。
- **当日快照（`todaySnapshot`）**：
  - 结构：`{ dayKey, timeZone, rolloverHour, dailyLimit, wordIds[], generatedAt, completedIds[], lapsedIds[], extraAddedCount }`。
  - 每个学习日首次打开 Today 时按 `(到期逾期优先, new 优先, stability 低优先)` 选出最多 `10` 个词锁定为当日快照。
  - 同一学习日内刷新页面、断网重开或 Easydict 新写入词条，**均不会打乱已完成顺序**；仅跨过 `04:00` 日界线或用户主动点击「再来 5 词」时更新。

## 6. 阶段 ② 验收指标（修正 ⑤）
进入阶段 ② 交付时，除基础交互验收外，新增两项量化抽查：
1. **首批到期词（Today 10 词）真实语境覆盖率**：记录 `context_source` 分布（`user` + `dictionary` 占比 vs `placeholder` 占比）。
2. **`short_meaning` 抽查准确率**：人工核对首批 10 词的自动提取一句话中文释义，目标 ≥ **90%**（9/10 以上准确且无明显截断/噪声）。

## 7. 收藏分词与 Easydict 共存方式（修正 ⑥）
### 收藏分词（纯函数已在 `src/parser.js` 实现，阶段 ④ 接入 UI）
- **多词术语优先**：先扫描 `knownPhrases`（已有词库多词词条）及轻量学术高频短语/bigram 规则，避免将固定术语拆碎。
- **连字符复合词保留**：如 `cutting-edge`、`self-supervised`、`long-term` 作为整体候选词提取（剔除首尾标点与孤立破折号）。
- **轻量词形还原（Lemmatizer）**：内置常见屈折规则（复数 `-s/-es/-ies`、`-ing`、`-ed`、`-er/-est`、副词 `-ly`）及不规则词表（如 `analyses -> analysis`、`criteria -> criterion`、`indices -> index`、`studied -> study`、`better -> good` 等），用 `lemma` 与现有词库去重，但**保存时保留原句上下文**，避免“已有 `analyze` 却把 `analyzed` 误标生词”。

### 与 Easydict 写入链路共存
- Easydict 继续按旧 11 列写入（`meta_json` 为空，且 `source = 'Easydict'`），**无需改动 Easydict 插件即可持续使用**。
- 前端加载数据时检测到 `schemaVersion !== 2` 或缺少 `meta_json` 的记录，自动调用幂等 `migrateRecord()` 补全（标记 `srsState: 'new'`、`due_at` 排入下一学习日、`context_source: 'placeholder'`、解析 `short_meaning`/`collocations`），并在下次 `POST` 同步时回写 `meta_json`，不影响任何已有 V2 词条。
