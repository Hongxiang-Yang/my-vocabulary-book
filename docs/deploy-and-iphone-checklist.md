# 正式部署与 iPhone 安装步骤清单

> 当前分支 `feat/v2-corpus-srs` 处于**阶段 ④ 验收门禁（含 Gemini Helium 批量主模型 + 3.5 Flash-Lite 兜底方案 A）**，**尚未合并 `main`**。以下步骤供验收通过后依次执行。

---

## 第一步：部署后端 `gas/Code.gs`、配置 `GEMINI_API_KEY` 并实测闭环（约 4 分钟）

1. **备份线上表格**：打开现有 Google Sheet → `文件` → `制作副本`，存一份只读副本。
2. **更新脚本**：打开对应 Apps Script 项目 → 用本仓库 [Code.gs](file:///home/antigravity/Hongxiang-Yang/my-vocabulary-book/gas/Code.gs) 覆盖粘贴 → 保存。
   - **决策 4 口令提示**：当前 `SYNC_TOKEN` 脚本属性默认留空（关闭），不影响现有 Easydict 写入链路。后续确认 Easydict 写入脚本能带 `?token=...` 后，再按需在 `项目设置 → 脚本属性` 添加 `SYNC_TOKEN`（即使开启，也仅保护 V2 `meta` / `delete` / `patch_meta` / `batch` / `ai_example` / `ai_example_batch` 写操作，兼容旧字段写入）。
3. **配置 Gemini 密钥与双模型配额（仅存后端，绝不进前端或仓库）**：
   - 在 Apps Script 左侧打开 **`项目设置` → `脚本属性` → `添加脚本属性`**：
     - **`GEMINI_API_KEY`**（必填）：填入你在 Google AI Studio 创建的 API Key。
     - **`GEMINI_PRIMARY_MODEL`**（可选，默认 **`gemini-helium`**）：主模型，用于词库 **25–50 词打包批量补齐**（默认每批 `35` 词，上限 `50` 词；自动使用 `thinkingLevel: "low"` 控制延迟与输出 token）。
     - **`GEMINI_FALLBACK_MODEL`**（可选，默认 **`gemini-3.5-flash-lite`**）：兜底模型，用于：① Helium 触及日上限 / 5 RPM 间隔 / 429 冷却或出错时无缝接管；② 仅补齐批量返回中缺失/错位的少数词；③ **单个新词即时生成**（不占用宝贵的 Helium 每日额度）。
     - **`GEMINI_PRIMARY_DAILY_CAP`**（可选，默认 **`12`**）：Helium 每 UTC 日请求安全上限（免费层为 5 RPM / 20 RPD，预留 8 次余量防爆额；后端同时强制 `>= 12.5s` 请求间隔与 429 后 60s 冷却）。
     - **`GEMINI_FALLBACK_DAILY_CAP`**（可选，默认 **`400`**）：3.5 Flash-Lite 每 UTC 日请求安全上限（免费层为 15 RPM / 500 RPD，预留 100 次余量）。
   - 如果 `GEMINI_API_KEY` 暂不填写，`ping` 会返回 `"aiEnabled": false`，前端会自动回退三源词典（`dictionaryapi.dev` → `Wiktionary` → `Tatoeba`），不影响正常使用。
4. **发布新版本**：`部署` → `管理部署` → 点铅笔编辑 → 版本选 **「新版本」** → 部署（保留原 Web App 访问权限与部署 URL，避免 Easydict 换地址）。
5. **端到端 `POST ping` 实测闭环**（不修改表数据，不消耗 Gemini 额度）：
   ```bash
   curl -sS -L -X POST \
     -H "Content-Type: text/plain;charset=utf-8" \
     -d '{"action":"ping"}' \
     "https://script.google.com/macros/s/AKfycbwxWjvL0dOFZKD3q0i0e2rrKqNZTo90HSa3szxh9Y68OMMTDiTYrN_R6RKdgyUouEha/exec"
   ```
   期望返回 JSON 含：
   `"ok": true, "pong": true, "schemaVersion": 2, "aiEnabled": true, "primaryModel": "gemini-helium", "fallbackModel": "gemini-3.5-flash-lite", "primaryQuotaRemaining": 12, "primaryDailyCap": 12, "fallbackQuotaRemaining": 400, "fallbackDailyCap": 400, "batchSizeDefault": 35, "batchSizeMax": 50`。
6. **单测 `ai_example`（走兜底 `gemini-3.5-flash-lite`，不写入表格，不耗 Helium 额度）**：
   ```bash
   curl -sS -L -X POST \
     -H "Content-Type: text/plain;charset=utf-8" \
     -d '{"action":"ai_example","word":"infer","meaning":"推断","pos":"v.","save":false}' \
     "https://script.google.com/macros/s/AKfycbwxWjvL0dOFZKD3q0i0e2rrKqNZTo90HSa3szxh9Y68OMMTDiTYrN_R6RKdgyUouEha/exec"
   ```
   期望返回 `"ok": true, "saved": false, "modelUsed": "gemini-3.5-flash-lite", "modelTier": "fallback", "primaryQuotaRemaining": 12`。
7. **可选：批量测 `ai_example_batch` 试跑 Helium（`save: false`，消耗 1 次 Helium 安全额度）**：
   ```bash
   curl -sS -L -X POST \
     -H "Content-Type: text/plain;charset=utf-8" \
     -d '{"action":"ai_example_batch","modelTier":"primary","save":false,"items":[{"id":"t1","word":"salient","meaning":"显著的","pos":"adj."},{"id":"t2","word":"mitigate","meaning":"缓解","pos":"v."}]}' \
     "https://script.google.com/macros/s/AKfycbwxWjvL0dOFZKD3q0i0e2rrKqNZTo90HSa3szxh9Y68OMMTDiTYrN_R6RKdgyUouEha/exec"
   ```
   期望返回 `"ok": true, "modelUsed": "gemini-helium", "matchedCount": 2, "missingCount": 0, "primaryQuotaRemaining": 11`（如遇 429 会自动切回 `gemini-3.5-flash-lite` 并返回 `"switchedFromPrimary": true`）。
   - 第一次部署若弹出授权提示，请在 Apps Script 编辑器内手动运行一次任意函数以授予定时 `UrlFetchApp` 外部请求权限。
   - 若填写了 `SYNC_TOKEN`，上述写/AI 测试需在 JSON 中带上 `"token":"你的口令"`（`ping` 无需口令）。
8. **浏览器端确认**：打开新页面后右上角同步徽标应由 `本地 V2 · 后端待部署` 变为 **`V2 已连接`**（绿色）。到此才算**跨设备同步与双模型例句接口验证完成**。

---

## 第二步：合并 `feat/v2-corpus-srs` 到 `main` 并触发 GitHub Pages

1. 合并前最后自检：
   - `npm test` 全部通过（含阶段 ①–④ 与 Gemini Helium 批量/切换/对齐/429 兜底单测）。
   - `git ls-files | grep -i backup` 无任何输出（真实 111 词备份始终只在本地 `backup/`）。
   - 仓库与前端无任何 `GEMINI_API_KEY` / `AIza...` 硬编码密钥。
   - 旧根目录 `app.js` 与 `diagnostics.html` 已删除。
2. 创建 PR 或本地合并到 `main` 并推送：
   ```bash
   git checkout main
   git merge --no-ff feat/v2-corpus-srs
   git push origin main
   ```
3. 等待约 1 分钟，打开 GitHub Pages 线上地址，确认：
   - 刷新后加载纯黑白「打开书 → 纯白三点对话气泡」图标。
   - **「我的 → 离线应用（PWA）」**显示 **`离线缓存已就绪（hv-shell-v7）`**。
   - 首次加载自动执行 V1 → V2 幂等迁移，111 词零丢失、`mastered` 词不回涌 Today。
   - 前往 **「词库 → 缺语境」**点击 **「补齐例句」**：自动每批打包 35 词（仅需 2–3 次 Helium 请求即可覆盖全部老词，缺失/错位仅补缺词，触及上限或 429 自动切换 `gemini-3.5-flash-lite` 并最终兜底三源词典），支持中途点 **「暂停」** 并在下次断点续跑；界面不标注 AI 标签，用户原句永远优先且不会被覆盖。

---

## 第三步：iPhone Safari「添加到主屏幕」安装与自检

1. **必须使用 Safari**（不要用微信或 Chrome 内置浏览器）打开 GitHub Pages 站点（HTTPS）。
2. 等待首页数据加载完（确认「我的 → 离线应用」显示 `hv-shell-v7`）。
3. 点击底部正中 **「分享」** 按钮 → 下滑选择 **「添加到主屏幕」**。
4. 确认名称为 **`单词书`**，图标预览为纯黑底 + 纯白书页 + 纯白三点对话气泡（`180×180` [apple-touch-icon.png](file:///home/antigravity/Hongxiang-Yang/my-vocabulary-book/icons/apple-touch-icon.png)）→ 点右上角 **「添加」**。
5. 从主屏幕图标打开 App，完成 4 项快速自检：
   - [ ] 以独立全屏窗口打开，无 Safari 地址栏，底部四栏导航避开 Home Indicator。
   - [ ] 开启飞行模式冷启动：仍能秒开并正常翻卡、左右滑评分（队列暂存本地，关闭飞行模式后自动补传）。
   - [ ] 点击卡片喇叭：iOS 下需手动点击触发音频（系统策略）。
   - [ ] **「收藏 → 粘贴原句」**：粘贴一段论文句子，点选 1 个生词连同原句与来源保存，在「词库」确认原句及绿色语境圆点出现。

---

## 第四步：日常维护与回滚兜底

- 建议每 2 周在 **「我的 → 本地 V2 备份 → 导出」** 保存一份 JSON 到 iCloud Drive（尤其在 `Code.gs` 尚未部署前）。
- 如需进一步收紧或切换模型：在 Apps Script `脚本属性` 中修改 `GEMINI_PRIMARY_DAILY_CAP`、`GEMINI_PRIMARY_MODEL`、`GEMINI_FALLBACK_MODEL` 或清空 `GEMINI_API_KEY`（清空后自动回退三源词典）。
- 如需回滚：直接将 GitHub Pages 切回上一 commit（旧 11 列数据格式完全兼容，Easydict 写入零中断）。
