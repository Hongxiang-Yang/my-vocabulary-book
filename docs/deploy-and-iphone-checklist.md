# 正式部署与 iPhone 安装步骤清单

> 当前分支 `feat/v2-corpus-srs` 处于**阶段 ④ 验收门禁**，**尚未合并 `main`**。以下步骤供验收通过后依次执行。

---

## 第一步：部署后端 `gas/Code.gs` 并完成 `ping` 实测闭环（约 3 分钟）

1. **备份线上表格**：打开现有 Google Sheet → `文件` → `制作副本`，存一份只读副本。
2. **更新脚本**：打开对应 Apps Script 项目 → 用本仓库 [Code.gs](file:///home/antigravity/Hongxiang-Yang/my-vocabulary-book/gas/Code.gs) 覆盖粘贴 → 保存。
   - **决策 4 口令提示**：当前 `SYNC_TOKEN` 脚本属性默认留空（关闭），不影响现有 Easydict 写入链路。后续确认 Easydict 写入脚本能带 `?token=...` 后，再按需在 `项目设置 → 脚本属性` 添加 `SYNC_TOKEN`（即使开启，也仅保护 V2 `meta` / `delete` / `patch_meta` / `batch` 写操作，兼容旧字段写入）。
3. **发布新版本**：`部署` → `管理部署` → 点铅笔编辑 → 版本选 **「新版本」** → 部署（保留原 Web App 访问权限与部署 URL，避免 Easydict 换地址）。
4. **端到端 `POST ping` 实测闭环**（在终端运行，不修改任何表数据）：
   ```bash
   curl -sS -L -X POST \
     -H "Content-Type: text/plain;charset=utf-8" \
     -d '{"action":"ping"}' \
     "https://script.google.com/macros/s/AKfycbwxWjvL0dOFZKD3q0i0e2rrKqNZTo90HSa3szxh9Y68OMMTDiTYrN_R6RKdgyUouEha/exec"
   ```
   期望返回 JSON 含：`"ok": true, "pong": true, "schemaVersion": 2`。
5. **浏览器端确认**：打开新页面后右上角同步徽标应由 `本地 V2 · 后端待部署` 变为 **`V2 已连接`**（绿色）。到此才算**跨设备同步验证完成**。

---

## 第二步：合并 `feat/v2-corpus-srs` 到 `main` 并触发 GitHub Pages

1. 合并前最后自检：
   - `npm test` 全部通过（当前 **`21 / 21`**）。
   - `git ls-files | grep -i backup` 无任何输出（真实 111 词备份始终只在本地 `backup/`）。
   - 旧根目录 `app.js` 与 `diagnostics.html` 已删除。
2. 创建 PR 或本地合并到 `main` 并推送：
   ```bash
   git checkout main
   git merge --no-ff feat/v2-corpus-srs
   git push origin main
   ```
3. 等待约 1 分钟，打开 GitHub Pages 线上地址，确认：
   - 刷新后加载纯黑白「打开书 → 纯白三点对话气泡」图标。
   - **「我的 → 离线应用（PWA）」**显示 **`离线缓存已就绪（hv-shell-v5）`**。
   - 首次加载自动执行 V1 → V2 幂等迁移，111 词零丢失、`mastered` 词不回涌 Today。
   - 可前往 **「词库 → 缺语境」**点击 **「补齐例句」**，分批拉取真实例句。

---

## 第三步：iPhone Safari「添加到主屏幕」安装与自检

1. **必须使用 Safari**（不要用微信或 Chrome 内置浏览器）打开 GitHub Pages 站点（HTTPS）。
2. 等待首页数据加载完（确认「我的 → 离线应用」显示 `hv-shell-v5`）。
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
- 如需回滚：直接将 GitHub Pages 切回上一 commit（旧 11 列数据格式完全兼容，Easydict 写入零中断）。
