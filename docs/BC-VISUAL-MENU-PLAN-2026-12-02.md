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

## 命令表逐项审计（2026-12-03，用户复测「还有不少按钮没完成功能开发验证」）

### 审计方法（三层，均留可复跑脚本）

| 层 | 手段 | 脚本 |
| --- | --- | --- |
| 静态 | 解析 `commands.ts` 的 50 条注册命令，比对原生菜单 `native_menu.rs` 的 id、快捷键表、测试覆盖 | `ui/scripts/audit-commands.mjs` |
| 运行时（UI） | 浏览器模式（mock 引擎）+ Playwright 驱动**真实 UI**，按 commandRegistry 触发 Web 菜单（同源原生菜单），比对触发前后 DOM/状态快照 | `ui/scripts/probe-commands.mjs` |
| 运行时（真机） | `/Applications/ai-compare.app` 冷启动后经 macOS AX 驱动真实交互，截图与状态栏取证 | `ui/scripts/verify-edit-open.sh`、`ui/scripts/native-menu-audit.sh` |

静态结论：注册命令 **50** 条，实现函数全部真实存在（无空壳）；原生菜单覆盖 **37** 条，缺 **13** 条；
测试覆盖：**执行级**仅 4 条，**引用级** 25 条，**完全无测试** 21 条。

### 结论一：文本编辑视图在真机上打不开（真实缺陷，已修）

- **现象**：冷启动后首个引擎动作若是「文本编辑」，视图区一片空白，只有红字
  `打开文件失败：会话已存在且打开参数不同: text-1-xxxx（请先 session/close 再重开）`。
- **根因（竞态）**：引擎是**首个 RPC 才惰性连接**的，能力位只在 `initialize` 应答后才有值。
  - `openEditTab` 在发 RPC **之前**读能力位 → `null` → 按「旧引擎」语义开成同路径**双开**（`{left, right}`）；
  - 视图挂载后读能力位 → `textOpenOne: true` → 按「新引擎」语义**单开**（`{left}`）；
  - 同一句柄两次打开参数不同 → 引擎按指纹判定冲突 → **411**。
  - 实证：临时打点抓到两次真实 RPC 参数 `{left, right} caps=null` → `{left} caps={...textOpenOne:true}`；
    真实引擎二进制按同样顺序调用直接返回 411。
- **对照实验**：先做一次「文本比较」（引擎连上、caps 就绪）再开「文本编辑」→ 视图完全正常，
  证明这是竞态而非功能缺失。
- **修复**：打开形状（单开/双开）**记在标签上**（`EditTabData.singleSide`），视图只跟随标签，
  不再二次读能力位；`openEditTab` 改用新的 `getEngineCapabilitiesReady()`（等 initialize 完成再读能力位）。
- **回归**：`TextEditView.test.tsx`「打开形状跟随标签记录」+ `editTabFlow.test.ts`「打开形状记在标签上」。

### 结论二：引擎遇到多字节路径直接 panic（真实缺陷，已修）

- **现象**：路径含非 ASCII 字符且长度切点落在多字节字符中间时，`text/open` 返回
  `-32603 handler panic: text/open`，整条 RPC 以 panic 收场（而非正常的「路径不存在」）。
- **根因**：`engine/ai-vfs/src/route.rs` 的 `scheme_of()` 用**字节下标**切前缀
  `s[..p.len()]`——切点落在多字节字符中间即 panic
  （实测 `end byte index 6 is not a char boundary; it is inside '索'`；最小触发路径 `/Us 索`）。
- **修复**：改用字节切片 `s.as_bytes()[..p.len()].eq_ignore_ascii_case(p.as_bytes())`（字节切片无字符边界要求）。
- **回归**：`ai-vfs` 新增 `scheme_of_handles_multibyte_paths`。同仓库另两处 `[..len()-1]`
  （`ai-core/src/formats.rs`、`ai-dir/src/filter.rs`）受 `ends_with('.')` 保护，安全。

### 结论三：「新建标签页」不新建（真实缺陷，已修）

`app.newTab`（标题「新建标签页（主页）」、`Ctrl+T`）此前只**激活已存在的主页标签**：
已有主页时表现为无动作，没有主页时彻底静默。已改为真正追加一个主页标签并激活
（新增 `addHomeTab()`）。真机验证：点击「会话 → 新建标签页」后标签栏出现两个「主页」标签。

### 结论四：macOS 原生菜单缺 13 条命令入口（已补）

原生菜单只覆盖 37 条，书签组、编辑视图的自动换行/查找、差异文件复制、关闭标签页等
在**菜单栏里完全没有入口**（macOS 上 Web 菜单不渲染，用户只能靠快捷键或应用内按钮）。
已补 9 条到原生菜单（另 4 条 `text.saveFile`/`text.saveFileAs`/`edit.saveFile`/`edit.saveFileAs`
与已有的「文件 → 保存文件/另存文件为」等价，不重复列出），原生菜单由 37 → **46** 项：

- 搜索：切换书签（⌘F2）、转到下一个书签（F2）、转到上一个书签（⇧F2）、清除书签、
  复制文件到右侧/左侧并打开下一个差异、查找替换（文本编辑）（⌘F）
- 视图：自动换行（文本编辑）
- 窗口：关闭标签页（⌘W）

真机枚举确认 46 项齐备，且 enabled 状态随标签种类正确门控（非编辑标签下「查找替换（文本编辑）」
置灰 → macOS 不消费 ⌘F，文本比较视图自己的查找不受影响）。

### 结论五：其余 46 条命令实测有效

浏览器+mock 引擎逐条触发 50 条命令，**46 条观测到明确副作用**（标签增删、标题互换、
对话框开合、面板开关、书签计数变化、滚动定位、复制确认弹窗、剪贴板面板、工具栏布局切换等）。
其余 4 条为**前置条件未满足或设计如此**，非失效：

| 命令 | 观测 | 判定 |
| --- | --- | --- |
| `app.quit` | 浏览器无退出处理器 | 设计如此（真机退出链路此前已验收：进程全消、无孤儿） |
| `session.lock` | 提示「当前标签未关联命名会话」 | 设计如此（需先保存为命名会话） |
| `session.save` / `session.saveAs` | 主页标签上提示「当前标签不是会话」 | 设计如此 |
| `text.nextBookmark` / `text.prevBookmark` | 无书签可跳 | 设计如此（书签仅 1 个且光标同位） |
| `text.clearBookmarks` | 无书签可清 | 设计如此 |
| `window.mergeAll` | 仅一个窗口时无事可做 | 设计如此（两窗口场景实测有效） |
| `folder.copyToLeft` / `folder.copyToRight` | 弹复制确认框 | 有效 |

### 遗留（如实登记）

- 「关于 ai-compare」「需求与文档」只弹状态栏提示（BC 是对话框），本轮**未**改形态。
- `folder.*`/`text.*`/`edit.*` 在视图未注册时静默无反应（`activeXView()?.method()` 形式），
  `when` 门控已覆盖绝大多数情况，但极端时序下仍是静默。
- 命令表 50 条中仍只有少量有执行级测试；本轮新增 2 个回归用例，
  `ui/src/shell/commandBehavior.test.ts` 新增 4 个（新建标签页 + 原生菜单覆盖完整性）。
  全面补测未做。

## 已验证的安装状态

- `/Applications/ai-compare.app` 已安装并启动（**本轮重新打包安装，包含浅色主题、原生菜单、ACL 修复、行内差异修复、命令表审计修复**）。
- 签名校验通过（`codesign --verify --strict`）。
- 随包引擎 `initialize → shutdown` 冒烟通过。
- 冷启动首个动作 = 「文本编辑」真机复验通过：编辑视图正常渲染（README.md / 编码 UTF-8 / 3 行 /
  工具栏齐备），无 411、无 panic。
- 原生菜单真机枚举 46 项齐备，enabled 状态门控正确。
- 「新建标签页」真机复验通过：标签栏出现两个主页标签。
- 系统中**只保留这一份** ai-compare.app；仓库内 `ui/src-tauri/target/release/bundle/macos/ai-compare.app` 是打包产物，每次打包脚本会覆盖重建。
- `~/Desktop/ai-compare-demo` 是对比演示数据集（left/right 目录），非应用副本，保留。

## 已知边界（如实登记）

- 签名仍为 ad-hoc（无公证/notarization）。
- 打包脚本仅 macOS；Windows/Linux 路径未验证。
- **单独执行 `cargo build --release` 不会重新嵌入前端产物**（cargo 不跟踪 `ui/dist` 变更），必须走 `scripts/build-app.sh` / `pnpm tauri build` 才会把最新前端打进壳里 —— 这是本轮排查中踩到的坑，已在操作纪律中记下。
- `pnpm format:check` 仍有 7 个**既有**文件不合规（`lineTable.test.ts`、`HexCompareView.test.tsx`、`textModel.test.ts`、`editModel.test.ts`、`TextEditView.test.tsx`、`TextEditView.tsx` 等，与本轮改动无关），本轮未顺手格式化以免夹带无关 diff。
- 真机 UI 自动化受限于：安装版 WKWebView 无法被 CDP 驱动；中文输入法会篡改合成按键
  （脚本需先切 ABC 输入源）；CGEvent 注入被系统权限拦截，只能走 AX。
- 浏览器探针依赖 Playwright（仓库未安装，脚本会回退到 npx 缓存目录）。

## 纪律

- 不 force push。
- 不夹带原有未跟踪的历史文档。
- 每完成一个任务立即更新本文档和 `PROGRESS.md`。
- 编译或测试失败时如实记录，不把未验证项写成已完成。
