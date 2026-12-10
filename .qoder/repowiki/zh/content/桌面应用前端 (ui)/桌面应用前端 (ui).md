# 桌面应用前端（ui）

<cite>
**本文档引用的文件**
- [package.json](file://ui/package.json)
- [vite.config.ts](file://ui/vite.config.ts)
- [vitest.config.ts](file://ui/vitest.config.ts)
- [tsconfig.app.json](file://ui/tsconfig.app.json)
- [eslint.config.js](file://ui/eslint.config.js)
- [.prettierrc.json](file://ui/.prettierrc.json)
- [main.tsx](file://ui/src/main.tsx)
- [store.ts](file://ui/src/shell/store.ts)
- [AppShell.tsx](file://ui/src/shell/AppShell.tsx)
- [viewRegistry.ts](file://ui/src/shell/viewRegistry.ts)
- [sliceWindowsTabs.ts](file://ui/src/shell/sliceWindowsTabs.ts)
- [shellState.ts](file://ui/src/shell/shellState.ts)
- [model.ts](file://ui/src/session/model.ts)
- [scopes.ts](file://ui/src/session/scopes.ts)
- [storage.ts](file://ui/src/session/storage.ts)
- [SettingsDialog.tsx](file://ui/src/shell/settings/SettingsDialog.tsx)
- [settingsSchema.ts](file://ui/src/shell/settings/settingsSchema.ts)
- [FileFormatsPage.tsx](file://ui/src/shell/settings/FileFormatsPage.tsx)
- [formatsRuntime.ts](file://ui/src/shell/settings/formatsRuntime.ts)
- [rulesModel.ts](file://ui/src/shell/settings/rulesModel.ts)
- [MenuBar.tsx](file://ui/src/shell/MenuBar.tsx)
- [ToolBar.tsx](file://ui/src/shell/ToolBar.tsx)
- [TabBar.tsx](file://ui/src/shell/TabBar.tsx)
- [ContextMenu.tsx](file://ui/src/shell/ContextMenu.tsx)
- [palette.ts](file://ui/src/theme/palette.ts)
- [global.css](file://ui/src/theme/global.css)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心技术栈](#核心技术栈)
4. [应用壳与视图路由](#应用壳与视图路由)
5. [会话模型与作用域覆盖树](#会话模型与作用域覆盖树)
6. [设置对话框与文件格式页](#设置对话框与文件格式页)
7. [主题与国际化](#主题与国际化)
8. [开发与构建流程](#开发与构建流程)
9. [新增一个视图注册的步骤示例](#新增一个视图注册的步骤示例)
10. [故障排查指南](#故障排查指南)
11. [结论](#结论)

## 简介

`ui` 是 ai-compare 桌面应用的前端实现，采用 Tauri 2 作为原生容器，以 React 18 为 UI 运行时、TypeScript 提供类型系统、Zustand 管理应用状态。视图体系通过统一的 `ViewRegistry` 元数据驱动主页大按钮、命令集合与能力开关；会话数据以“只存覆盖项 + 四层作用域合并”的方式持久化到 JSON 文档，避免重复冗余。

本模块负责：

- 应用启动入口、窗口/标签多实例状态；
- 顶部菜单栏、工具栏、标签栏、右键上下文菜单；
- 会话类型生命周期、作用域覆盖与 MRU 最近会话；
- 设置对话框、文件格式与比较规则页面；
- 主题色板注入与 CSS 变量体系；
- Vite/Tauri 开发、测试与生产构建管线。

[本节不直接分析具体源码文件]

## 项目结构

`ui` 是一个独立的 pnpm 工作区包，位于仓库根目录的 `ui/` 下。其 TypeScript 源码集中在 `src/`，按功能划分为 `components/`、`ipc/`、`lib/`、`protocol/generated/`、`session/`、`shell/`、`theme/`、`views/` 八个目录；Tauri 原生侧则位于 `src-tauri/`。

```mermaid
graph TB
    Root["ui 包根"] --> Pkg["package.json<br/>脚本与依赖声明"]
    Root --> ViteCfg["vite.config.ts<br/>Vite + Tauri 目标配置"]
    Root --> VitestCfg["vitest.config.ts<br/>单测环境"]
    Root --> TsCfg["tsconfig.app.json<br/>编译选项"]
    Root --> EslintCfg["eslint.config.js"]
    Root --> PrettierCfg[".prettierrc.json"]

    Src["src/"] --> Main["main.tsx<br/>React 挂载点"]
    Src --> Session["session/<br/>会话模型与服务"]
    Src --> Shell["shell/<br/>应用壳、命令、状态 slice"]
    Src --> Views["views/<br/>各会话视图"]
    Src --> Theme["theme/<br/>全局样式与色板"]
    Src --> Ipc["ipc/<br/>引擎连接、重连、mock"]
    Src --> Protocol["protocol/generated/<br/>Rust → TS 协议类型"]
    Src --> Lib["lib/<br/>编码、颜色、diff 工具"]

    Tauri["src-tauri/<br/>Rust / Tauri CLI / Cargo.toml"]
```

**图表来源**
- [package.json:1-61](file://ui/package.json#L1-L61)
- [vite.config.ts:1-34](file://ui/vite.config.ts#L1-L34)
- [vitest.config.ts:1-14](file://ui/vit est.config.ts#L1-L14)
- [tsconfig.app.json:1-28](file://ui/tsconfig.app.json#L1-L28)
- [main.tsx:1-10](file://ui/src/main.tsx#L1-L10)
- [store.ts:1-54](file://ui/src/shell/store.ts#L1-L54)

| 目录 | 职责 | 关键文件 |
|---|---|---|
| `shell/` | 应用壳、窗口/标签 slice、命令注册、快捷键引擎、会话生命周期辅助 | `AppShell.tsx`、`store.ts`、`sliceWindowsTabs.ts`、`menuModel.ts` |
| `session/` | 会话领域模型、作用域合并、MRU、存储恢复协议 | `model.ts`、`scopes.ts`、`storage.ts`、`service.ts` |
| `shell/settings/` | 设置对话框、schema 驱动表单、文件格式页、比较规则页 | `SettingsDialog.tsx`、`settingsSchema.ts`、`FileFormatsPage.tsx` |
| `views/` | 文件夹/文本/表格/十六进制/图片/同步/合并/编辑等视图组件 | `FolderCompareView.tsx`、`TextCompareView.tsx`、`HomeView.tsx` |
| `theme/` | 全局样式、CSS 变量、明暗色板 | `global.css`、`palette.ts` |
| `ipc/` | 引擎进程连接、重连、回退 mock 传输 | `engineProcess.ts`、`reconnect.ts`、`mockTransport.ts` |
| `protocol/generated/` | Rust 侧 ts-rs 生成的类型定义 | 各类 `*.ts` DTO 与枚举 |

**Section sources**
- [package.json:1-61](file://ui/package.json#L1-L61)
- [store.ts:1-54](file://ui/src/shell/store.ts#L1-L54)
- [model.ts:1-30](file://ui/src/session/model.ts#L1-L30)
- [SettingsDialog.tsx:1-30](file://ui/src/shell/settings/SettingsDialog.tsx#L1-L30)

## 核心技术栈

| 类别 | 技术 | 用途 | 版本范围 |
|---|---|---|---|
| 框架 | React | 组件 UI 与 Hook 状态消费 | ^18.3.1 |
| 运行时绑定 | @tauri-apps/api / @tauri-apps/cli | 与 Tauri 2 WebView 及 native menu 事件通信 | ^2.0.0 |
| 状态 | Zustand | 窗口/标签/会话/UI 四 slice 组合 | ^5.0.0 |
| 编辑器 | @codemirror/* | 文本视图代码高亮与语法 | 6.x |
| 虚拟列表 | @tanstack/react-virtual | 大数据行渲染优化 | ^3.10.0 |
| 构建 | Vite | dev server、HMR、生产打包 | ^7.3.6 |
| 编译 | TypeScript | 严格模式类型检查与声明校验 | ^5.6.0 |
| 测试 | Vitest + jsdom + Testing Library | 纯逻辑测试与 DOM 组件测试 | ^5.0.0 |
| 规范 | ESLint + Prettier | 代码风格、unused-vars、react-hooks、type-imports | 9.x / 3.x |

TypeScript 编译目标为 ES2022，模块解析使用 bundler 策略，开启 `strict`、`noUnusedLocals`、`noUnusedParameters`、`noUncheckedSideEffectImports` 与 `forceConsistentCasingInFileNames`。ESLint 集成 `typescript-eslint`、`react-hooks` 与 `eslint-config-prettier`；Prettier 固定 100 列宽、单引号、尾逗号全量与 LF 换行。

Vitest 默认 node 环境运行 `.test.ts`/`.test.tsx`，带 `.dom.test.tsx` 后缀的用例才会启用 jsdom。测试缓存放在 `ui/.vitest-fs-cache`，避免每次变更触发 `node_modules` 重建。

**Section sources**
- [package.json:1-61](file://ui/package.json#L1-L61)
- [tsconfig.app.json:1-28](file://ui/tsconfig.app.json#L1-L28)
- [eslint.config.js:1-39](file://ui/eslint.config.js#L1-L39)
- [.prettierrc.json:1-7](file://ui/.prettierrc.json#L1-L7)
- [vitest.config.ts:1-14](file://ui/vitest.config.ts#L1-L14)

## 应用壳与视图路由

### 应用壳 AppShell

`AppShell` 是整个桌面应用的外壳组件，承担以下职责：

1. 初始化会话服务，加载 `sessions/state.json` 并在损坏时给出自动备份恢复提示；
2. 订阅引擎横幅状态机（正常/重连中/恢复会话/失败），并在 replay 降级时执行会话句柄重绑；
3. 挂载 macOS 原生菜单事件监听，把原生菜单事件转发到现有命令注册表；
4. 同步命令启用集到 native menu，仅当可用命令 ID 变化时才 invoke，减少 IPC；
5. 创建快捷键引擎并注入当前活动窗口与标签上下文；
6. 渲染菜单栏、工具栏、标签栏以及当前标签视图。

```mermaid
sequenceDiagram
    participant M as "main.tsx"
    participant A as "AppShell"
    participant S as "SessionService"
    participant E as "Engine 状态订阅"
    participant H as "快捷键引擎"

    M->>A: render(AppShell)
    A->>S: init()
    S-->>A: 恢复报告（备份/丢失/便携）
    A->>E: subscribeEngineState / subscribeResync
    E-->>A: 状态更新 / 重规划结果
    A->>H: createShortcutEngine(ctx)
    H-->>A: attach()
    A->>A: 渲染 MenuBar / ToolBar / TabBar / 视图
```

**图表来源**
- [main.tsx:1-10](file://ui/src/main.tsx#L1-L10)
- [AppShell.tsx:1-200](file://ui/src/shell/AppShell.tsx#L1-L200)

### 视图注册表 viewRegistry

`ViewRegistry` 是视图插件体系的核心注册表，每个会话类型对应一个 `ViewPlugin`，包含 id、排序、图标、标题、实现阶段、能力声明（窗格数、是否可编辑、是否出报告、是否支持布局切换）和命令清单。内置注册函数 `createDefaultRegistry()` 会遍历 `KIND_META` 把会话类型转为视图插件，未实现项在主页置灰并显示阶段 tooltip。

```mermaid
classDiagram
    class ViewCaps {
        +panes : 1|2|3
        +editable : boolean
        +reports : boolean
        +layoutSwitch : boolean
    }
    class ViewPlugin {
        +id : ViewId
        +order : number
        +icon : string
        +title : string
        +implemented : boolean
        +phaseNote : string
        +capabilities : ViewCaps
        +commands : string[]
    }
    class ViewRegistry {
        -plugins Map~ViewId,ViewPlugin~
        +register(plugin) void
        +get(id) ViewPlugin
        +listByOrder() ViewPlugin[]
        +implementedKinds() SessionKind[]
    }
    class ViewCtx {
        +sessions SessionService
        +clipboard ClipboardGateway
    }

    ViewRegistry o--> ViewPlugin : "持有多个"
    ViewPlugin --> ViewCaps : "引用能力"
    ViewCtx --> SessionService : "注入"
```

**图表来源**
- [viewRegistry.ts:1-200](file://ui/src/shell/viewRegistry.ts#L1-L200)
- [model.ts:20-60](file://ui/src/session/model.ts#L20-L60)

`ViewId` 由 `SessionKind` 扩展 `'home'`，因此首页也是受管视图之一，但不会出现在主会话类型列表中。`implementedKinds()` 用于打开会话或新建分支入口的会话类型筛选。

**Section sources**
- [viewRegistry.ts:1-200](file://ui/src/shell/viewRegistry.ts#L1-L200)

### 窗口与标签 state slice

`sliceWindowsTabs.ts` 导出三块 zustand slice：

- **WindowsSlice**：`windows` 数组、`activeWindowId`、`openNewWindow`、`activateWindow`、`detachTab`、`mergeAllWindows`、`closeWindow`、`windowCount`。标签拖出到新窗口、所有窗口合并、整窗关闭及最后一个标签页守护都在这里。
- **TabsSlice**：各类 `openXxxTab` 方法（文本比较、目录对比、十六进制、合并3等），维护 `nextTabId`、`diffNavGenerations` 与延迟跳转代次。
- **WindowState**：`makeWindow` 保证 home 标签始终为首个标签，标题按活动标签推导。

关闭窗口前先调用 `firstPendingGuard` 与 `markTabsClosing`，让视图立即切换到只读，再依次清理引擎会话、释放目录缓存，最后才移除 window。

```mermaid
flowchart TD
    CloseWindow["closeWindow(windowId)"] --> CheckGuard{"存在待保存内容？"}
    CheckGuard -->|是| SetPending["设置 closeGuard + pendingClose"]
    CheckGuard -->|否| MarkClosing["markTabsClosing(非 home 标签)"]
    MarkClosing --> Cleanup["逐个 cleanupTabEngines"]
    Cleanup --> UpdateWindows["过滤目标窗口"]
    UpdateWindows --> EmptyCheck{"是否为最后一个窗口？"}
    EmptyCheck -->|是| FreshWin["创建 w-1-main 主窗口"]
    EmptyCheck -->|否| KeepActive["保留其他窗口 activeWindowId"]
    FreshWin --> Done([完成])
    KeepActive --> Done
    SetPending --> Done
```

**图表来源**
- [sliceWindowsTabs.ts:1-200](file://ui/src/shell/sliceWindowsTabs.ts#L1-L200)

**Section sources**
- [sliceWindowsTabs.ts:1-200](file://ui/src/shell/sliceWindowsTabs.ts#L1-L200)
- [store.ts:1-54](file://ui/src/shell/store.ts#L1-L54)

### 菜单栏、工具栏、标签栏与右键菜单

| 组件 | 位置 | 职责 |
|---|---|---|
| `MenuBar` | `MenuBar.tsx` | 按 category 分组渲染下拉菜单；when 门控过滤禁用项；macOS 原生环境下返回 null |
| `ToolBar` | `ToolBar.tsx` | 收藏命令栏；右键循环切换大按钮/紧凑/隐藏；`toolbarCommands` 从 registry 挑选 |
| `TabBar` | `TabBar.tsx` | 标签列表、选中态、右键操作（关闭/关闭其他/固定/移动到新窗口）、拖拽重排与拖出新窗口 |
| `ContextMenu` | `ContextMenu.tsx` | 通用浮动菜单；点击外部或按 Escape 关闭，溢出视口时自动上翻 |

三者都通过 `buildCommandContext()` 统一构造命令上下文，包含 `createViewCtx(sessionService)` 以及当前活动标签 kind 与 id，保证菜单/工具栏/快捷键使用同一份 when 判定口径。

**Section sources**
- [MenuBar.tsx:1-114](file://ui/src/shell/MenuBar.tsx#L1-L114)
- [ToolBar.tsx:1-37](file://ui/src/shell/ToolBar.tsx#L1-L37)
- [TabBar.tsx:1-191](file://ui/src/shell/TabBar.tsx#L1-L191)
- [ContextMenu.tsx:1-65](file://ui/src/shell/ContextMenu.tsx#L1-L65)

## 会话模型与作用域覆盖树

### 会话类型 SessionKind

`SessionKind` 是当前支持的会话类型联合类型，包括 `folder-compare`、`text-compare`、`table-compare`、`hex-compare`、`picture-compare`、`folder-sync`、`folder-merge`、`text-merge`、`text-edit`。`SESSION_KINDS` 是同名 readonly 数组，用于 isSessionKind 校验与 MRU paths key；`KIND_META` 提供标题、图标、预期阶段与 `implemented` 标记，供主页大按钮与 `ViewRegistry` 消费。

**Section sources**
- [model.ts:20-80](file://ui/src/session/model.ts#L20-L80)

### 五层 SettingsScope 与覆盖树

设置作用域为 `SettingsScope = 'session' | 'parent-pair' | 'parent-kind' | 'kind' | 'global'`。读取端按顺序逐层合并：

| 优先级 | 作用域 | 数据来源 |
|---|---|---|
| 低 | global | settings.json 全局设置 |
| | kind | session-defaults.json 中的类型默认 |
| | parent-kind | 父会话中该类型所有文件的覆盖 |
| | parent-pair | 父会话中这对文件的覆盖 |
| 高 | session | 会话实例 overrides |

`resolveEffective` 对每一层进行浅两层深合并（组内键级覆盖），同时记录每个组的最终来源形成 `OriginMap`；`mergeTrees` 是通用的两棵树合并工具；`applyPatchToLayer` 支持用 `undefined` 表示删除覆盖项，回落继承值；`availableScopes(hasParent)` 在没有父会话时隐藏 `parent-pair` 与 `parent-kind`。

```mermaid
flowchart LR
    G["global<br/>settings.json"] --> K["kind<br/>session-defaults.json"]
    K --> PK["parent-kind<br/>父会话全部文件"]
    PK --> PP["parent-pair<br/>父会话这对文件"]
    PP --> S["session<br/>会话 overrides"]
    G --> Result["生效设置 EffectiveSettings"]
    K --> Result
    PK --> Result
    PP --> Result
    S --> Result
```

**图表来源**
- [scopes.ts:1-119](file://ui/src/session/scopes.ts#L1-L119)
- [model.ts:80-140](file://ui/src/session/model.ts#L80-L140)

### 持久化与 MRU

会话数据保存在四个单一 JSON 文档中：

| 文件 | 内容 |
|---|---|
| `sessions.json` | 会话树（`SessionsDoc`：`folders`、`rootFolderIds`、`sessions`）+ 会话层 overrides |
| `session-defaults.json` | 每类会话的默认设置 |
| `settings.json` | 全局程序选项 |
| `state.json` | 程序状态，包含 MRU（最近命名会话 `mru.sessions`、每类会话最近路径 `mru.paths`、上限 `mru.max`）与 `ui` 显示状态 |

原子写协议先复制现有内容为 `.bak`，再写入临时文件并 fsync，最后 rename 覆盖目标；失败时目标与 `.bak` 均保持旧值。读取恢复按“主文件 → .bak → 失败”判定，分别产出 `primary`、`backup`、`lost` 三种来源并携带错误信息，供 `AppShell` 提示用户。

`pushMru(list, item, max)` 实现新条目置顶、去重并按 `max` 截断；`normalizePathInput` 去除首尾空白并保持相对路径语义。

```mermaid
stateDiagram-v2
    [*] --> ReadPrimary : 打开数据文件
    ReadPrimary --> PrimaryOK : 解析成功
    ReadPrimary --> ParseError : 解析失败
    ParseError --> TryBackup : 读取 .bak
    TryBackup --> BackupOK : 解析成功
    TryBackup --> Lost : .bak 也失败
    PrimaryOK --> UseDoc("使用文档")
    BackupOK --> UseDoc
    Lost --> NewEmpty("新建空文档并提示")
    UseDoc --> [*]
    NewEmpty --> [*]
```

**图表来源**
- [storage.ts:1-114](file://ui/src/session/storage.ts#L1-L114)

**Section sources**
- [model.ts:80-200](file://ui/src/session/model.ts#L80-L200)
- [storage.ts:1-114](file://ui/src/session/storage.ts#L1-L114)

## 设置对话框与文件格式页

### SettingsDialog

`SettingsDialog` 是 FR-SES-002 的对话式设置界面，行为要点：

- 左侧分页导航，来自 `SETTINGS_PAGES`；
- 底部作用域下拉，由 `page.scope` 决定可用选项；会话相关页面在无 `sessionTabId` 时回退到 `kind`；
- 右侧“生效预览”面板按所选草稿层叠加后调用 `resolveEffective` 展示，并标注继承来源；
- 编辑处于草稿模式，点击“应用”才调用 `sessionService.writeOverride(scope, effectiveKind, sessionTabId, draft.values)` 落盘。

对于结构化页面（`custom === 'fileFormats' | 'compareRules'`），`draft.values['fileFormats']` 与 `draft.values['compareRules']` 会先回填 `defaultFileFormatsState()` 与 `defaultCompareRulesState()` 的缺失字段，再由专用组件受控读写。`FileFormatsPage` 只负责视图值与 onChange；规则页由 `CompareRulesPage` 渲染（对应 `rulesModel.ts`）。

```mermaid
sequenceDiagram
    participant U as "用户"
    participant D as "SettingsDialog"
    participant DS as "DraftState"
    participant S as "SessionService"

    U->>D: 切换作用域 / 修改字段
    D->>DS: 更新 drafts[pageId:scope]
    D->>D: useMemo 计算 preview（mergeTrees 后 resolveEffective）
    U->>D: 点击“应用”
    D->>S: writeOverride(scope, kind, tabId, values)
    S-->>D: Promise.resolve
    D->>DS: 删除该 scope 草稿
    D->>D: setNotice(S.settings.applied)
```

**图表来源**
- [SettingsDialog.tsx:1-200](file://ui/src/shell/settings/SettingsDialog.tsx#L1-L200)
- [scopes.ts:1-119](file://ui/src/session/scopes.ts#L1-L119)

**Section sources**
- [SettingsDialog.tsx:1-200](file://ui/src/shell/settings/SettingsDialog.tsx#L1-L200)
- [settingsSchema.ts:1-200](file://ui/src/shell/settings/settingsSchema.ts#L1-L200)

### 设置 Schema 与分页

`settingsSchema.ts` 定义了 `FieldDef`、`FieldType`、`SettingsPage`，并把比较页、同步页、通用页、文件格式页、比较规则页集中声明。页面字段按 `group.key` 落入 `SettingsTree`；未交付字段用 `phaseNote` 标注。

| 页面 | id | scope | 说明 |
|---|---|---|---|
| 比较 | `compare` | session-scoped | mtime 容差、内容比较模式与方法 |
| 同步 | `sync` | session-scoped | 同步方法、删除同步、空目录（P8 占位） |
| 通用 | `general` | app | 启动主页、关闭最后一页、保存确认、会话面板 |
| 文件格式 | `fileFormats` | app | custom 与 builtinOverrides 两个持久化键 |
| 比较规则 | `compareRules` | session-scoped | 重要性开关 + 元素勾选 + 格式绑定 |

**Section sources**
- [settingsSchema.ts:1-200](file://ui/src/shell/settings/settingsSchema.ts#L1-L200)

### 文件格式页与运行时

`FileFormatsPage` 渲染有序格式列表（顺序即匹配优先级，首个生效），列包括序号、启用、id、掩码、视图类型、语法元素。被更高序号遮蔽的项以红标显示；自定义格式行支持语法元素编辑、启用切换与掩码文本解析。导入导出走 BC 风格格式包（`.bcpack` / JSON 载体），错误信息以页底消息行展示。

`formatsRuntime.ts` 暴露 `effectiveFormatsFromSettings()`，它从全局设置读取 `fileFormats` 组并与 `defaultFileFormatsState()` 合并后交给 `effectiveFormats`；若获取失败则直接回退到内置表，确保文件打开不被损坏的设置阻断。

```mermaid
flowchart TD
    Start(["effectiveFormatsFromSettings()"]) --> TryRead["读取全局 fileFormats"]
    TryRead --> Ok{"是否成功？"}
    Ok -->|是| Merge["合并 default + overlay"]
    Ok -->|否| Fallback["使用 defaultFileFormatsState"]
    Merge --> Apply["effectiveFormats(state)"]
    Fallback --> Apply
    Apply --> Return(["返回 FileFormatSpec[]"])
```

**图表来源**
- [formatsRuntime.ts:1-20](file://ui/src/shell/settings/formatsRuntime.ts#L1-L20)
- [FileFormatsPage.tsx:1-200](file://ui/src/shell/settings/FileFormatsPage.tsx#L1-L200)

**Section sources**
- [FileFormatsPage.tsx:1-200](file://ui/src/shell/settings/FileFormatsPage.tsx#L1-L200)
- [formatsRuntime.ts:1-20](file://ui/src/shell/settings/formatsRuntime.ts#L1-L20)
- [rulesModel.ts](file://ui/src/shell/settings/rulesModel.ts)

## 主题与国际化

### 主题色板

`theme/palette.ts` 集中管理差异配色语义，对齐附录 C 约定：

- 黑 = 相同；
- 灰 = 未知/较旧；
- 紫 = 孤立；
- 红 = 较新/不同（重要差异）；
- 蓝 = 不重要差异；
- 青绿 = 被过滤器隐藏；
- 黄 = 未扫描文件夹。

色板分为 `lightTokens` 与 `darkTokens`，`ThemeTokens` 接口统一描述基础 token、目录状态色、行底纹、编辑器色、概览条色。`applyTheme(tokens)` 把所有 token 以 `--aic-*` 形式写入 `document.documentElement.style`；若环境不存在 `document`（如 Node 单测）直接返回。

`global.css` 通过 `:root` 预定义浅色默认值，并兼容旧组件使用的短变量名（`--bg`、`--fg`、`--border`、`--editor-bg`、`--accent` 等），避免表格/合并视图回退到硬编码颜色。`AppShell` 在挂载时调用 `applyTheme()`。

```mermaid
classDiagram
    class ThemeTokens {
        +bg
        +bgPanel
        +bgRaised
        +border
        +text
        +textDim
        +accent
        +accentSoft
        +danger
        +statusSame
        +statusOlder
        +statusOrphan
        +statusDiff
        +statusFiltered
        +statusUnscanned
        +statusError
        +rowBgDiff
        +rowBgUnimportant
        +rowBgAbsent
        +editorBg
        +editorText
        +inlineDiffMark
        +gutterImportant
        +gutterUnimportant
        +gutterAbsent
        +overviewEqual
        +overviewDiff
        +overviewUnimportant
        +overviewAbsent
    }
    class palette {
        +lightTokens ThemeTokens
        +darkTokens ThemeTokens
        +applyTheme(tokens) void
    }
    palette --> ThemeTokens : "导出"
```

**图表来源**
- [palette.ts:1-167](file://ui/src/theme/palette.ts#L1-L167)

**Section sources**
- [palette.ts:1-167](file://ui/src/theme/palette.ts#L1-L167)
- [global.css:1-200](file://ui/src/theme/global.css#L1-L200)

### 国际化

字符串文案集中放在 `strings.ts`，并通过常量 `S` 在各组件中消费。当前已出现的用法包括：

- `S.app.homeTab`、`S.app.closeTab`、`S.app.closeOthers`、`S.app.pinTab`、`S.app.unpinTab`、`S.app.detachTab`、`S.app.newTab`；
- `S.menu.*`（app/session/file/edit/action/search/window/tools/help、docs、toolbarHint、noCommands）；
- `S.tab.merge3TitleSuffix`、`S.tab.hexTitleSuffix`；
- `S.session.closeGuardTitle`、`S.session.closeGuardContentTitle`；
- `S.settings.title`、`S.settings.applyFail`、`S.settings.applied`，以及 `S.settings.formats.*`。

这种按模块前缀组织的字符串常量使菜单翻译、表单标签与提示文案保持单一来源，便于后续接入 i18n 层替换取值逻辑。

**Section sources**
- [TabBar.tsx:1-191](file://ui/src/shell/TabBar.tsx#L1-L191)
- [MenuBar.tsx:1-114](file://ui/src/shell/MenuBar.tsx#L1-L114)
- [SettingsDialog.tsx:1-200](file://ui/src/shell/settings/SettingsDialog.tsx#L1-L200)

## 开发与构建流程

### pnpm 脚本总览

| 脚本 | 命令 | 说明 |
|---|---|---|
| `dev` | `vite` | 启动 Vite dev server（端口 5173） |
| `build` | `tsc -b && vite build` | 先编译 TypeScript，再打包 |
| `preview` | `vite preview` | 预览生产产物 |
| `test` | `vitest run` | 执行单测 |
| `test:watch` | `vitest` | watch 模式 |
| `e2e:engine` | `scripts/e2e-engine.mjs` | 引擎端到端验收 |
| `verify:demo` | `scripts/verify-demo-assets.mjs` | 演示素材完整性校验 |
| `lint` | `eslint .` | 代码检查（跳过 protocol/generated 与 scripts） |
| `format` | `prettier --write ...` | 格式化 src 下 ts/tsx/css |
| `format:check` | `prettier --check ...` | 只检查不修改 |
| `tauri` | `tauri` | 转发给 Tauri CLI，包含 `pnpm tauri dev`、`pnpm tauri build` |

**Section sources**
- [package.json:1-61](file://ui/package.json#L1-L61)

### Vite 与 Tauri 构建细节

`vite.config.ts` 的要点：

- 插件为 `@vitejs/plugin-react`；
- dev server 固定端口 5173、`strictPort: true`，`host` 取自 `TAURI_DEV_HOST`；
- HMR 在非 Tauri 环境不强制 host/port，仅在设了环境变量时使用 ws 协议的 5174 端口；
- 忽略 `**/src-tauri/**` 的变更监听；
- 生产构建 target 按平台区分：Windows 使用 `chrome105`，其余使用 `safari13`，以匹配 Tauri 2 的 WebView 基线；
- `minify` 由 `TAURI_ENV_DEBUG` 控制，sourcemap 同样由该变量决定是否生成；
- chunkSizeWarningLimit 调为 1500，适配大包场景。

```mermaid
flowchart LR
    Src["src/*.ts*"] --> TS["tsc -b"]
    TS --> ViteBuild["vite build"]
    ViteBuild --> Output["dist/"]
    Output --> Tauri["Tauri 打包 / 运行"]
```

**图表来源**
- [vite.config.ts:1-34](file://ui/vite.config.ts#L1-L34)
- [package.json:1-61](file://ui/package.json#L1-L61)

**Section sources**
- [vite.config.ts:1-34](file://ui/vite.config.ts#L1-L34)
- [vitest.config.ts:1-14](file://ui/vitest.config.ts#L1-L14)

## 新增一个视图注册的步骤示例

假设要新增一个名为 `my-session` 的会话类型视图。基于现有代码结构，推荐按以下步骤操作：

1. **确定会话类型与作用域**  
   在 `model.ts` 的 `SessionKind` 联合类型中添加 `'my-session'`，并在 `SESSION_KINDS`、`KIND_META` 中补齐 title、icon、phase、implemented。这是所有下游（视图注册、MRU path key、会话树类型）的共同依据。

2. **注册视图插件**  
   在 `viewRegistry.ts` 的 `defs` 数组中添加一个描述对象，声明 order、caps（panes、editable、reports、layoutSwitch）和 commands。若视图尚未实现，保持 `implemented: false`，让 `KIND_META` 中的 phase 成为 tooltip 内容。注意 `id` 取 `d.kind`。

3. **补充视图组件与路由**  
   在 `src/views/` 下新增 `my-session/MySessionView.tsx`；同时在 `AppShell.tsx` 中 import 并把它挂到当前标签的视图渲染分支中。若希望它在主会话规格中被识别，还需要在 shell 层的会话规格判断处增加 `kind === 'my-session'` 分支。

4. **在窗口/标签 slice 中提供打开入口**  
   参考 `sliceWindowsTabs.ts` 里的 `openMerge3Tab`、`openHexTab`，新增 `openMySessionTab(...)`，使用 `nextTabId('my-session')` 生成 id，写入 `Tab.kind === 'my-session'`、标题、以及必要的 `sessionLink` 或引擎会话 id。

5. **声明命令与可用性门控**  
   如果该视图需要专属命令（保存、锁定、查找等），在 `defs.commands` 中追加命令 id，并确保 `commandRegistry` 中存在对应注册项；`when` 函数中根据 `activeTabKind === 'my-session'` 控制启用。

6. **补单测与字符串**  
   参照同类视图的 `*.test.ts` 或 `*.test.tsx` 补充行为用例；涉及用户可见文案时在 `strings.ts` 以 `S.xxx` 形式补充键名。

```mermaid
flowchart TD
    Kind["在 model.ts 扩展 SessionKind"] --> Reg["在 viewRegistry defs 中注册插件"]
    Reg --> Component["实现 MySessionView.tsx 并在 AppShell 中使用"]
    Component --> Open["在 sliceWindowsTabs 新增 openXxxTab"]
    Open --> Command["声明 commands 并在命令注册表中补齐"]
    Command --> Test["补充单测与 strings.ts 文案"]
```

[此流程图描述的是跨文件协作方式，不映射某一段单一代码结构]

## 故障排查指南

| 现象 | 可能原因 | 定位位置 |
|---|---|---|
| 设置对话框不出现或报错 | `setNoticeSink` 未赋值导致 `notice` 不可用 | `AppShell` 的快捷键引擎副作用 |
| 文件名损坏后没有恢复提示 | `sessionService.init()` 未处理 `report.recoveredFromBackup`/`lost` | `AppShell` 的 init notice 副作用 |
| 原生菜单点击无响应且无日志 | native-menu-event 监听或 enable 同步失败 | `AppShell` 的 `isMacTauriRuntime` 条件分支 |
| 文件格式页导入报错但没有提示 | `importFormatPack` 返回值 ok=false 未进入 else | `FileFormatsPage.doImport` |
| 打开文件时格式列表异常 | 全局设置 `fileFormats` 解析失败且回退未生效 | `formatsRuntime.effectiveFormatsFromSettings` |
| 视图在主屏置灰不可用 | `KIND_META.implemented` 为 false | `viewRegistry.createDefaultRegistry` |
| 设置无法持久化或落盘失败 | `writeOverride` 抛出未被 catch | `SettingsDialog.apply` |
| 关闭窗口后仍残留编辑状态 | 标签未先进入 closing 只读 | `markTabsClosing` 与 `cleanupTabEngines` |
| 单测引入 CodeMirror 变慢或失败 | vitest config globals=false 但未排除 CM 模块 | `vitest.config.ts` |
| 构建产线报 target 不兼容 | TAURI_ENV_PLATFORM 未正确传递 | `vite.config.ts` build.target |

**Section sources**
- [AppShell.tsx:1-200](file://ui/src/shell/AppShell.tsx#L1-L200)
- [FileFormatsPage.tsx:1-200](file://ui/src/shell/settings/FileFormatsPage.tsx#L1-L200)
- [formatsRuntime.ts:1-20](file://ui/src/shell/settings/formatsRuntime.ts#L1-L20)
- [viewRegistry.ts:1-200](file://ui/src/shell/viewRegistry.ts#L1-L200)
- [sliceWindowsTabs.ts:1-200](file://ui/src/shell/sliceWindowsTabs.ts#L1-L200)
- [vitest.config.ts:1-14](file://ui/vitest.config.ts#L1-L14)
- [vite.config.ts:1-34](file://ui/vite.config.ts#L1-L34)

## 结论

`ui` 模块以“注册表 + slice + schema”三个抽象贯穿整个前端：

- `ViewRegistry` 把会话类型的能力、命令、图标和实现阶段统一为一个可枚举的元数据面，主页与设置都能据此派生，而无需在每个消费者里硬编码会话种类；
- Zustand slice 把窗口、标签、会话和 UI 状态拆成清晰边界，窗口关闭与标签拖拽的生命周期集中在 `sliceWindowsTabs.ts`，`AppShell` 负责跨子系统的副作用编排；
- `settingsSchema.ts` 与 `SettingsDialog` 配合 `scopes.ts` 的作用域合并机制，实现了“只存覆盖项 + 多层生效预览”的可审计设置体系，并把复杂的结构与规则页面分离到专用编辑器组件。

对于后续扩展，建议坚持三条原则：新增会话类型先在 `model.ts` 声明，再在 `viewRegistry.ts` 注册元数据，最后补充视图组件与打开入口；所有用户可见文案统一走 `strings.ts`；对持久化改动沿用 `ParseError` + `recoverWithBackup` + atomic write plan 的既有协议，避免因格式演进破坏历史会话与备份。