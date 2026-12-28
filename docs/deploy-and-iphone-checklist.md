# 部署更新、Easydict 升级与 iPhone 安装步骤清单

> 当前分支 `feat/v3-persona-popover-easydict` 处于**验收门禁**，**尚未合并 `main`**。以下步骤供验收通过后依次执行。

---

## 第一步：更新后端 `gas/Code.gs`（启用个性化多场景 Prompt）

1. 打开对应 Apps Script 项目 → 用本仓库 [Code.gs](file:///home/antigravity/Hongxiang-Yang/my-vocabulary-book/gas/Code.gs) 覆盖粘贴 → 保存（原有 Script Properties `GEMINI_API_KEY` 等**全部保留不动**）。
2. `部署` → `管理部署` → 点铅笔编辑 → 版本选 **「新版本」** → 部署（保留原 Web App URL，避免 Easydict 换地址）。
3. **验证 `ping` 与个性化例句试跑**（注意 **不要加 `-X POST`**，否则 `curl -L` 会在 Google 302 跳转后仍发 POST 触发 Page Not Found）：
   ```bash
   curl -sS -L -H "Content-Type: text/plain;charset=utf-8" \
     -d '{"action":"ping"}' \
     "https://script.google.com/macros/s/AKfycbwxWjvL0dOFZKD3q0i0e2rrKqNZTo90HSa3szxh9Y68OMMTDiTYrN_R6RKdgyUouEha/exec"

   curl -sS -L -H "Content-Type: text/plain;charset=utf-8" \
     -d '{"action":"ai_example","word":"infer","meaning":"推断","pos":"v.","save":false}' \
     "https://script.google.com/macros/s/AKfycbwxWjvL0dOFZKD3q0i0e2rrKqNZTo90HSa3szxh9Y68OMMTDiTYrN_R6RKdgyUouEha/exec"
   ```
4. 合并前端上线后，打开 **「词库 → 补齐例句」**，会自动按 `35` 词/批打包走 `gemini-helium`（受 12/20 RPD 与 12.5s 间隔保护），把无例句和**纯词典例句**升级为多场景个性化例句（**用户原句永不覆盖**）。

---

## 第二步：Mac 上 Easydict 安全升级至 `2.30.0`（保留词库写入通道）

> 远端开发环境为 Linux VM，无法直接读取你 Mac 上的 Easydict 版本与本地配置。但线上后端写入通道已通过 11 列旧格式临时词写入+删除实测（`111 → 112 → 111`，`Easydict: 55` 零损失，`meta_json` 为空，免 token）。

1. **查看当前版本并备份本地配置**（在 Mac 终端执行）：
   ```bash
   defaults read com.izual.Easydict CFBundleShortVersionString 2>/dev/null || /usr/libexec/PlistBuddy -c "Print :CFBundleShortVersionString" /Applications/Easydict.app/Contents/Info.plist
   mkdir -p ~/Desktop/easydict-backup
   cp -a ~/Library/Preferences/com.izual.Easydict.plist ~/Desktop/easydict-backup/
   cp -a ~/Library/Application\ Support/com.izual.Easydict ~/Desktop/easydict-backup/ 2>/dev/null || true
   ```
   - 同时在 Easydict 设置里记下你用来写词库的自定义插件 / AppleScript / Shortcut 或导出脚本地址（确认指向同一 GAS Web App URL）。
2. **升级到最新正式版 `2.30.0`**（发布于 `2026-12-16`）：
   - 若通过 Homebrew 安装：`brew upgrade --cask easydict`
   - 若手动安装：应用内 **「检查更新」** 或从 [GitHub Releases](https://github.com/tisfeng/Easydict/releases/tag/2.30.0) 下载覆盖 `/Applications/Easydict.app`。
3. **升级后必查 `2.30.0` 变动**：
   - `2.30.0` 将 **「收藏与历史记录」**移到了 **「通用」** 标签页（升级默认沿用原本地自动保存设置；请确认仍为**开启**状态，否则会隐藏收藏按钮并停止记录）。
   - 如使用自定义服务/插件，在 **「服务」** 页确认对应服务仍处于启用状态。
4. **升级后复测写入**：在 Easydict 查一个临时生词触发写入，确认 Google Sheet / 网页「词库」出现该词后删除即可（`authEnabled: false` 时旧 11 列链路持续兼容）。

---

## 第三步：合并与上线确认

1. 验收通过后再合并 `feat/v3-persona-popover-easydict` 到 `main` 并推送。
2. 等待 GitHub Pages 构建完成后，打开 https://hongxiang-yang.github.io/my-vocabulary-book/ 刷新确认：
   - **「我的 → 离线应用（PWA）」**显示 **`离线缓存已就绪（hv-shell-v14）`**。
   - 两台设备连接同一后端。第一台完成部分评分，待同步结束后，第二台重新打开，应接续该名单。完成后两台设备的今日小结、忘词数和回顾顺序相同。
   - 离线评分后恢复联网，检查待同步队列清空。重复评分同一词只占一个今日名额。跨日后重新生成名单。
   - 本次同步复用 V2 的 review、patch_meta 与 meta_json，无需更新 Code.gs。开始复习或变更名单时保存 todayPlan，逐词评分记录决定已完成及忘词集合。
   - 卡片背面直接显示简短中文释义，完整译文在下方「详细释义」中展开。
   - 首页和完成页的日期只显示年月日。完成后点「回顾今日」，可以翻卡、前后切换和返回小结。回顾中滑动或按数字键不评分，结束后复习记录、排期和今日进度保持不变。
   - 词库默认按字母顺序排列。测试「最近添加」从新到旧、「下次复习时间」从早到晚，搜索与筛选后顺序仍然正确。
   - 复习时每张新卡自动读词。翻面不重读，点喇叭可重播。若浏览器阻止播放，轻点卡片后再听。iPhone 在 Safari 和主屏幕应用中分别测试「我的 → 音效 → 试听」，应先听到提示音，随后听到 hello。分别检查响铃、静音和后台恢复场景。
   - 左滑“忘了”听到下降音，下滑“模糊”出现橙色提示并听到平音，右滑“记得”听到上升音。评分按钮和数字键使用相同音效。“我的 → 音效”默认开启，关闭后刷新仍静音。
   - 手机和桌面单击正面不翻卡，双击翻面，背面从单词上左右滑动或向下滑动可评分。长按 450 毫秒才查词，按住超过一秒再松手也不应翻卡。触屏接入鼠标后同样检查。
   - 桌面端把鼠标放在例句单词上，按住左键满 1 秒才弹出释义。仅悬停或短按不弹出，提前移出单词取消查词。
   - 复习卡查词弹窗显示音标 + 一句话中文释义 + `+ 加入词库`（带当前例句存为原句，已在词库显示 `已收藏`，0 AI 额度消耗），且不与双击翻卡或三向滑动评分冲突。
   - iPhone Safari 添加到主屏幕后重新冷启动一次，即可同步最新离线缓存。
