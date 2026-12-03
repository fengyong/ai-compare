# BC 视觉与原生菜单修正计划（2026-12-02）

## 用户反馈与目标

用户反馈：

- ai-compare 色调与 Beyond Compare 不一致。
- 菜单比 Beyond Compare 更凌乱、更丑。
- 询问是否因为不是原生 Swift 实现。

已确认结论：**不是 Swift 与 Tauri 的语言差异导致**。当前问题主要来自默认深色自定义配色、Web 仿菜单、命令过滤不足和控件样式不统一。Tauri WebView 可以做出接近 BC 的浅色原生风格；macOS 菜单应使用 Tauri 原生菜单，而不是在 WebView 内再画一套。

本轮目标：

1. 默认色调改为 BC 截图所示的浅色原生风格。
2. macOS 使用系统原生菜单，隐藏 Web 仿菜单，避免双重菜单。
3. Web 菜单只显示当前视图可用命令，减少禁用项和视觉噪声。
4. 工具栏默认紧凑，减少文字按钮堆积。
5. 重新测试、打包、安装到 `/Applications/ai-compare.app`。

## 任务分解

### 任务 5：修正默认配色为 BC 浅色风格

状态：**已完成（编译、测试、浏览器截图、逐视图深色扫描均通过）。**

已写入：

- `ui/src/theme/palette.ts`
  - 新增 `lightTokens`。
  - `applyTheme` 默认使用 `lightTokens`。
- `ui/src/theme/global.css`
  - `:root` 增加 BC 浅色默认变量。
  - 增加旧变量名到 `--aic-*` 的兼容映射，避免表格/合并视图回退深色硬编码。
  - 按钮、菜单、工具栏改为浅色原生风格。
  - 隐藏 Web 菜单右侧提示文案。
- `ui/src/views/text-compare/cmDecorations.ts`
  - CodeMirror 主题从 `dark: true` 改为 `dark: false`。
  - 选区颜色改为 macOS 蓝色浅底。
  - 语法高亮改为浅色主题配色。

本轮补修的三个残留深色回退（浏览器逐视图扫描 + 变量比对发现）：

1. **`--aic-status-unscanned` 未定义**：CSS 里 12 处引用的是 `--aic-status-unscanned`，而 palette 实际设置的是 `--aic-st-unscanned` —— 「未扫描」橙色状态色从来没有真正生效过（`color` 退化为继承、`background` 退化为透明）。已统一为 `--aic-st-unscanned`。
2. **`--editor-bg` 未映射**：`.aic-m3-output-text`（三向合并输出）与 `.aic-rpt-preview pre`（报告预览）用的是 `var(--editor-bg, #1e2126)`，而 `:root` 兼容映射漏了 `--editor-bg`，于是**合并视图与报告预览一直渲染成深色**。已在兼容映射中补 `--editor-bg` / `--editor-text`。
3. **图片比较画布硬编码 `#1a1a1a`**：改为 `var(--aic-bg-panel)`，跟随主题。

另修一个更隐蔽的问题：**canvas 的 `fillStyle` / `strokeStyle` 不解析 CSS 变量**（实测 `ctx.fillStyle = 'var(--x)'` 赋值被静默忽略、保留上一次取值）。概览条（`OverviewBar.tsx`）原本直接写 `ctx.fillStyle = 'var(--aic-editor-bg)'` 与 `OVERVIEW_COLORS`（同样是 `var(--x)` 字符串），**整条色带其实一直是纯黑的**。已新增 `ui/src/lib/cssColor.ts` 的 `resolveCssColor()`，先取计算值再赋给 canvas；视口矩形改用强调色（浅色/深色主题都可见）。像素采样验证：红差异段 `#ff3b30`、强调蓝 `#0a84ff`、白底 `#ffffff`、折叠暗区均正确，无纯黑。

### 任务 6：改用 macOS 原生菜单并清理 Web 菜单

状态：**已完成。**

- `ui/src-tauri/src/native_menu.rs`
  - 原生菜单构建（程序/会话/文件/编辑/操作/搜索/视图/工具/窗口/帮助）。
  - 菜单项状态保存。
  - `native_menu_set_enabled` 命令。
  - `native-menu-event` 事件转发。
- `ui/src-tauri/src/lib.rs`
  - 注册 `native_menu` 模块；`setup` 中构建并设置原生菜单；注册 `on_menu_event`；`native_menu_set_enabled` 加入 IPC handler。
- `ui/src/shell/commands.ts`
  - 新增 `app.quit`、`app.docs`；新增统一 `file.save` / `file.saveAs`（供原生菜单按文本/编辑视图分流）。
- `ui/src/lib/env.ts`
  - 新增 `isMacTauriRuntime()`。
- `ui/src/shell/MenuBar.tsx`
  - macOS Tauri 环境返回 `null`（不再渲染 Web 仿菜单）。
  - Web 菜单过滤禁用项：只显示当前视图可用命令，空分组整体隐藏。
- `ui/src/shell/AppShell.tsx`
  - 监听 `native-menu-event` 并执行命令；标签/窗口变化时调用 `native_menu_set_enabled` 同步启用状态。
  - 监听注册补 `.catch()`：注册失败必须可见（此前是无声失败，菜单点了毫无反应也无任何线索）。
- `ui/src/shell/menuModel.ts` / `sliceSessionUi.ts`
  - 工具栏收藏项收敛；`toolbarLayout` 默认 `compact`。

**「退出 ai-compare」点了没反应 —— 根因与修复**

排查路径（逐步排除，全部有运行时证据）：

1. Rust 侧探针确认 `on_menu_event` **确实触发**，`app.emit("native-menu-event", id)` 确实发出；
2. 前端探针确认监听器**注册成功**（`NM:listening`）、事件**确实到达**（`NM:evt=app.quit def=ok`）、命令**确实找到**；
3. 顺着执行链打到 `requestAppExit()` → `exitHandler` → `getCurrentWindow().destroy()`，**报错**：
   `Command plugin:window|destroy not allowed by ACL`。

**根因**：Tauri v2 的 ACL 默认不放行窗口销毁命令，而 `ui/src-tauri/capabilities/default.json` 只声明了 `core:event:default`。后果比「菜单失效」更严重 —— **当前版本根本无法关闭窗口**（原生关闭按钮也会被关闭守卫 `preventDefault` 拦下后再撞同一堵墙）。

修复：在 capabilities 中补 `core:window:allow-destroy` 与 `core:window:allow-close`。修复后「退出 ai-compare」可正常退出应用，引擎子进程随之被回收（无孤儿进程）。

### 任务 7：验证视觉修正并重新安装

状态：**已完成。**

验收项与结果：

| 验收项 | 结果 |
| --- | --- |
| UI 测试、lint、构建通过 | ✅ 89 文件 / 896 测试；lint 干净；build 通过 |
| Rust 编译通过 | ✅ `cargo test --workspace` 全绿（含 ai-core 291 项） |
| 浏览器截图检查通过 | ✅ 首页/文本比较/目录比较/表格/Hex/合并逐视图检查 |
| 逐视图深色背景扫描 | ✅ 表格、Hex、合并三个视图均为 0 处深色残留 |
| 桌面 `.app` 打包成功 | ✅ `scripts/build-app.sh` |
| `codesign --verify --strict` 通过 | ✅ `valid on disk` + `satisfies its Designated Requirement` |
| 安装到 `/Applications/ai-compare.app` | ✅ 旧包已备份后覆盖 |
| 应用与随包引擎进程正常 | ✅ 引擎 RPC `initialize` 返回完整能力后干净退出 |
| macOS 原生菜单可见 | ✅ Apple / ai-compare / 会话 / 文件 / 编辑 / 操作 / 搜索 / 视图 / 工具 / 窗口 / 帮助 |
| WebView 内不出现第二套菜单 | ✅ `isMacTauriRuntime()` 判定为真，Web 菜单返回 `null` |
| 「退出 ai-compare」可用 | ✅ 退出后应用与引擎进程均消失 |

## 本轮追加修复（用户复测后追加）

### 「开始比较」按钮悬停时文字变白、看不见

根因：全局 `button:hover:not(:disabled)`（特异性 0,2,1）比 `button.primary`（0,1,1）更高，会把主按钮的蓝底换成浅灰底，而 `color: #fff` 仍保留 —— 悬停时变成**浅底白字**。全站共 10+ 处主按钮（开始比较/应用/确定/保存…）都受影响。

修复：补 `button.primary:hover:not(:disabled)` / `:active` / `:disabled` 规则，把蓝底带回来，只用 `filter: brightness()` 做轻微深浅区分（跟随主题强调色）。

**同类问题排查**：全量扫描所有给 `button` 系选择器设置 `background` 的规则，确认只有 `button.primary` 存在「浅色 hover 底 + 浅色文字」的组合；其余（`.aic-ctxmenu button`、`.aic-settings-nav button`、`.aic-window-strip button`、`.aic-line-details-head button`、`.aic-toolbar button`）要么自带更高特异性的 hover 规则，要么文字色本就与浅底兼容。

### 设置对话框凌乱、右侧预览栏与表单文字重叠

根因：`.aic-modal` 在 `global.css` 里有**两套定义** —— 1097 行的通用弹层（`max-width: 900px`）与 1948 行的「占位对话框」（`width: min(480px, 90vw)`）。后者位置更靠后、特异性相同，把通用规则整个覆盖掉：设置对话框被压成 480px → 三栏里表单栏被 flex 压到 **50px**（内容 492px）→ 标签被挤成竖排、溢出压到预览栏上。

修复：

- 合并为唯一一套 `.aic-modal` / `.aic-modal-mask` 定义（并把遮罩 z-index 恢复为 900，避免被剪贴板面板等遮住）。
- 设置对话框用更高特异性 `.aic-modal.aic-settings { width: min(960px, 94vw) }`。
- `.aic-settings-form` 给 `min-width: 340px`（此前 `min-width: 0` 让它能被压成 0）。
- `.aic-field label` 由固定 `width: 200px; flex: none` 改为 `flex: 0 1 210px; min-width: 0`，长标签正常换行。
- 实测：弹层 960px、表单栏 516px、内容 `scrollWidth == clientWidth`（无横向溢出）。

### 目录比较工具栏左右路径文字互相压叠

根因：`BasePathBar` 的路径段按钮没有 `overflow: hidden` / `text-overflow: ellipsis`，父级被 flex 压缩后文字直接溢出到另一侧路径上。

修复：路径段按钮加省略号截断，两侧 `flex: '1 1 0'` 均分剩余宽度。

### 文本比较行内差异粒度不对（用户截图）

用户反馈：第一个差异不该包含 `1` / `2` 后面的逗号；第二个差异错误地把 `diff` 也圈了进去；行详细信息面板里的整行对齐却是准的。

**是底层引擎的问题**，且是与前端不一致导致的：

- 前端兜底实现 `ui/src/lib/inlineDiffCore.ts` 的分词是 `/\s+|[A-Za-z0-9_]+|./g`（空白串 / 单词 / **单个标点**），粒度本就正确；
- 引擎 `engine/ai-core/src/inline.rs` 的 `tokenize()` 却按「空白 / 非空白」交替切分 —— `1,` 整体是一个 token，`["diff"]` 整体是一个 token。于是 `1,` vs `2,` 的差异区间把逗号一起圈住；`["diff"]` vs `["diff", "merge"]` 则把公共的 `diff` 一起标红。

修复：引擎分词改为与前端同口径（空白串 / ASCII 单词 / **单个标点**；非 ASCII 字符按单字符处理，CJK 因此能逐字定位）。

RPC 端到端复测（`text/open` → `text/sections` → `text/inlineDiff`）：

```
左2:   "version": 1,          右2:   "version": 2,
   equal    left='  "version": ' right='  "version": '
   replace  left='1' right='2'      ← 只标数字
   equal    left=',' right=','

左3:   "features": ["diff"]   右3:   "features": ["diff", "merge"]
   equal    left='  "features": ["diff"' right='  "features": ["diff"'
   insert   left=None right=', "merge"'   ← 只标新增片段
   equal    left=']' right=']'
```

新增回归测试 `punctuation_is_separate_token` / `common_prefix_not_marked_in_list_item`；`unicode_char_indices` 与 `unicode_lines_and_inline` 的断言按新的更细粒度更新（emoji 与 CJK 现在只替换差异字符本身）。

## 已验证的安装状态

- `/Applications/ai-compare.app` 已安装并启动（**本轮重新打包安装，包含浅色主题、原生菜单、ACL 修复、行内差异修复**）。
- 签名校验通过。
- 随包引擎 `initialize → shutdown` 冒烟通过。
- 系统中**只保留这一份** ai-compare.app（旧版备份 `/tmp/ai-compare.app.prev-20261203-113034` 已删除）；仓库内 `ui/src-tauri/target/release/bundle/macos/ai-compare.app` 是打包产物，每次打包脚本会覆盖重建。
- `~/Desktop/ai-compare-demo` 是对比演示数据集（left/right 目录），非应用副本，保留。

## 已知边界（如实登记）

- 签名仍为 ad-hoc（无公证/notarization）。
- 打包脚本仅 macOS；Windows/Linux 路径未验证。
- **单独执行 `cargo build --release` 不会重新嵌入前端产物**（cargo 不跟踪 `ui/dist` 变更），必须走 `scripts/build-app.sh` / `pnpm tauri build` 才会把最新前端打进壳里 —— 这是本轮排查中踩到的坑，已在操作纪律中记下。
- `pnpm format:check` 仍有 7 个**既有**文件不合规（`lineTable.test.ts`、`HexCompareView.test.tsx`、`textModel.test.ts`、`editModel.test.ts`、`TextEditView.test.tsx`、`TextEditView.tsx` 等，与本轮改动无关），本轮未顺手格式化以免夹带无关 diff。

## 纪律

- 不 force push。
- 不夹带原有未跟踪的历史文档。
- 每完成一个任务立即更新本文档和 `PROGRESS.md`。
- 编译或测试失败时如实记录，不把未验证项写成已完成。
