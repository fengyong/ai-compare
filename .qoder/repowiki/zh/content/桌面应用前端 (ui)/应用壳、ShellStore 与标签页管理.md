# 应用壳、ShellStore 与标签页管理

<cite>
**本文档引用的文件**
- [main.tsx](file://ui/src/main.tsx)
- [AppShell.tsx](file://ui/src/shell/AppShell.tsx)
- [TabBar.tsx](file://ui/src/shell/TabBar.tsx)
- [sliceWindowsTabs.ts](file://ui/src/shell/sliceWindowsTabs.ts)
- [sliceSessionUi.ts](file://ui/src/shell/sliceSessionUi.ts)
- [shellState.ts](file://ui/src/shell/shellState.ts)
- [store.ts](file://ui/src/shell/store.ts)
- [nativeExit.ts](file://ui/src/shell/nativeExit.ts)
- [closeGuard.ts](file://ui/src/shell/closeGuard.ts)
- [commands.ts](file://ui/src/shell/commands.ts)
- [service.ts](file://ui/src/session/service.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考虑](#性能考虑)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录：新增一个「打开新标签页」的完整示例](#附录新增一个打开新标签页的完整示例)

## 简介

本模块是桌面差异工具的前端外壳。它把 React 应用挂载到页面根节点，初始化全局样式，并通过 Zustand store 统一维护窗口、标签页、会话与 UI 对话框状态。对外暴露 `AppShell`、`useShell`、`ShellStore`、`WindowState`、`Tab`、`TabsSlice`、`WindowsSlice` 等术语，对内通过多个 Zustand slice（窗口 / 标签 / 会话 / UI）拆分职责。

文档面向两类读者：

- 非深度开发者：可以据此理解应用启动、引擎横幅提示、标签拖出、多窗口合并与退出保护等行为。
- 前端开发者：可以据此定位 store、命令、快捷键、原生菜单与关闭守卫的协作点，以及新增 Tab 类型所需的修改范围。

## 项目结构

前端入口位于 `ui/src/main.tsx`，它只做四件事：引入 StrictMode、加载全局 CSS、创建根节点、挂载 `AppShell`。所有业务装配都发生在 `AppShell` 及其依赖的 shell 层中。

```mermaid
flowchart TD
  Entry["main.tsx<br/>React 根入口"] --> AppShellNode["AppShell<br/>应用壳装配"]
  AppShellNode --> EngineNotice["引擎横幅状态机"]
  AppShellNode --> MenuSync["macOS 原生菜单监听与 enabled 同步"]
  AppShellNode --> ShortcutEngine["快捷键引擎 attach/detach"]
  AppShellNode --> NoticeSink["notice 出口"]
  AppShellNode --> TabRouting["按 activeTab.kind 渲染视图"]
  AppShellNode --> ExitGuard["原生退出守卫 attachNativeExitGuard"]
  AppShellNode --> SessionInit["sessionService.init<br/>sessions/state.json 加载"]
  StoreNode["store.ts<br/>useShell"] --> WindowsTabs["sliceWindowsTabs.ts"]
  StoreNode --> SessionUi["sliceSessionUi.ts"]
  WindowsTabs --> StateTypes["shellState.ts<br/>Window / Tab / TabsSlice / WindowsSlice"]
```

**图示来源**
- [main.tsx:1-10](file://ui/src/main.tsx#L1-L10)
- [AppShell.tsx:1-200](file://ui/src/shell/AppShell.tsx#L1-L200)
- [store.ts:1-54](file://ui/src/shell/store.ts#L1-L54)
- [sliceWindowsTabs.ts:1-60](file://ui/src/shell/sliceWindowsTabs.ts#L1-L60)

**章节来源**
- [main.tsx:1-10](file://ui/src/main.tsx#L1-L10)
- [store.ts:1-54](file://ui/src/shell/store.ts#L1-L54)

## 核心组件

### 应用入口：main.tsx

`main.tsx` 负责最小化的 DOM 装配：

1. 从 React 导入 `StrictMode`。
2. 从 `react-dom/client` 导入 `createRoot`。
3. 导入 `./shell/AppShell`。
4. 导入 `./theme/global.css`，使全局主题、布局与标签栏样式在运行时生效。
5. 调用 `createRoot(document.getElementById('root')!)`，并在返回的根节点上渲染 `<StrictMode><AppShell /></StrictMode>`。

严格模式会在开发阶段触发两次执行和额外校验，有助于提前发现副作用问题；生产态仍保留该包裹。

**章节来源**
- [main.tsx:1-10](file://ui/src/main.tsx#L1-L10)

### AppShell 的职责清单

`AppShell.tsx` 是应用壳的实际装配点，其职责可分为启动期、交互期与卸载期三类。

| 职责 | 位置与行为 |
|---|---|
| 读取活动窗口 | 使用 `activeWindowSelector` 获取当前窗口 |
| 订阅窗口集合与活动窗口 | 分别订阅 `st.windows`、`st.activeWindowId` |
| 通知入口 | 读取 `notice` 并提供 `setNotice` |
| 设置对话框状态 | 读取 `settingsDialog` |
| 窗口级动作 | 取 `activateWindow`、`mergeAllWindows`、`openNewWindow`、`rebindSession` |
| 引擎横幅订阅 | 初始化为 `getEngineState`，后续通过 `subscribeEngineState` 刷新本地 `engineState` |
| 会话服务初始化 | 调用 `sessionService.init()`，把恢复报告转换为 `initNotice` |
| 原生退出守卫 | 在 effect 中调用 `attachNativeExitGuard()` |
| 重连与恢复事件 | 订阅引擎状态和 `subscribeResync`，`replay` 时调用 `rebindSession` |
| macOS 原生菜单监听 | 动态导入 `@tauri-apps/api/event`，监听 `native-menu-event` |
| macOS 菜单 enabled 同步 | 计算所有已注册命令的 `commandEnabled` 结果，去重后调用 `native_menu_set_enabled` |
| notice 出口与快捷键引擎 | 注册 `setNoticeSink`，构造 `createViewCtx`，创建并 `attach` 快捷键引擎，退出处 `detach` |
| 视图路由 | 根据 `activeTab.kind` 渲染 Home、Folder、Text、Edit、Sync、Merge、Picture、Table、Hex、Merge3 视图 |
| 窗口切换条 | 多窗口时渲染切换按钮、新建窗口与合并全部 |
| 状态栏 | 显示引擎指示、报告入口、notice 与活动标签标题 |
| 对话框宿主 | 放置设置对话框、关闭确认、另存、提示、确认及剪贴板历史、报告对话框 |
| 标签拖出 | 在根 `div` 的 `onDragOver` 与 `onDrop` 内识别 `application/x-aic-tab` MIME 并调用 `detachTab` |

引擎横幅状态由 `engineState.status` 与 `engineState.phase` 共同决定：

| 横幅语义 | 判断条件 |
|---|---|
| 正常 | `engineState.status` 不是 `degraded`，且不存在重连或恢复中的 phase |
| 重连中 | `phase === 'reconnecting'` 且 `status !== 'degraded'` |
| 恢复会话 | `phase === 'resyncing'` |
| 失败 | `status === 'degraded'`，并使用 `failed` 或通用标题 |
| 演示模式 | `status === 'mock'` |

`AppShell` 对 `windowCount → 空` 本身不主动重建主窗口；窗体数保证主要由 `bootstrapShell` 和 `closeWindow` 保证。

**章节来源**
- [AppShell.tsx:1-200](file://ui/src/shell/AppShell.tsx#L1-L200)
- [AppShell.tsx:201-355](file://ui/src/shell/AppShell.tsx#L201-L355)

### ShellStore：Zustand 分片设计

`store.ts` 导出以下内容：

- 重新导出 `ShellStore`、`Tab`、`WindowState`、`SessionLink`、`SettingsDialogState` 类型。
- 导出 `nextTabId`。
- 定义 `activeWindowSelector(st)`：先按 `activeWindowId` 查找活动窗口，找不到则回退到 `windows[0]`。
- 组合 create store，依次展开 `createWindowsSlice`、`createTabsSlice`、`createSessionSlice`、`createUiSlice`。
- 定义 `bootstrapShell()`：若 `windows` 为空，则以 `makeWindow('w-1-main', true)` 建立含 home 标签的主窗口并把 `activeWindowId` 设为 `'w-1-main'`。
- 模块加载即调用 `bootstrapShell()`，同时导出 `resetShellForTest()` 用于测试隔离。

`activeWindowSelector` 是当前消费方读取活动窗口的标准选择器：旧接口仍可用 `shellStore`，但推荐显式通过 `activeWindowSelector` 避免隐式假设。

四个 slice 的分片约定如下：

| Slice | 职责 | 所在文件 |
|---|---|---|
| WindowsSlice | `windows`、`activeWindowId`、`openNewWindow`、`activateWindow`、`detachTab`、`mergeAllWindows`、`closeWindow`、`windowCount` | `sliceWindowsTabs.ts` |
| TabsSlice | `openFolderTab`、`openTextTab`、`openEditTab`、`openMerge3Tab`、`openHexTab`、`openFolderSyncTab`、`openPictureTab`、`openTableTab`、`openFolderMergeTab`、`closeTab`、`closeOthers`、`reorderTab`、`togglePin`、`addHomeTab` 等 | `sliceWindowsTabs.ts` |
| SessionSlice | `saveSessionForTab`、`saveAsForTab`、`resolveSaveAs`、`toggleLockCurrent`、`renameSessionPrompt`、`openSavedSession` 及关闭相关字段 | `sliceSessionUi.ts` |
| UI Slice | `notice`、`closeGuard`、`pendingClose`、`exitHandler`、`saveAsPrompt`、`setNotice`、`requestAppExit` 等 | `sliceSessionUi.ts` |

注意：文档目标提到的 `sliceSessionsUi.ts` 在当前仓库实现为 `sliceSessionUi.ts`，请以其实际文件名进行定位。

**章节来源**
- [store.ts:1-54](file://ui/src/shell/store.ts#L1-L54)
- [sliceWindowsTabs.ts:1-60](file://ui/src/shell/sliceWindowsTabs.ts#L1-L60)
- [sliceSessionUi.ts:1-60](file://ui/src/shell/sliceSessionUi.ts#L1-L60)
- [shellState.ts:160-210](file://ui/src/shell/shellState.ts#L160-L210)

### Tab 模型

`Tab` 是一个共用联合结构：固定元数据在前，每类 kind 的数据以可空分支挂接。

| 字段 | 含义 | 适用场景 |
|---|---|---|
| `id` | 标签唯一标识 | 全选、路由、drag-data、命令上下文 |
| `kind` | `'home' \| 'folder' \| 'text' \| 'edit' \| 'sync' \| 'merge' \| 'merge3' \| 'picture' \| 'table' \| 'hex'` | 渲染分支与视图路由 |
| `title` | 标签显示名 | 标题栏、窗口标题、切换条 |
| `pinned` | 固定标签 | 右键菜单“固定” |
| `closing` | 正在关闭 | 视图同步进入只读 |
| `dirty` | 命名会话未保存 | 关闭提示与脏标记 |
| `contentDirty.left` / `.right` | 文件内容侧未落盘 | 文件编辑与退出保护 |
| `sessionLink` | 关联命名会话 | `sessionId`、`name`、`kind`、`locked` |
| `folder` / `text` / `edit` / `sync` / `picture` / `table` / `hex` / `merge` / `merge3` | 各视图所需参数 | 打开标签后立即渲染对应 View |

其中 `EditTabData.singleSide` 有明确约束：必须在标签创建时记录，不能由视图二次探测引擎能力位，否则会因引擎首次 RPC 才连接导致打开参数不一致，进而产生“会话已存在且打开参数不同”错误。

`WindowState` 包含 `id`、`title`、`tabs`、`activeTabId`。窗口标题即活动标签标题，激活时联动更新。

**章节来源**
- [shellState.ts:120-200](file://ui/src/shell/shellState.ts#L120-L200)

## 架构总览

下图展示应用启动、store 装配、引擎状态与原生拦截的关键关系。

```mermaid
graph TB
  MainTs["main.tsx<br/>createRoot + StrictMode"] --> GlobalCss["global.css"]
  MainTs --> AppShellX["AppShell"]
  AppShellX --> StoreModule["store.ts<br/>useShell"]
  StoreModule --> WindowSlice["sliceWindowsTabs.ts<br/>WindowsSlice + TabsSlice"]
  StoreModule --> SessionUiSlice["sliceSessionUi.ts<br/>SessionSlice + UI Slice"]
  WindowSlice --> CloseGuard["closeGuard.ts"]
  WindowSlice --> TextModel["views/text-compare/textModel.ts"]
  WindowSlice --> EditModel["views/text-edit/editModel.ts"]
  WindowSlice --> MergeModel["views/merge3/mergeSave.ts"]
  AppShellX --> Service["session/service.ts<br/>init()"]
  AppShellX --> ShortcutEngine["shortcutEngine.ts"]
  AppShellX --> Commands["commands.ts<br/>CommandRegistry"]
  AppShellX --> NativeExit["nativeExit.ts<br/>attachNativeExitGuard"]
```

**图示来源**
- [main.tsx:1-10](file://ui/src/main.tsx#L1-L10)
- [AppShell.tsx:1-80](file://ui/src/shell/AppShell.tsx#L1-L80)
- [store.ts:20-54](file://ui/src/shell/store.ts#L20-L54)
- [sliceWindowsTabs.ts:1-60](file://ui/src/shell/sliceWindowsTabs.ts#L1-L60)
- [nativeExit.ts:1-46](file://ui/src/shell/nativeExit.ts#L1-L46)
- [service.ts:1-60](file://ui/src/session/service.ts#L1-L60)

## 详细组件分析

### AppShell：会话服务、引擎横幅、macOS 菜单、快捷键与 notice

#### 会话服务 init 与损坏恢复提示

`AppShell` 在首次 render 时调用 `sessionService.init()`，等待返回 `InitReport` 后拼成提示文本：

- `report.recoveredFromBackup` 非空时提示“已从备份自动恢复”。
- `report.lost` 逐个提示“设置文件损坏且备份不可用，已重置”。
- `report.portable` 非空时提示便携模式。

这些部分以中文分号连接后放入 `initNotice`，由 `AppShell` 尾部以带警告语义的 banner 展示，点击即可关闭。

`sessionService.init()` 会加载 `sessions`、`kindDefaults`、`settings`、`state` 四个文档；每个文档优先取主文件，再从同路径 `.bak` 恢复；两者均不可用时写入空文档并记录丢失信息；恢复过的文件随后立即写回主文件。

**章节来源**
- [AppShell.tsx:60-100](file://ui/src/shell/AppShell.tsx#L60-L100)
- [service.ts:1-200](file://ui/src/session/service.ts#L1-L200)

#### 引擎横幅状态机

横幅渲染依据：

- 普通告警：`engineState.status === 'degraded'`，区分 `phase === 'failed'` 与通用文案，提供重试按钮与切换到 mock 引擎按钮。
- 重连中：`phase === 'reconnecting'` 且 `status !== 'degraded'`。
- 恢复会话：`phase === 'resyncing'`。
- 演示模式：`status === 'mock'`。

订阅链包含 `subscribeEngineState` 与 `subscribeResync`，卸载 effect 时需同时取消。

**章节来源**
- [AppShell.tsx:95-135](file://ui/src/shell/AppShell.tsx#L95-L135)
- [AppShell.tsx:201-235](file://ui/src/shell/AppShell.tsx#L201-L235)

#### rebindSession 处理 replay 事件

当 `subscribeResync` 回调的 `outcome.mode === 'replay'` 时，`AppShell` 调用 `rebindSession(outcome.oldSessionId, outcome.newSessionId)`。该动作来自 `useShell((st) => st.rebindSession)`，因此应在 `SliceSessionUi` 对应的 slice 中实现，负责把旧会话句柄映射到恢复后的新会话句柄。

**章节来源**
- [AppShell.tsx:100-135](file://ui/src/shell/AppShell.tsx#L100-L135)

#### macOS 原生菜单监听与 enabled 同步

启用链路分为两条 effect：

1. **事件转发**：仅在 `isMacTauriRuntime()` 时动态导入 `@tauri-apps/api/event`，监听 `native-menu-event`；收到 payload 后查 `commandRegistry.get(payload)`；命令存在且满足 `def.when(ctx)` 时才执行 `runCommandSafely`；监听注册失败会写入 notice，保证“点了没反应”是可观测的。
2. **enabled 同步**：也仅在 macOS Tauri 运行时下生效。每次状态变化时，枚举 `commandRegistry.list()`，用 `buildCommandContext()` 构建当前上下文，过滤 `commandEnabled(def, ctx)` 为非空的命令，取其 `id` 列表；若序列化字符串与上次相同则跳过 IPC；否则调用 `invoke('native_menu_set_enabled', { enabled })`。

`buildCommandContext` 来自 `MenuBar`，供菜单命令与 enabled 检查共享。

**章节来源**
- [AppShell.tsx:115-175](file://ui/src/shell/AppShell.tsx#L115-L175)

#### notice 出口与快捷键引擎

effect 中：

- 调用 `setNoticeSink((msg) => useShell.getState().setNotice(msg))`。
- 用 `createViewCtx(sessionService)` 创建视图上下文。
- 创建 `createShortcutEngine({ registry: commandRegistry, buildContext })`，其中 `buildContext` 会从当前 `useShell.getState()` 取出活动窗口和活动标签，补上 `notice`、`activeTabKind`、`activeTabId`。
- 调用 `shortcutEngine.attach()`。
- 清理阶段调用 `detach()` 并置空 `setNoticeSink`。

**章节来源**
- [AppShell.tsx:175-200](file://ui/src/shell/AppShell.tsx#L175-L200)

#### 标签拖出到新窗口

根 `div` 上：

- `onDragOver` 在 `dataTransfer.types` 包含 `application/x-aic-tab` 时阻止默认行为。
- `onDrop` 取出 `application/x-aic-tab` 数据，若非空则阻止默认并调用 `useShell.getState().detachTab(tabId)`。

**章节来源**
- [AppShell.tsx:201-220](file://ui/src/shell/AppShell.tsx#L201-L220)
- [TabBar.tsx:1-191](file://ui/src/shell/TabBar.tsx#L1-L191)

### sliceWindowsTabs：WindowsSlice 与 TabsSlice

#### makeWindow 与 nextTabId

- `nextTabId(kind)` 生成 `tab-${kind}-${自增序号}`。
- `makeWindow(id, withHomeTab)` 若 `withHomeTab` 为真，则以 `home-${id}` 作为首个 home 标签，`title` 为首页标题，`activeTabId` 指向 home；否则窗口为空容器，`activeTabId` 为空字符串。

#### 窗口生命周期

| 方法 | 关键行为 |
|---|---|
| `openNewWindow(opts)` | 生成随机 id，`makeWindow` 创建窗口；追加到 `windows`，并把 `activeWindowId` 指向新窗口；可选关闭 home 标签 |
| `activateWindow(windowId)` | 仅更新 `activeWindowId` |
| `mergeAllWindows()` | 以当前活动窗口为目标，把其他窗口的非 home 标签扁平收集后插入目标窗口；删除其他窗口；保持目标为活动窗口 |
| `closeWindow(windowId)` | 见下方关闭流程 |
| `windowCount()` | 返回 `windows.length` |
| `detachTab(tabId)` | 见下方拖出新窗口 |

`closeWindow` 的最后一步保证“至少一个窗口”：如果移除指定窗口后 `windows` 为空，则用 `makeWindow('w-1-main', true)` 重建主窗口并把 `activeWindowId` 设为新 id。

#### detachTab：标签拖出成新窗口

`detachTab(tabId)` 的规则：

1. 通过 `findTab(tabId)` 定位；未找到或 `tab.kind === 'home'` 时直接返回。
2. 从源窗口 `remaining` 中剔除该 tab。
3. 若被拖出的 tab 正是源窗口活动标签，则把源活动标签设为“前一个存在者”，再退回到剩余第一个。
4. 用 `makeWindow(随机 id, false)` 创建新窗口，仅放入被拖出的 tab，并把 `activeTabId`、`title` 对齐到该 tab。
5. 更新源窗口 title 为 `titleOf(srcActiveTabId, remaining)`。
6. 最后设置 `activeWindowId` 为新窗口。

#### closeWindow 与关闭保护

关闭顺序：

1. 通过 `firstPendingGuard([win])` 检测是否有脏标签。
2. 若有，把 `closeGuard` 置为 pending，并把 `pendingClose` 设为 `{ kind: 'window', windowId }`，然后立即返回——具体关闭交给 `CloseGuardDialog` 的用户确认后继续。
3. 无脏项时清空 `pendingClose`。
4. 计算需关闭的非 home tab 集合并 `markTabsClosing(closingIds)`。
5. 逐项 `await cleanupTabEngines(t)`，因此清理是按标签逐异步完成的。
6. 最终 filter 掉指定窗口，并处理最后一个窗口重建。

**章节来源**
- [sliceWindowsTabs.ts:1-200](file://ui/src/shell/sliceWindowsTabs.ts#L1-L200)

#### openMerge3Tab

`openMerge3Tab(base, left, right, opts)`：

- 用 `nextTabId('merge3')` 生成 id。
- 标题为“三向合并后缀 + 左基准 basename + 右分支 basename”。
- 创建 `merge3` 分支，包含 `base`、`left`、`right`、`sessionId: engine.newSessionId('merge3')`。
- 写入 `sessionLink: opts.sessionLink`。
- 选择 `opts.windowId ?? st.activeWindowId` 为目标窗口。
- 默认 `activate !== false` 时把新标签加入目标窗口、设为活动标签并更新窗口标题；否则仅追加标签。

这是队列 3 的合并入口，协议约束为 base 是公共祖先或中间版本。

**章节来源**
- [sliceWindowsTabs.ts:120-170](file://ui/src/shell/sliceWindowsTabs.ts#L120-L170)

#### openHexTab 族方法与 openXxxTab

`openHexTab(left, right, opts)` 遵循同一模式：

- `nextTabId('hex')`。
- 标题以十六进制后缀加上两个 basename。
- hex 分支包含 `left`、`right`、`sessionId`。
- 通过 `OpenTabOpts.windowId`、`activate` 控制目标窗口与是否激活。

`shellState.ts` 中 `TabsSlice` 的声明还包含 `openFolderTab`、`openTextTab`、`openEditTab`、`openFolderSyncTab`、`openPictureTab`、`openTableTab`、`openFolderMergeTab` 等方法；它们共享同一份打开契约：生成 id、构建 tab 元数据、写入 view-specific 分支、选择目标窗口、必要时同步 `activeWindowId`、`activeTabId` 与窗口 title。

**章节来源**
- [shellState.ts:195-210](file://ui/src/shell/shellState.ts#L195-L210)
- [sliceWindowsTabs.ts:1-200](file://ui/src/shell/sliceWindowsTabs.ts#L1-L200)

### TabsSlice 中的脏标签判定与 cleanup

`sliceWindowsTabs.ts` 内部提供的辅助函数承担以下职责：

| 函数 | 作用 |
|---|---|
| `nextTabId(kind)` | 生成标签 id |
| `makeWindow(id, withHomeTab)` | 生成窗口与 home 标签骨架 |
| `markTabsClosing(ids)` | 在所有异步工作开始前同步置 `closing: true` |
| `titleOf(tabId | undefined, tabs)` | 返回活动标签 title，找不到回退为 home 标题 |

`markTabsClosing` 使用 `useShell.setState` 直接批量更新所有窗口中的所有 tab，确保视图在 await 之前读到 `closing` 并切换到只读。

**章节来源**
- [sliceWindowsTabs.ts:100-145](file://ui/src/shell/sliceWindowsTabs.ts#L100-L145)

### closeGuard：R3-05 与 FR-SES-001 / FR-TXT-020

`closeGuard.ts` 定义关闭守卫的核心类型与判定函数：

| 名称 | 行为 |
|---|---|
| `CloseGuardKind` | `'content'` 优先于 `'session'` |
| `PendingGuard` | 记录 `tabId` 与 `kind` |
| `PendingClose` | 支持 `{ kind: 'window' | 'others' | 'exit' }` 三种批量场景 |
| `hasContentEdits(tab)` | 存在 `contentDirty.left` 或 `contentDirty.right` |
| `closeGuardKind(tab)` | home 返回 null；有 `contentDirty` 返回 `'content'`；`sessionLink && dirty` 返回 `'session'`；否则 null |
| `guardOf(tab)` | 对 `closeGuardKind` 做包装 |
| `firstPendingGuard(windows)` | 按窗口、按 tabs 顺序返回第一个需要守卫的标签 |
| `remainingSides(dirty, saved)` | 清除真正落盘的那一侧 |

优先级解释：`content` 代表文件级别未落盘编辑，丢弃代价最高，因此比 `session` 更优先；且 content 不以“是否命名会话”为前提，未命名单文件编辑同样必须提示。

**章节来源**
- [closeGuard.ts:1-56](file://ui/src/shell/closeGuard.ts#L1-L56)

### nativeExit：FR-TXT-020 / FR-SES-001 / R3-05

`attachNativeExitGuard()` 的行为：

1. 若 `isTauriRuntime()` 为假，返回一个直接返回 `undefined` 的空清理函数，浏览器演示模式不挂载任何原生监听。
2. 定义内部 `destroy()`：动态导入 `@tauri-apps/api/window`，调用 `getCurrentWindow().destroy()`。
3. `destroy()` 的 catch 分支把失败原因写入 `useShell.getState().setNotice(...)`，而不是静默吞掉。
4. 调用 `useShell.getState().setExitHandler(destroy)`，让上层退出流持有可销毁引用。
5. 动态导入窗口 API，通过 `getCurrentWindow().onCloseRequested((ev) => { ev.preventDefault(); requestAppExit() })` 接管关闭。
6. 返回清理函数：设置 disposed 标志、移除监听、清空 `exitHandler`。

这构成 FR-WIN-001 / R3-05 要求的“用户确认未保存内容 → 完成后再 destroy”的通道。

**章节来源**
- [nativeExit.ts:1-46](file://ui/src/shell/nativeExit.ts#L1-L46)

### store：bootstrapShell 与选择器

`store.ts` 中的关键契约：

- `activeWindowSelector` 必须容忍活动窗口缺失。
- `bootstrapShell()` 在模块载入时执行，保证 `windows` 至少有一个含 home 标签的 `w-1-main`。
- `resetShellForTest()` 一次性复位窗口、活动窗口、`closeGuard`、`pendingClose`、`exitHandler`，避免跨用例串味。
- `store.ts` 末尾再次 `bootstrapShell()`，保证 main 与测试都不必手动装配。

这意味着 `AppShell` 可以安全地假设 `st.windows` 非空。

**章节来源**
- [store.ts:1-54](file://ui/src/shell/store.ts#L1-L54)

### TabBar 渲染与交互

`TabBar.tsx` 呈现当前活动窗口的 tabs：

- 从 `activeWindowSelector` 取出 win。
- 订阅 `activate`、`closeTab`、`closeOthers`、`togglePin`、`detachTab`、`reorderTab`。
- 右键菜单包括关闭、关闭其他、固定/解除固定、分割线、移动到新窗口；home 标签禁闭上述操作。
- `draggable={tab.kind !== 'home'}`，home 不可拖。
- `onDragStart` 设置专用 MIME `application/x-aic-tab`。
- 在标签栏内 onDrop：横坐标落在当前标签中点左侧记入 `dropIndex >= 0`，落在右侧 24px 外记 `-1`；`-1` 表示拖出新窗口。
- 拖出标签栏后，若 drop target 为空且不在标签栏范围内，调用 `detachTab`。
- 渲染时对 home 之外的标签输出 × 关闭按钮。
- 对 `sessionLink` 渲染小圆点，对 `dirty` / `contentDirty` 渲染脏圆点。
- “+” 按钮只在已有 home 标签时切换到它。

**章节来源**
- [TabBar.tsx:1-191](file://ui/src/shell/TabBar.tsx#L1-L191)

## 依赖关系分析

### 状态流向

```mermaid
sequenceDiagram
  participant Root as "main.tsx"
  participant Shell as "AppShell"
  participant Svc as "sessionService"
  participant Store as "useShell"
  participant Tabs as "TabsSlice"
  participant Views as "Views"
  Root->>Shell: 渲染
  Shell->>Svc: init()
  Svc-->>Shell: InitReport
  Shell->>Shell: 组装 initNotice
  Shell->>Store: subscribe engineState / resync
  Shell->>Store: setNoticeSink()
  Shell->>Store: shortcutEngine.attach()
  Note over Shell,Store: 初次挂载期间不阻塞视图
  Views->>Store: 打开标签
  Store->>Tabs: openXxxTab()
  Tabs-->>Store: windows/tabs/activeTabId
  Store-->>Views: 新的 activeTab 走 kind 路由
```

**图示来源**
- [main.tsx:1-10](file://ui/src/main.tsx#L1-L10)
- [AppShell.tsx:60-200](file://ui/src/shell/AppShell.tsx#L60-L200)
- [store.ts:20-54](file://ui/src/shell/store.ts#L20-L54)
- [sliceWindowsTabs.ts:100-200](file://ui/src/shell/sliceWindowsTabs.ts#L100-L200)

### 关闭流程

```mermaid
flowchart TD
  Start(["关闭窗口或退出"]) --> CheckGuard["firstPendingGuard(windows)"]
  CheckGuard --> HasPending{"有未保存内容?"}
  HasPending -->|是| ShowDialog["closeGuard + pendingClose"]
  ShowDialog --> UserConfirmed{"用户确认?"}
  UserConfirmed -->|否| Abort["中止关闭"]
  UserConfirmed -->|是| MarkClosing["markTabsClosing(closingIds)"]
  HasPending -->|否| MarkClosing
  MarkClosing --> Cleanup["逐标签 await cleanupTabEngines"]
  Cleanup --> Remove["filter window 或标签"]
  Remove --> LastWindow{"是否只剩 0 个窗口?"}
  LastWindow -->|是| Rebuild["makeWindow('w-1-main', true)"]
  LastWindow -->|否| KeepActive["保持或回退 activeWindowId"]
  Rebuild --> End(["完成"])
  KeepActive --> End
  Abort --> End
```

**图示来源**
- [sliceWindowsTabs.ts:1-200](file://ui/src/shell/sliceWindowsTabs.ts#L1-L200)
- [closeGuard.ts:1-56](file://ui/src/shell/closeGuard.ts#L1-L56)

### 组件依赖图

```mermaid
graph LR
  Main["main.tsx"] --> AppShell["AppShell.tsx"]
  AppShell --> Store["store.ts"]
  Store --> WinSlice["sliceWindowsTabs.ts"]
  Store --> UiSlice["sliceSessionUi.ts"]
  WinSlice --> StateTypes["shellState.ts"]
  WinSlice --> Guard["closeGuard.ts"]
  AppShell --> Exit["nativeExit.ts"]
  AppShell --> Sessions["session/service.ts"]
  AppShell --> Tabs["TabBar.tsx"]
  AppShell --> Cmds["commands.ts"]
```

**图示来源**
- [main.tsx:1-10](file://ui/src/main.tsx#L1-L10)
- [AppShell.tsx:1-80](file://ui/src/shell/AppShell.tsx#L1-L80)
- [store.ts:1-54](file://ui/src/shell/store.ts#L1-L54)

## 性能考虑

- store 仅维持窗口、标签与 UI 的轻量元数据；目录行缓存、文本行等大数据仍留在视图的非响应式缓存中，避免整体 state 膨胀引起大面积重渲染。
- macOS 菜单 enabled 同步使用 `last` 字符串键比较，状态不变时不进行 IPC 调用。
- 标签打开方法通常使用 `set` 的一次状态提交，避免多次 `setState` 造成的重渲染。
- `closeWindow` 先同步 `markTabsClosing`，再异步逐标签 cleanup，从而把 I/O 与视图只读切换分开。
- `cleanupTabEngines` 与 `saveTextSession`、`saveEditDoc`、`deleteMergeSession` 等可能在 await 之间持续，应避免在循环之外误认为关闭已完成。

本节为通用指导，不直接分析具体代码段。

## 故障排查指南

### 标签未释放引擎导致残留

典型表现：关闭窗口后仍有底层引擎会话存活、资源未回收，或后续打开同名路径时报错。

排查要点：

1. 确认关闭流程经过 `markTabsClosing` 与 `await cleanupTabEngines`，而不是直接 remove。
2. 如果自定义 `openXxxTab`，确保 tab 的 `sessionLink`、`merge3.sessionId`、`hex.sessionId`、`text.sessionId`、`edit.sessionId` 等引擎句柄可由 `cleanupTabEngines` 定位。
3. 若新增 view-specific 资源，需在 cleanup 中添加对应释放逻辑。
4. 观察 `closeGuard` 是否因为某个未落盘的标签而停留在 `pendingClose`，导致后续的 `cleanupTabEngines` 根本未被执行。

**章节来源**
- [sliceWindowsTabs.ts:1-200](file://ui/src/shell/sliceWindowsTabs.ts#L1-L200)
- [closeGuard.ts:1-56](file://ui/src/shell/closeGuard.ts#L1-L56)

### 关闭确认弹窗卡死

典型表现：用户看到关闭提示但没有下一步，或点击后界面长时间无响应。

可能原因：

- `closeGuardKind` 判定的 `contentDirty` 与实际保存进度不一致。
- 用户确认后批量动作依赖 `pendingClose`，但确认流程没有正确推进对应的 `{ kind, id }` 动作。
- 关闭过程里 await 链抛错或长期 I/O，导致 `markTabsClosing` 到 remove 之间界面冻结。
- 文本编辑视图把 `singleSide` 放在打开与渲染两侧各自推导，导致打开参数异常，间接影响关闭保存链。

建议核查 `closeGuardKind`、`firstPendingGuard`、`remainingSides`、`saveSessionForTab`、`resolveSaveAs`、`toggleLockCurrent` 与关闭对话框的集成顺序。

**章节来源**
- [closeGuard.ts:1-56](file://ui/src/shell/closeGuard.ts#L1-L56)
- [sliceSessionUi.ts:1-200](file://ui/src/shell/sliceSessionUi.ts#L1-L200)
- [shellState.ts:80-120](file://ui/src/shell/shellState.ts#L80-L120)

### 多窗口 activeWindowId 不同步

典型表现：切到新窗口后标签栏仍显示旧窗口；合并后活动窗口不是预期窗口；`activeWindowSelector` 返回空或非活动窗口。

可能原因：

- 只改了 `windows` 而未更新 `activeWindowId`。
- `openNewWindow` 没有设置 `activeWindowId`。
- `mergeAllWindows` 目标窗口选择失败。
- `closeWindow` 中目标恰好是当前活动窗口却未更新 `activeWindowId`。
- 消费方没有使用 `activeWindowSelector`，而是直接读 `st.windows[0]`。

**章节来源**
- [sliceWindowsTabs.ts:1-200](file://ui/src/shell/sliceWindowsTabs.ts#L1-L200)
- [store.ts:1-54](file://ui/src/shell/store.ts#L1-L54)

### macOS 原生菜单点击无效

可能原因：

- 当前不是 `isMacTauriRuntime()`，因此没有监听 `native-menu-event`。
- 菜单 id 未在 `CommandRegistry` 中注册。
- 命令的 `when(ctx)` 返回 false。
- 监听注册失败被静默忽略；应检查 notice 是否出现“原生菜单监听注册失败”提示。
- enabled 同步未触达 IPC。

**章节来源**
- [AppShell.tsx:115-175](file://ui/src/shell/AppShell.tsx#L115-L175)
- [commands.ts:1-60](file://ui/src/shell/commands.ts#L1-L60)

## 结论

`AppShell` 负责装配、`store.ts` 负责 store 拼装与主窗口保证、`sliceWindowsTabs.ts` 负责窗口与标签的生命周期、`sliceSessionUi.ts` 负责命名会话与 UI 对话状态，`shellState.ts` 是所有类型的单一真相。标签关闭必须经历 `closeGuardKind → firstPendingGuard → markTabsClosing → cleanupTabEngines → 窗口/标签移除 → 空窗口重建` 这条链路，才能保证未落盘内容不被静默丢弃。多窗口与 drag-drop 的正确性取决于 `activeWindowId`、`detachTab`、`mergeAllWindows`、`closeWindow` 的一致性。

## 附录：新增一个「打开新标签页」的完整示例

假设要新增一个名为 `sample` 的新标签类型，并按现有约定完成完整闭环。下列步骤中的类型和方法名均沿用本项目术语。

### 第一步：扩充 Tab 数据类型

在 `shellState.ts` 的 `Tab` 类型中加入新 kind 分支，例如 `sample`，并增加对应的数据字段：

| 字段 | 类型建议 | 说明 |
|---|---|---|
| `kind` | 增加 `'sample'` | 参与 `TabsSlice` 所有 kind 联合 |
| `sample` | 数据接口 | 存放该标签需要的参数 |
| `title` | `string` | 由打开方法填充 |
| `id` | `string` | 由 `nextTabId('sample')` 生成 |

如果新增数据类似 hex、merge3 那样携带引擎会话，应像 `SampleTabData` 一样给出 `sessionId` 或等价句柄字段，避免视图二次请求引擎能力位。

**章节来源**
- [shellState.ts:120-200](file://ui/src/shell/shellState.ts#L120-L200)

### 第二步：在 shellState.ts 中声明 action

在 `TabsSlice` 接口中新增 open action，例如 `openSampleTab(left, right, opts?)`。这样 IDE 与调用方可获得完整的签名契约。

**章节来源**
- [shellState.ts:195-210](file://ui/src/shell/shellState.ts#L195-L210)

### 第三步：在 sliceWindowsTabs.ts 中实现 state

在 `createTabsSlice` 中实现 `openSampleTab`，并遵循以下约定：

1. 用 `nextTabId('sample')` 生成 id。
2. 用 `basename(left)` 与 `basename(right)` 构造中文标题。
3. 构造 `sample` 分支对象，赋值给新建 `tab`。
4. 使用 `opts.windowId ?? st.activeWindowId` 定位目标窗口。
5. 使用 `opts.activate !== false` 决定是否切换活动标签与窗口标题。
6. 用一次 `set` 写出目标窗口的 `tabs`、`activeTabId` 与 `title`。
7. 若指定了 `windowId`，同步更新 `activeWindowId`。

如需与命令系统打通，可在 `commands.ts` 中向 `CommandRegistry` 注册一个 `app.sampleTab` 类命令，由 `run` 调 `openSampleTab`。

**章节来源**
- [sliceWindowsTabs.ts:1-200](file://ui/src/shell/sliceWindowsTabs.ts#L1-L200)
- [commands.ts:1-60](file://ui/src/shell/commands.ts#L1-L60)

### 第四步：在 store.ts 中暴露 store

`useShell` 已经通过 spread 组合所有 slice，因此只要 `createTabsSlice` 被组合进 store，`openSampleTab` 就自动成为 store action。不需要重复导出方法名；如需测试直接访问 store，应使用 `useShell.getState().openSampleTab(...)`。

**章节来源**
- [store.ts:20-40](file://ui/src/shell/store.ts#L20-L40)

### 第五步：在命令注册中添加条目

参考 `commands.ts` 中 `app.newTab` 的结构注册新命令：

- `id` 必须唯一。
- `category` 使用已有分类。
- `defaultKeys` 只在确实配置快捷键时使用。
- `when` 可按 `ctx.activeTabKind` 做视图门控。
- `run` 中取 `useShell.getState()` 调用 `openSampleTab`。
- 若 `when` 返回 false，应提示notice，而不是让用户“点了没反应”。

**章节来源**
- [commands.ts:1-120](file://ui/src/shell/commands.ts#L1-L120)

### 第六步：在 TabBar 中渲染 sample 视图

在 `AppShell.tsx` 的视图渲染区增加 `activeTab?.kind === 'sample'` 分支，并渲染对应 View 组件。组件应把 `tab` 当作受控输入，从 store 读取更新，通过 `useShell` 修改标签元数据。不要在 View 中直接改 `windows` 数组；应只发起 action。

**章节来源**
- [AppShell.tsx:201-355](file://ui/src/shell/AppShell.tsx#L201-L355)

### 第七步：补全关闭与引擎 cleanup

若 `sample` 持有引擎会话或外部资源，应扩展 `cleanupTabEngines` 的对应分支；否则 `closeWindow` 不会释放它。

**章节来源**
- [sliceWindowsTabs.ts:1-200](file://ui/src/shell/sliceWindowsTabs.ts#L1-L200)

### 第八步：补充测试

建议覆盖：

- 在空白窗口与已有窗口分别调用 `openSampleTab`。
- `opts.windowId` 与非活动窗口激活。
- `opts.activate === false` 不切换活动标签。
- 打开后能通过 `activeWindowSelector` 拿到含新标签的活动窗口。
- 关闭后 `closing` 在 await 前已同步为 true。
- 若接入命令系统，覆盖 `when` 的启用与禁用分支。

### 快速核对清单

| 步骤 | 文件 | 必须完成 |
|---|---|---|
| 类型扩充 | `shellState.ts` | `Tab.kind` 与 `sample` 分支 |
| action 声明 | `shellState.ts` | `TabsSlice` 新增方法 |
| 实现 | `sliceWindowsTabs.ts` | `createTabsSlice` 中新增 `openSampleTab` |
| store 暴露 | `store.ts` | 无需手写，spread 自动组合 |
| 命令 | `commands.ts` | `id`、`run`、可选 `when` 与 `defaultKeys` |
| 视图路由 | `AppShell.tsx` | `kind === 'sample'` 分支 |
| 标签栏 | `TabBar.tsx` | 如需新 kind 的行为，更新 menu 与关闭判定 |
| 清理 | `sliceWindowsTabs.ts` | `cleanupTabEngines` 对应分支 |

**章节来源**
- [shellState.ts:120-210](file://ui/src/shell/shellState.ts#L120-L210)
- [sliceWindowsTabs.ts:1-200](file://ui/src/shell/sliceWindowsTabs.ts#L1-L200)
- [store.ts:1-54](file://ui/src/shell/store.ts#L1-L54)
- [commands.ts:1-120](file://ui/src/shell/commands.ts#L1-L120)
- [AppShell.tsx:201-355](file://ui/src/shell/AppShell.tsx#L201-L355)
- [TabBar.tsx:1-191](file://ui/src/shell/TabBar.tsx#L1-L191)