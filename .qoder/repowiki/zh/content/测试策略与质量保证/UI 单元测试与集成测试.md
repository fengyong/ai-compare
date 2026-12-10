# UI 单元测试与集成测试

<cite>
**本文引用的文件**
- [vitest.config.ts](file://ui/vitest.config.ts)
- [package.json](file://ui/package.json)
- [e2e-engine.mjs](file://ui/scripts/e2e-engine.mjs)
- [mockTransport.ts](file://ui/src/ipc/mockTransport.ts)
- [mockEngine.test.ts](file://ui/src/ipc/mockEngine.test.ts)
- [model.test.ts](file://ui/src/session/model.test.ts)
- [sessionLifecycle.test.ts](file://ui/src/shell/sessionLifecycle.test.ts)
- [shortcuts.test.ts](file://ui/src/shell/shortcuts.test.ts)
- [closeGuardFlow.test.ts](file://ui/src/shell/closeGuardFlow.test.ts)
- [TextCompareView.test.tsx](file://ui/src/views/text-compare/TextCompareView.test.tsx)
- [FolderCompareView.dom.test.tsx](file://ui/src/views/folder-compare/FolderCompareView.dom.test.tsx)
- [SessionTreePanel.dom.test.tsx](file://ui/src/views/home/SessionTreePanel.dom.test.tsx)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构与测试入口](#项目结构与测试入口)
3. [Vitest 配置与测试匹配策略](#vitest-配置与测试匹配策略)
4. [测试分层模型](#测试分层模型)
5. [关键测试目录职责](#关键测试目录职责)
6. [运行方式](#运行方式)
7. [新增用例的最佳实践](#新增用例的最佳实践)
8. [常见问题与排查](#常见问题与排查)
9. [总结](#总结)

## 引言

UI 层的测试体系围绕“纯函数优先、状态次之、组件最后”的分层原则构建：`lib` 下的算法与数据转换放在最内层，`session` 与 `shell` 的 Zustand slice / 服务逻辑处于中间层，而所有依赖 DOM、React、CodeMirror 或 Tauri 渲染路径的用例都放在外层。外层用例统一使用 `.dom.test.tsx` 命名，并通过 `@vitest-environment jsdom` 声明启用浏览器 DOM 环境。真实引擎交互则通过 `pnpm e2e:engine` 启动 `ai-engine` 进程完成 NDJSON JSON-RPC 端到端验收。

这份文档以代码仓库中的现有实现为依据，整理 Vitest 配置、`.dom.test.` 与 `.test.` 的匹配边界、各测试目录的职责、运行命令、新增用例规范以及常见问题处理方式。

## 项目结构与测试入口

测试根目录是 `ui`。源代码位于 `ui/src`，与之并列的是配置文件 `ui/vitest.config.ts`、脚本入口 `ui/scripts/e2e-engine.mjs`，以及 `ui/package.json` 中定义的脚本命令。

```mermaid
graph TB
    package_json["ui/package.json<br/>测试与构建脚本"] --> vitest_config["ui/vitest.config.ts<br/>Vitest 环境"]
    vitest_config --> unit_tests["ui/src/**/<*.test.ts*>"]
    vitest_config --> dom_tests["ui/src/**/<*.dom.test.tsx"]
    package_json --> e2e_script["ui/scripts/e2e-engine.mjs<br/>ai-engine 端到端脚本"]
    e2e_script --> engine_binary["target/debug/ai-engine"]
    engine_binary --> stdio_protocol["NDJSON JSON-RPC 协议链路"]
```

**图表来源**
- [package.json:1-61](file://ui/package.json#L1-L61)
- [vitest.config.ts:1-14](file://ui/vitest.config.ts#L1-L14)
- [e2e-engine.mjs:1-20](file://ui/scripts/e2e-engine.mjs#L1-L20)

包定义提供了三类核心入口：`pnpm test`（Vitest 全量运行）、`pnpm test:watch`（监听模式），以及 `pnpm e2e:engine`（真实引擎端到端脚本）。devDependencies 中引入了 `vitest`、`jsdom`、`@testing-library/dom`、`@testing-library/react`、`typescript` 和 `vite`。

**章节来源**
- [package.json:1-61](file://ui/package.json#L1-L61)
- [vitest.config.ts:1-14](file://ui/vitest.config.ts#L1-L14)

## Vitest 配置与测试匹配策略

`ui/vitest.config.ts` 定义了测试运行器的全局行为，其重点不是默认启用 jsdom，而是把默认环境设为 `node`。这一点决定了：**只有显式声明 `// @vitest-environment jsdom` 的文件才会进入 JSDOM**。

| 配置项 | 当前值 | 含义 |
|---|---|---|
| `environment` | `node` | 默认在 Node 环境运行；不包含浏览器 API |
| `include` | `src/**/*.test.ts`、`src/**/*.test.tsx`、`tests/**/*.test.ts` | 只扫描这些路径中的测试文件 |
| `fsModuleCachePath` | `.vitest-fs-cache` | 模块缓存放在 ui 目录内 |
| `globals` | `false` | 不注入全局变量 |

需要注意的是，`include` 同时接受 `.test.ts`、`.test.tsx` 与 `.dom.test.tsx`。**`.dom.test.` 不会自动获得特殊环境，它只是更具体的文件名约定**：真正决定是否加载 React、DOM、ResizeObserver 等浏览器能力的仍然是文件顶部的 `@vitest-environment jsdom` 注释。当前仓库中已经存在的 DOM 测试包括 `TabBar.dom.test.tsx`、`SessionTreePanel.dom.test.tsx`、`FolderSyncView.dom.test.tsx`、`Merge3View.dom.test.tsx`、`FolderCompareView.dom.test.tsx` 和 `FolderMergeView.dom.test.tsx`。

```mermaid
flowchart TD
    start(["Vitest 扫描 src 下测试"]) --> match_name{"文件名是否匹配 include"}
    match_name -->|"否"| skip["跳过"]
    match_name -->|"是"| env_default{"文件头是否有 jsdom 声明"}
    env_default -->|"否"| node_env["Node 环境运行"]
    env_default -->|"是"| jsdom_env["JSDOM 环境运行"]
    node_env --> pure_or_slice["适合纯函数与 Zustand slice"]
    jsdom_env --> component_test["适合 React、CM6、菜单与树视图"]
```

**图表来源**
- [vitest.config.ts:1-14](file://ui/vitest.config.ts#L1-L14)
- [PackageDevDeps["ui/package.json devDependencies"]

**章节来源**
- [vitest.config.ts:1-14](file://ui/vitest.config.ts#L1-L14)
- [package.json:40-61](file://ui/package.json#L40-L61)

## 测试分层模型

项目内部没有统一的测试框架约束，但现有代码形成清晰的四层模型。

第一层是**纯函数与数据模型测试**，主要位于 `ui/src/lib/*` 和 `ui/src/protocol/client.test.ts`。例如 `clipboardStore.test.ts`、`encodings.test.ts`、`findCore.test.ts`、`inlineDiffCore.test.ts`、`lineDiffCore.test.ts`、`demoSeed.test.ts`、`env.test.ts` 等，这些用例不需要 DOM，执行速度最快，也最容易保持确定性。

第二层是 **Zustand slice 与 session 状态测试**，位于 `ui/src/session` 与 `ui/src/shell`。`session/model.test.ts` 覆盖会话文档解析、序列化往返、未知 kind 前向兼容、MRU 结构容错等；`session/service.test.ts`、`session/storage.test.ts`、`session/scopes.test.ts`、`session/storageAdapter.test.ts` 分别对应服务、持久化、作用域和存储适配器；`shell/storeWindows.test.ts`、`shell/clipboardActions.test.ts`、`shell/menuModel.test.ts`、`shell/viewRegistry.test.ts`、`shell/textOpenRules.test.ts`、`shell/settings/*` 下的 `formatsModel.test.ts`、`formatsRuntime.test.ts`、`rulesModel.test.ts`、`settingsPages.test.ts` 覆盖命令、设置和 shell 状态。

第三层是**命令、快捷键与菜单模型**，集中在 `ui/src/shell`。`commands.ts` 提供命令注册表，`shortcutEngine.ts` 与 `shortcuts.ts` 提供键位绑定、冲突检测与分发，`menuModel.ts` 提供菜单模型。`shell/shortcuts.test.ts` 覆盖了修饰符解析、大写主键、Mac Cmd 别名、方向键、冲突确认、`when` 门控、按活动视图分流等细节。`closeGuardFlow.test.ts` 和 `sessionLifecycle.test.ts` 则属于跨 slice 的完整流程回归。

第四层是**组件与 DOM 测试**，包括 `views` 下的文本比较、文件夹对比、三路合并、十六进制、同步会话、合并会话以及 home 下的会话树面板。其中 `TextCompareView.test.tsx` 虽然采用 `.tsx`，但其顶部同样标注了 jsdom，并且对 `../../ipc/engineProcess` 做了 `vi.mock`；这类用例更接近“组件集成”，因为它是基于真实 CodeMirror 实例进行断言。

```mermaid
graph LR
    pure["纯函数：<br/>lib/*/*.test.ts"] --> slice["状态层：<br/>session/*.test.ts<br/>shell/*.test.ts"]
    slice --> command["命令与快捷键：<br/>shell/shortcuts.test.ts<br/>shell/menuModel.test.ts<br/>shell/settings/*"]
    command --> flow["端到端流程：<br/>sessionLifecycle.test.ts<br/>closeGuardFlow.test.ts"]
    slice --> dom["组件 DOM：<br/>*.dom.test.tsx<br/>TextCompareView.test.tsx"]
    pure --> protocol["协议客户端：<br/>protocol/client.test.ts"]
```

**图表来源**
- [package.json:1-61](file://ui/package.json#L1-L61)
- [model.test.ts:1-10](file://ui/src/session/model.test.ts#L1-L10)
- [shortcuts.test.ts:1-10](file://ui/src/shell/shortcuts.test.ts#L1-L10)

**章节来源**
- [package.json:1-61](file://ui/package.json#L1-L61)
- [model.test.ts:1-171](file://ui/src/session/model.test.ts#L1-L171)
- [shortcuts.test.ts:1-217](file://ui/src/shell/shortcuts.test.ts#L1-L217)
- [sessionLifecycle.test.ts:1-30](file://ui/src/shell/sessionLifecycle.test.ts#L1-L30)

## 关键测试目录职责

### ipc：协议与 mockEngine 交互

`ui/src/ipc` 下的测试面向“传输层 → MockEngine → RpcClient”这条进程内双工链路。`mockTransport.ts` 实现 `Transport`，用 `queueMicrotask` 把发送请求投递给 `MockEngine.receive`，并把引擎产出的行异步回传给客户端；这样可以在浏览器或 Node 中模拟跨进程延迟和应答顺序。`mockEngine.ts` 提供 TypeScript 实现的协议子集，错误码与真实 `ai-protocol error.rs` 对齐，包括方法不存在、参数非法、会话不存在与会话存在等。

`mockEngine.test.ts` 的重点是协议面集成测试，而非简单函数输入输出。它覆盖了 `dir/open` 先行返回会话信息、`dir/delta` 分批推送且 `rev` 单调递增、批次收尾时 `hasMore=false`，以及 `text/lines` 分页与 `done` 语义；还覆盖了 `text/inlineDiff` 的 section 懒计算、绝对行号区间校验、替换/插入/删除 span 的成对关系、无效 section 返回 `-32602 INVALID_PARAMS`，Unicode scalar 口径的 emoji 边界，以及 `session/close` 幂等性与关闭后的 `SESSION_NOT_FOUND(410)`。

```mermaid
sequenceDiagram
    participant Test as "mockEngine.test.ts"
    participant Client as "RpcClient"
    participant Transport as "MockTransport"
    participant Engine as "MockEngine"
    participant Store as "clipboardStore"

    Test->>Client: 创建客户端并等待 ready
    Test->>Client: request dir/open
    Client->>Transport: send("dir/open")
    Transport->>Engine: receive("dir/open")
    Engine-->>Transport: "dir/open" 应答
    Transport-->>Client: 派发应答
    Client-->>Test: 返回 sessionId、rowCount、scanState
    Test->>Client: on("dir/delta") 收批
    Engine->>Engine: 生成多轮 upsert
    Engine-->>Client: rev 单调递增的 delta 通知
    Test->>Client: request text/sections / text/inlineDiff
    Engine->>Engine: 按 section 计算 inline diff
    Engine-->>Test: 段内绝对行号 + spans
    Test->>Client: session/close
    Client->>Engine: 关闭幂等
    Engine-->>Test: 后续访问返回 SESSION_NOT_FOUND(410)
```

**图表来源**
- [mockTransport.ts:1-51](file://ui/src/ipc/mockTransport.ts#L1-L51)
- [mockEngine.test.ts:1-15](file://ui/src/ipc/mockEngine.test.ts#L1-L15)

**章节来源**
- [mockTransport.ts:1-51](file://ui/src/ipc/mockTransport.ts#L1-L51)
- [mockEngine.test.ts:1-200](file://ui/src/ipc/mockEngine.test.ts#L1-L200)

### session：model、service、storage

`session/model.test.ts` 主要覆盖会话文档模型。它验证 `SESSION_KINDS` 数量与 `KIND_META` 元信息阶段标记、`isSessionKind` 的类型判定、`newSessionId` 的唯一性和前缀、完整文档序列化往返，以及容错场景：字段缺失时补齐默认值、folderId 指向不存在的文件夹时置空、无 `rootFolderIds` 时推导根、非法 JSON 抛出 `ParseError`、未知 kind 会话被安全丢弃。它还覆盖了 MRU 结构缺失、max 默认值和 `parseKindDefaultsDoc` 只接收已知 kind。最后一组用例关注三路会话的 base 路径：base 与 left/right 一起往返、两路会话不得补出 base、空串或非字符串 base 走缺省分支。这保证了旧文件或手动编辑文件不会导致重开后 base 被误覆盖。

**章节来源**
- [model.test.ts:1-171](file://ui/src/session/model.test.ts#L1-L171)

### shell：lifecycle、reopen、spec、windows、shortcuts、closeGuardFlow

`shell/sessionLifecycle.test.ts` 是对引擎会话生命周期的深度回归测试。它要求 `tabSessionId` 能提取全部视图种类的会话 id，包括 text、folder、sync、picture、table、hex、merge、merge3，home 标签必须返回 undefined。`cleanupTabEngines` 要在关闭 picture/table/hex/sync/merge 标签时真正调用引擎侧 `session/close`；`rebindSession` 要在引擎重连后更新全部种类的新句柄；脏的命名会话关闭窗口时必须触发关闭确认，而不能静默丢弃。该文件同时引入 `getEngineState`、`retryEngine`、`activeWindowSelector` 与 `resetShellForTest`，说明它属于跨 store、跨 tab 的集成型回归。

`closeGuardFlow.test.ts` 回归 R3-05 关闭保护：未落盘的文本编辑必须可靠拦截关闭。它先通过 `seedModel` 构造带 `modifiedSides` 的文本会话，再通过 `markContentDirty` 打上内容脏标记，然后调用 `closeTab` 并断言进入 `closeGuard`。成功保存关闭时要按脏侧写入、清理标签和内容缓存、清除 `closeGuard`；保存失败时应保留标签、保留编辑、提示用户且不绕过守卫。引擎缺少 `text/save` 能力时不能静默关闭，缺少本地缓存模型时 `saveContentForTab` 也必须拒绝执行。`「取消」` 保留脏标记，`「丢弃」` 才删除标签，这是守护用户数据的闭环断言。

`shell/shortcuts.test.ts` 覆盖 `parseBinding`、`formatBinding`、`eventMatches`、`findConflicts`、`defaultBindingConflicts`、`commandRegistry.list/get/defaultKeyConflicts`、`createShortcutEngine.resolveCommand/runCommand/rebind`。它尤其强调 Ctrl/Cmd 别名、大小写主键、方向键映射到 `Left`/`Right`/`Up`/`Down`、`Ctrl+L/R` 按 `activeTabKind` 分流到目录或文本操作、`when` 门控、冲突拒绝与确认放行。

`sessionSpecs.test.ts`、`viewRegistry.test.ts`、`textOpenRules.test.ts`、`clipboardActions.test.ts`、`menuModel.test.ts`、`storeWindows.test.ts` 共同构成 shell 的规格、视图注册、打开规则、剪贴板动作、菜单和窗口 store 的单元/集成断言。

```mermaid
flowchart TD
    close(["用户关闭标签"]) --> hasDirty{"是否存在未落盘编辑"}
    hasDirty -->|"否"| immediateClose["直接关闭"]
    hasDirty -->|"是"| enterGuard["进入 closeGuard"]
    enterGuard --> choice{"用户选择"}
    choice -->|"保存"| checkSaveCap{"引擎支持 text/save"}
    checkSaveCap -->|"是"| saveDirty["按脏侧写盘"]
    saveDirty --> saveOk{"写盘成功？"}
    saveOk -->|"是"| removeTab["删除标签并清理缓存"]
    saveOk -->|"否"| noticeErr["显示错误并保留编辑"]
    checkSaveCap -->|"否"| noticeMissing["提示 capability 缺失并保留标签"]
    choice -->|"丢弃"| discardEdit["丢弃编辑"]
    discardEdit --> removeTab
    choice -->|"取消"| keepDirty["保留标签与脏标记"]
```

**图表来源**
- [closeGuardFlow.test.ts:1-40](file://ui/src/shell/closeGuardFlow.test.ts#L1-L40)

**章节来源**
- [sessionLifecycle.test.ts:1-200](file://ui/src/shell/sessionLifecycle.test.ts#L1-L200)
- [closeGuardFlow.test.ts:1-200](file://ui/src/shell/closeGuardFlow.test.ts#L1-L200)
- [shortcuts.test.ts:1-217](file://ui/src/shell/shortcuts.test.ts#L1-L217)

### views：渲染与交互测试

`views/text-compare/TextCompareView.test.tsx` 是体积较大的组件级回归：它使用 `@vitest-environment jsdom`，对 `../../ipc/engineProcess` 中的所有引擎方法进行 `vi.mock`，注入 `EngineCapabilities`、文本 sections、行数据和编辑收敛结果，并使用真实 `EditorView` 查找 `.cm-content`。它针对引擎崩溃重放场景设计，要求新会话到来后 UI 内容、脏标记和未落盘编辑能够认领到新句柄。

`views/folder-compare/FolderCompareView.dom.test.tsx` 覆盖文件夹对比面板的展开行为。`beforeEach` 通过 `useShell.setState` 放入 folder tab，向 `dirRowCache` 写入初始 root 行，并对 `openFolder`、`trackSession`、`subscribeDirDelta`、`expandDir` 做 spy。第一个用例点击“全部展开”，断言递归加载 `root`、`root/deep`、`root/deep/deeper`，最终包含 `root/deep/deeper/file`。第二个用例用 `it.each(['collapse', 'unmount'])` 断言在展开在途时被折叠或卸载后不再继续递归，也不会残留展开状态。

`views/home/SessionTreePanel.dom.test.tsx` 覆盖工作包 3B 的会话树面板层行为：保存过的会话出现在树里、带有左右路径提示，双击触发 `openSavedSession`。它通过 `vi.mock('../../session/service')` 替换 `sessionService.getTree`、`getMruSessions`、`subscribe`、`deleteSession`、`setLocked`、`deleteFolder`，从而隔离 service 层的持久化逻辑——这部分已由 `session/service.test.ts` 负责。

其余待验证的 DOM 测试目标是 `Merge3View.dom.test.tsx`、`HexCompareView.test.tsx`、`FolderMergeView.dom.test.tsx`、`FolderSyncView.dom.test.tsx` 及 `TextEditView.test.tsx`；它们应遵循上述两个已有文件所建立的“mock 引擎 + 设置 shell state + testing-library + waitFor”的模式。

```mermaid
graph TB
    subgraph "views DOM 测试目标"
        text_cmp["TextCompareView.test.tsx<br/>编辑器 + sections + 崩溃重放"]
        folder_cmp["FolderCompareView.dom.test.tsx<br/>dirRowCache + expandDir"]
        session_tree["SessionTreePanel.dom.test.tsx<br/>getTree + openSavedSession"]
        merge3_view["Merge3View.dom.test.tsx"]
        hex_view["HexCompareView.test.tsx"]
        merge_folder["FolderMergeView.dom.test.tsx"]
        sync_folder["FolderSyncView.dom.test.tsx"]
        text_edit_view["TextEditView.test.tsx"]
    end
    text_cmp --> engine_mock["mock engineProcess"]
    folder_cmp --> dir_cache["dirRowCache"]
    session_tree --> session_service_mock["mock session/service"]
```

**图表来源**
- [TextCompareView.test.tsx:1-20](file://ui/src/views/text-compare/TextCompareView.test.tsx#L1-L20)
- [FolderCompareView.dom.test.tsx:1-122](file://ui/src/views/folder-compare/FolderCompareView.dom.test.tsx#L1-L122)
- [SessionTreePanel.dom.test.tsx:1-86](file://ui/src/views/home/SessionTreePanel.dom.test.tsx#L1-L86)

**章节来源**
- [TextCompareView.test.tsx:1-200](file://ui/src/views/text-compare/TextCompareView.test.tsx#L1-L200)
- [FolderCompareView.dom.test.tsx:1-122](file://ui/src/views/folder-compare/FolderCompareView.dom.test.tsx#L1-L122)
- [SessionTreePanel.dom.test.tsx:1-86](file://ui/src/views/home/SessionTreePanel.dom.test.tsx#L1-L86)

### settings：命令与菜单模型

`ui/src/shell/settings` 下的 `FileFormatsPage.tsx`、`SettingsDialog.tsx`、`pageStyles.ts`、`settingsSchema.ts` 构成设置页的前端实现。配套的测试是 `formatsModel.test.ts`、`formatsRuntime.test.ts`、`rulesModel.test.ts` 和 `settingsPages.test.ts`。这套测试的意图是确保文件格式 schema、运行时规则与页面数据模型保持一致，避免前端页面与 `settingsSchema.ts` 定义漂移。

**章节来源**
- [shortcuts.test.ts:1-217](file://ui/src/shell/shortcuts.test.ts#L1-L217)

## 运行方式

### 使用 pnpm test 执行全量套件

在 `ui` 目录下，`pnpm test` 等价于 `vitest run`。由于 `include` 默认匹配 `src/**/*.test.ts`、`src/**/*.test.tsx`、`tests/**/*.test.ts`，因此它会自动发现：

- `lib/*/*.test.*`
- `protocol/client.test.ts`
- `session/*.test.*`
- `shell/*.test.ts`
- `shell/settings/*.test.ts`
- 所有 `*.dom.test.tsx`
- 符合模式的 `views` 子目录测试

### 运行单个文件或单个目录

Vitest 支持位置参数定位测试。常用做法是在 `ui` 目录执行：

- 指定单测文件：`pnpm test src/session/model.test.ts`
- 指定目录：`pnpm test src/shell`
- 按名称模糊匹配：`pnpm test --grep "close guard"`
- 观察模式：`pnpm test:watch`

若只想运行 DOM 测试，可用 `--testNamePattern`、`--run` 和文件名后缀配合；如果当前项目需要把所有 `.dom.test.tsx` 从默认集合移除再单独执行，应在 `vitest.config.ts` 中调整 `include` 模式，而不是只在命令行过滤。

### 使用 pnpm e2e:engine 执行真实引擎端到端

`pnpm e2e:engine` 会执行 `ui/scripts/e2e-engine.mjs`。该脚本默认从仓库相对路径读取 `../target/debug/ai-engine`。二进制不存在时，会打印构建提示并退出码 2；构建后，它以 `--stdio` 启动引擎进程，自己维护 NDJSON JSON-RPC 收发、超时、pending map、方法订阅、关闭退避和进程退出等待，退出码为 0 表示通过、1 表示失败。

```mermaid
sequenceDiagram
    participant User as "开发者"
    participant Script as "scripts/e2e-engine.mjs"
    participant Process as "ai-engine 子进程"
    participant Runner as "内置 EngineClient"

    User->>Script: pnpm e2e:engine
    Script->>Script: 校验目标二进制
    Script->>Process: spawn("--stdio")
    Process-->>Script: 进程就绪
    Runner->>Process: initialize
    Runner->>Process: dir/open
    Process-->>Runner: dir/delta 分批
    Runner->>Process: text/open / sections / inlineDiff
    Runner->>Process: dir/mergeScan / plan / execute
    Runner->>Process: report/generate
    Runner->>Process: session/close / shutdown
    Process-->>Runner: 退出
    Script-->>User: 0 通过；1 失败；2 构建未就绪
```

**图表来源**
- [e2e-engine.mjs:1-20](file://ui/scripts/e2e-engine.mjs#L1-L20)

**章节来源**
- [package.json:1-25](file://ui/package.json#L1-L25)
- [e2e-engine.mjs:1-20](file://ui/scripts/e2e-engine.mjs#L1-L20)

## 新增用例的最佳实践

### 分层优先级

1. **纯函数优先**：如果一个判断、解析、转换或 diff 结果可以完全由输入推出，就放在 `lib/*` 或对应业务 module 旁，写成 `.test.ts`。
2. **再写 state**：涉及 Zustand store、session 文档、shell windows 或 shortcuts 的事件分发时，使用 `resetShellForTest` 和 `useShell.setState` 重置状态，再断言副作用。
3. **最后写 component**：只有当用例真正依赖 React 生命周期、DOM 查询、事件冒泡、CodeMirror 视图或测试库断言时，才创建 `.dom.test.tsx`。
4. **最后才是端到端**：与 ai-engine 二进制、文件系统、ZIP 归档或真实 JSON-RPC 时序相关的用例放入 `scripts/e2e-engine.mjs` 或专用的 E2E 脚本。

### DOM 测试写法

已有的三个 DOM 测试都遵循以下模式：

- 文件顶部添加 `// @vitest-environment jsdom`。
- 使用 `@testing-library/react` 的 `render`、`fireEvent`、`waitFor`、`screen`。
- 使用 `beforeEach`、`afterEach`、`cleanup` 管理组件卸载与缓存释放。
- 使用 `vi.mock()` 隔离对外模块，尤其是 `../../ipc/engineProcess`、`../../session/service`。
- 通过 `resetShellForTest()` 重置 shell，再用 `useShell.setState` 放入 tab 或 VM。
- 对异步渲染使用 `waitFor` 或在 `afterEach` 中释放 cache，例如 `releaseDirCache(SID)`。

需要特别注意的是 `TextCompareView.test.tsx` 还额外 stub 了全局 `ResizeObserver`，因为 JSDOM 不提供 ResizeObserver，而 OverviewBar 会尝试创建它；此外它对每个被调用的引擎方法使用 `vi.mocked(...)` 获取类型安全的 mock。

### 测试命名风格

现有测试以 `describe('模块主题')` 包裹一组相关用例，用 `it('期望的行为或缺陷编号')` 表达一个可独立理解的场景。流程回归建议附带缺陷编号或需求编号，如 `sessionLifecycle.test.ts` 中标注的 `FR-SES-001`、`FR-WIN-001`，`closeGuardFlow.test.ts` 中的 `R3-05`，`TextCompareView.test.tsx` 中的 `UI-01`。

### 常见反模式

- 不要为了跑通 DOM 测试而在 `vitest.config.ts` 中把默认环境改成 jsdom。这会使所有原本轻量的纯函数测试被迫引入浏览器 API，拖慢测试速度并可能引入环境差异。
- 不要在 DOM 测试中省略 `afterEach/cleanup`。`FolderCompareView.dom.test.tsx` 在卸载后会释放目录缓存，否则不同用例可能共享同一 `sessionId`。
- 不要在异步引擎行为中直接使用静态 `setTimeout` 作为唯一同步手段。`mockEngine.test.ts` 会在必要处使用有限延时，但它断言的是确定的协议形状和幂等行为；时间窗口只用来让后台泵推完成。
- 不要对真实引擎接口使用硬编码随机值代替确定性断言。协议测试应尽量断言错误码、字段形态、边界条件或 golden 数据。

## 常见问题与排查

### JS-DOM 环境缺失

**症状**：`document is not defined`、`window is not defined`、`ResizeObserver is not defined`、`jest-dom`/`@testing-library/dom` 类 API 不可用。

**原因**：`vitest.config.ts` 的默认环境是 `node`，`.dom.test.tsx` 不会自动获得 jsdom。

**处理方法**：

- 在测试文件顶部添加 `// @vitest-environment jsdom`。
- 如果组件需要 `ResizeObserver`，可在 `beforeEach` 中 stub 它，参考 `TextCompareView.test.tsx` 的全局 stub。
- 如果只需要少量 window 属性，考虑改用 Node-only 测试，减少环境耦合。

**章节来源**
- [vitest.config.ts:1-14](file://ui/vitest.config.ts#L1-L14)
- [TextCompareView.test.tsx:1-50](file://ui/src/views/text-compare/TextCompareView.test.tsx#L1-L50)

### Tauri 或 IPC 模拟失败

**症状**：`tauri`、`window.__TAURI__`、`ipcRenderer`、`shell.openPath`、`dialog.showMessageBox` 等相关调用抛异常；IPC 请求无法得到响应。

**原因**：UI 测试不应直接运行真实 Tauri。`ipc/engineProcess` 中的真实 Tauri 实现需要在测试中被替换。

**处理方法**：

- 使用 `vi.mock('../../ipc/engineProcess', async (importOriginal) => { ... })` 保留原始模块，并覆盖所需成员。`TextCompareView.test.tsx` 展示了这种保留并覆盖的写法。
- 对 `session/service` 等服务层模块使用相同模式，例如 `SessionTreePanel.dom.test.tsx`。
- 若需要进程内双向通信，使用 `MockTransport` 与 `MockEngine`；它们保证请求先进入引擎队列，应答再经 `queueMicrotask` 回到客户端，这与真实 stdio 异步假设一致。

**章节来源**
- [TextCompareView.test.tsx:1-60](file://ui/src/views/text-compare/TextCompareView.test.tsx#L1-L60)
- [SessionTreePanel.dom.test.tsx:1-60](file://ui/src/views/home/SessionTreePanel.dom.test.tsx#L1-L60)
- [mockTransport.ts:1-51](file://ui/src/ipc/mockTransport.ts#L1-L51)

### 异步任务超时

**症状**：Vitest 报定时器泄漏、`done callback never called`，或 E2E 报 RPC 超时。

**原因**：Vitest 默认有执行时长限制；E2E 脚本中每次 `request` 也有超时上限。

**处理方法**：

- 对短测试避免不必要的 `await new Promise(resolve => setTimeout(resolve, x))`。`mockEngine.test.ts` 仅在批量 delta 泵推需要时延时，而且延时较短。
- 对长时间挂起的 E2E 请求，应在 `scripts/e2e-engine.mjs` 的 `EngineClient.request` 中检查 `timeoutMs` 是否为最小 15 秒；必要时增加超时或缩短 E2E 场景的数据量。
- 对 Zstore/异步副作用，使用 `act` 或 `waitFor` 而不是仅 `setTimeout`。
- 确认 `beforeEach` 中的 `resetShellForTest`、`vi.clearAllMocks` 和 `vi.restoreAllMocks` 已正确执行，避免上一次测试的事件处理器泄漏。
- `closeGuardFlow.test.ts` 中还演示了如何构造“在途”异步关闭 Promise，并用外部 release 引用解除它，用于断言等待期间不会再产生新的副作用。

**章节来源**
- [mockEngine.test.ts:1-200](file://ui/src/ipc/mockEngine.test.ts#L1-L200)
- [e2e-engine.mjs:1-140](file://ui/scripts/e2e-engine.mjs#L1-L140)
- [closeGuardFlow.test.ts:180-396](file://ui/src/shell/closeGuardFlow.test.ts#L180-L396)

## 总结

这个 UI 测试体系的核心结论是：**环境比路径更重要**。`ui/vitest.config.ts` 默认 `node` 环境加上精确的 `include` 模式，使 `*.dom.test.tsx` 成为“主动索取浏览器环境”的测试契约，而不是隐式切换环境的魔法后缀。

在此基础上：

- `lib` 层应优先写轻量纯函数测试。
- `session` 和 `shell` 层负责 Zustand slice、协议文档、快捷键、菜单模型和生命周期回归。
- `ipc/mockEngine.test.ts` 承担协议面集成验证，连接 `MockTransport`、`MockEngine` 和 `RpcClient`。
- `views` 下的 DOM 测试遵循 `@testing-library`、`vi.mock`、`resetShellForTest`、`waitFor` 的统一范式。
- `pnpm test` 覆盖全量单元测试；`pnpm e2e:engine` 覆盖 `ai-engine` 真实进程的 NDJSON JSON-RPC 闭环。
- 遇到 DOM、Tauri 或超时时，应按“补充环境声明 → 隔离外部依赖 → 使用确定性的协议断言”的顺序处理，而不是扩大测试环境范围来掩盖问题。

**章节来源**
- [vitest.config.ts:1-14](file://ui/vitest.config.ts#L1-L14)
- [package.json:1-61](file://ui/package.json#L1-L61)
- [mockEngine.test.ts:1-200](file://ui/src/ipc/mockEngine.test.ts#L1-L200)
- [sessionLifecycle.test.ts:1-200](file://ui/src/shell/sessionLifecycle.test.ts#L1-L200)
- [closeGuardFlow.test.ts:1-200](file://ui/src/shell/closeGuardFlow.test.ts#L1-L200)
- [TextCompareView.test.tsx:1-200](file://ui/src/views/text-compare/TextCompareView.test.tsx#L1-L200)
- [FolderCompareView.dom.test.tsx:1-122](file://ui/src/views/folder-compare/FolderCompareView.dom.test.tsx#L1-L122)
- [SessionTreePanel.dom.test.tsx:1-86](file://ui/src/views/home/SessionTreePanel.dom.test.tsx#L1-L86)
- [e2e-engine.mjs:1-20](file://ui/scripts/e2e-engine.mjs#L1-L20)