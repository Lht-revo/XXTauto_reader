# AutoReader PDF 自动阅读（Manifest V3 · 跨浏览器）

检测课程章节里的 **PDF** 阅读任务点并自动逐页阅读，翻页与停留时间均**模拟真人阅读**：点击/滚轮翻页 + 随机停留。**一个章节里有多个 PDF 时，只会运行一个面板、同一时刻只读一个 PDF，读完自动切换到下一个；整章读完即结束。** 只做阅读，不含视频/答题。

## 支持浏览器

| 浏览器 | 内核 | 加载方式 | 状态 |
|--------|------|----------|------|
| Chrome | Chromium | `chrome://extensions` → 加载已解压的扩展程序 | 支持 |
| Edge | Chromium | `edge://extensions` → 加载已解压的扩展程序 | 支持 |
| QQ 浏览器 | Chromium | 扩展管理页 → 加载已解压的扩展程序 | 支持（需较新内核版本） |
| Firefox | Gecko | `about:debugging` → 此 Firefox → 临时载入附加组件 | 支持（见下方说明） |

> 注意：Firefox 用「临时载入」方式安装的扩展在**重启浏览器后会失效**，需重新载入。这是 Firefox 对未签名扩展的限制，与扩展本身无关。如需常驻，需签名后在 AMO 发布或自行配置签名。

## 安装

**Chrome / Edge / QQ 浏览器**

1. 地址栏输入 `chrome://extensions`（Edge 为 `edge://extensions`，QQ 浏览器在扩展管理入口）。
2. 打开右上角「开发者模式」。
3. 点「加载已解压的扩展程序」，选择 `chaoxing-auto-reader` 文件夹。
4. 打开学习通课程章节页面即可（首次安装或替换旧版后建议刷新一次页面）。

**Firefox**

1. 地址栏输入 `about:debugging#/runtime/this-firefox`。
2. 点「临时载入附加组件」，选择 `chaoxing-auto-reader/manifest.json`。
3. 打开学习通课程章节页面即可。

## 版本更新与发布（GitHub）

插件内置版本检测：打开工具栏面板时比对远端 `version.json`，有新版本会在面板顶部显示「可更新」，点「下载更新」直接把更新包存到下载目录。

### 首次部署（只做一次）

1. 把 `background.js` 顶部的 `AR_REPO` 改成你的仓库，如 `zhangsan/chaoxing-auto-reader`。
2. `version.json` 的 `page` / `downloads` 指向同一仓库（跑一次 `release.ps1` 会自动改写）。
3. 建仓并推送：`git init -b main` → `git add -A` → `git commit -m init` → `gh repo create chaoxing-auto-reader --public --source=. --push`。

检测并发走三路镜像（`raw.githubusercontent.com` / `cdn.jsdelivr.net` / `gcore.jsdelivr.net`），取版本号最大的结果，国内网络也可用。

### 发新版本（每次）

```powershell
# 1. 先把 manifest.json 的 version 递增（如 2.6.0 -> 2.6.1）
powershell -ExecutionPolicy Bypass -File .\release.ps1 -Notes "本次更新说明"
```

脚本依次完成：同步 `version.json` 的 version/date/notes/链接 → 打包 `dist/chaoxing-auto-reader.zip`（`manifest.json` 在 zip 根目录）→ `git commit` + `tag` + `push` → 发布 Release 并上传资产。

发布分支有两套实现：装了 `gh` CLI 用 `gh release create`；没装就用 `git credential fill` 读本机缓存的 GitHub 凭据直接调 REST API（同 tag 的 Release 会复用，同名旧资产先删再传，可安全重跑）。两条路都不可用时才回退为打印网页操作步骤。

**改压缩包名**：只改 `release.ps1` 顶部的 `$zipName` 一行，`version.json` 的 `downloads` 地址与 Release 资产名会跟着变；改完提交推送即可。已有 Release 里的旧附件名不会自动改，需要在 GitHub 网页上删掉旧附件再传新名字的包。

用户侧更新：打开面板 → 顶部「可更新」→ 下载更新 → 解压覆盖插件文件夹 → 扩展管理页点「重新加载」。

### 说明与限制

- 版本比较只看 `version`，`version.json` 必须与 `manifest.json` 一致；文件必须是 UTF-8 **无 BOM**（`release.ps1` 已处理），否则 `JSON.parse` 会失败。
- 未上架商店的扩展没有静默升级通道，下载后必须手动覆盖 + 重新加载。
- 检查时机：安装/升级时一次，之后每 6 小时一次（`chrome.alarms`），打开面板时若缓存超过 6 小时会补查。
- 图标角标出现 `NEW` 表示有可用更新。

## v2.5.0 改造

### 1. 同时支持图片型与文本型 PDF

学习通多数 PDF 是预渲染的图片序列，但扩展也支持 PDF.js 渲染的**文本型 PDF**：

- **文本型 PDF**：`PDF_PAGE_SELECTORS` 识别 PDF.js 的 `.pdfViewer .page`、`.page[data-page-number]`、`div[data-page-number]` 等页容器；页内容可以是渲染 `canvas`、`textLayer`（文字选择层）或带 `data-page-number` 的空容器（懒渲染时尚未生成 canvas）。多个独立 `<canvas>` 也作为兜底页列表。
- **图片型 PDF**：`IMAGE_PAGE_SELECTORS` 兼容预渲染 PNG 序列（`li[id^="anchor"]`、`#imgBox`、`clksdk.com` 图片域名）。
- 注意：`.textLayer` 仅作为「阅读器特征」用于识别（`READER_HINTS`），不会成为搜索根节点；`collectPages()` 会跳过它，避免把文字层当页。
- 检测要求命中阅读器容器特征 `READER_HINTS` 或至少 2 页，避免把目录大纲误判为任务点。

### 2. 随机停留时间（函数生成偏移）

- 每页实际停留 = **基准 `interval` + 函数生成的随机偏移**，偏移由 `randomOffset()` 返回 `[1000, 5000]` 毫秒的整数，最小停留 200ms。
- 默认基准 1500ms → 每页在 2500~6500ms 之间随机。
- 偏移**不再由面板配置**，也不写入 storage；工具栏只保留「每页停留(ms)」基准值。
- 通过 `setTimeout` 递归替代原来的 `setInterval`，**每翻一页重新抽取**停留时长，避免机械的固定节奏。

### 3. 仿真翻页（模仿真人）

翻页方式固定为 **auto**，不在面板暴露：优先点击阅读器「下一页」按钮；找不到按钮时回退滚轮模式。

| 方式 | 行为 |
|------|------|
| 点击（优先） | 查找并 `.click()` 阅读器的下一页按钮（含中文「下一页」文本匹配） |
| 滚轮（回退） | 主世界脚本 `page.js` 派发真实 `wheel` 事件 + `scrollIntoView({behavior:'smooth'})`，模拟人手滚轮滚动 |

关键点：`wheel` 事件必须在**主世界（MAIN world）**派发才能被页面阅读器自身绑定的滚轮监听器捕获；内容脚本运行在隔离世界，因此通过 `window.postMessage({__ar:'AR_TURN', ...})` 把指令转交给 `page.js`。

### 4. 移除循环功能 + 跨浏览器适配

- **循环功能已彻底移除**：面板与工具栏的循环开关、相关状态字段与后台循环分支全部删除。整章所有 PDF 读完后即结束（面板显示「已完成」），不再自动重头。
- **跨浏览器适配**：新增 API 兼容层与 manifest 双后台声明，一套代码支持四款浏览器（见「支持浏览器」）。

## 多 PDF 串行阅读（核心机制）

一个章节页面里常有多个 PDF（各自位于独立的 `iframe`）。采用**集中调度**：

- 顶层帧只提供**唯一面板**和全局计时，不检测、不翻页。
- 每个 PDF 的 iframe 帧检测到任务点后向后台注册，进入队列。
- 后台同一时刻只激活**一个** iframe 逐页阅读；读完该 PDF 后自动停掉它、激活队列里的下一个。
- 面板进度行在多个 PDF 时显示「第 X 轮 · 第 m/n 个」，明确当前正在读第几个 PDF。
- 整章所有 PDF 读完后停止翻页，面板显示「已完成」，计时继续，直到手动操作或终止。

无论页面里有几个 PDF，页面上都只会出现**一个**面板。

## 阅读窗口内的面板

- **拖动**：按住标题栏（⠿ 或标题区域）可拖到任意位置；点右侧「−」折叠为「+」。
- **常驻信息**：
  - 状态徽标：阅读中 / 已完成
  - 第 X / N 页 + 进度条 + 第几轮（多 PDF 时附「第 m/n 个」）
  - **已阅读时长**：从启动阅读开始计时，直到点「终止」为止；**从头开始、切换 PDF 都不清零**，持续累加。
- **按钮**：
  - **从头开始**：当前 PDF 回到第 1 页重新读，已阅读时长不清零。
  - **终止**：退出插件运行——停止所有帧的翻页、停止计时、隐藏面板，并同步关闭工具栏开关。

## 工具栏面板

- 顶部开关：启动 / **终止自动阅读（退出插件）**，全局状态持久化，刷新后按此恢复。
- **每页停留(ms)**：基准时长；实际停留还会叠加 1~5 秒的函数随机偏移。
- 恢复默认配置。
- 翻页方式、随机偏移均不再在面板显示，由代码内部处理（见「v2.5.0 改造」）。

## 关于最小化浏览器 / 后台运行

浏览器会对最小化或切到后台的标签页做定时器限流（严重时可降到每分钟一次），这是浏览器的强制策略，扩展无法可靠绕过。因此本版采取：

- 面板内常驻提示条：当检测到页面不可见（最小化或切换标签）时，显示「浏览器已最小化或切换标签……请保持窗口在前台」。
- 工具栏面板底部同样写明该提示。

**如需保持稳定阅读速度，请勿最小化窗口、也不要切到其他标签页。**

## 工作机制与消息协议

```
顶层帧(frameId=0) : 唯一面板 + 全局计时（不检测、不翻页）
PDF iframe 帧     : 检测 PDF → 仿真翻页 → PROGRESS / FRAME_DONE
background        : 按 frameId 维护队列，只 ACTIVATE 一个帧，读完自动切换
page.js(MAIN)     : 上报请求观察 + 接收 AR_TURN 派发真实 wheel 事件
```

| 方向 | 消息 | 作用 |
|------|------|------|
| iframe → 后台 | `FRAME_READY` | 检测到 PDF，注册入队（携带页数） |
| 后台 → iframe | `ACTIVATE` / `DEACTIVATE` | 开始/停止该帧翻页 |
| iframe → 后台 | `PROGRESS` / `FRAME_DONE` | 上报当前页 / 该 PDF 读完 |
| 后台 → 顶层 | `STATE` | 驱动唯一面板的进度与状态 |
| 顶层 → 后台 | `CMD_RESTART` / `EXIT` | 从头开始 / 终止 |
| 内容脚本 → page.js | `AR_TURN`(wheel) | 主世界派发仿真滚轮事件 |

## 文件结构

| 文件 | 作用 |
|------|------|
| `manifest.json` | 清单：跨浏览器后台声明、`all_frames`、`<all_urls>` 权限、内容脚本注册 |
| `content.js` | 顶层 UI 与计时 + iframe 的 PDF 检测、随机停留、仿真翻页 |
| `page.js` | 主世界探针：观察上报请求 + 派发仿真 wheel 事件 |
| `popup.html/js` | 工具栏面板：启停、每页停留基准、恢复默认 |
| `background.js` | 集中调度器：PDF 队列、帧激活与切换、全局启停、版本检查与更新下载 |
| `content.css` | 阅读窗口内面板样式（可拖动、终止按钮、后台提示条） |
| `version.json` | 远端版本清单：最新版本号、更新说明、发布页与下载地址（放仓库根目录，不进安装包） |
| `release.ps1` | 发布脚本：同步版本清单、打包、打 tag、推 Release |

## 已知限制

- 学习通页面结构与上报接口随版本变化；PDF 结构差异较大时，可能需要校准 `content.js` 顶部的 `PDF_PAGE_SELECTORS` / `IMAGE_PAGE_SELECTORS` 与 `READER_HINTS`。
- 「点击下一页」依赖按钮的选择器/文案；若阅读器是自绘画布且无标准按钮，会自动回退到滚轮模式。
- 滚轮事件为主世界派发，可被阅读器的 wheel 监听器捕获；若阅读器只响应原生 trusted 事件，则依赖 `scrollIntoView(smooth)` 触发的 scroll 计算完成判定。
- 图片/PDF 页多为懒加载，扩展每页重新采集页列表以对齐真实页数，并在结束后等待若干周期再判定完成。
- 多个 PDF 的注册顺序取决于各 iframe 完成检测的先后；若与页面视觉顺序不一致，通常不影响阅读完整性。
- 后台标签页会被浏览器限流，故无法保证最小化后仍按原速度阅读，请以面板提示为准。
- Firefox 临时载入的扩展重启浏览器后失效，需重新载入。
- 阅读完成由平台自身逻辑上报；本扩展只模拟逐页浏览行为，不伪造接口请求。
- 使用自动化可能违反课程平台规则，请自行评估。
