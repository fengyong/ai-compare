# 文本编辑视图（TextEditView）

<cite>
**本文引用的文件**
- [ui/src/views/text-edit/TextEditView.tsx](file://ui/src/views/text-edit/TextEditView.tsx)
- [ui/src/views/text-edit/editablePane.ts](file://ui/src/views/text-edit/editablePane.ts)
- [ui/src/views/text-edit/EditFindBar.tsx](file://ui/src/views/text-edit/EditFindBar.tsx)
- [ui/src/views/text-edit/editIo.ts](file://ui/src/views/text-edit/editIo.ts)
- [ui/src/views/text-edit/editViewBus.ts](file://ui/src/views/text-edit/editViewBus.ts)
- [ui/src/views/text-edit/editModel.ts](file://ui/src/views/text-edit/editModel.ts)
- [ui/src/views/text-edit/textEditSave.test.ts](file://ui/src/views/text-edit/textEditSave.test.ts)
- [ui/src/protocol/editParams.ts](file://ui/src/protocol/editParams.ts)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [组件详细分析](#组件详细分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能与正确性考量](#性能与正确性考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录](#附录)

## 简介

`TextEditView` 是“独立文本编辑”模式的入口组件，负责把引擎会话中的单个文件打开为单窗格编辑器，并接管其加载、增量同步、查找替换、保存、另存为、关闭保护与只读降级等完整生命周期。

它的设计原则可以概括为：

- 引擎是内容与编码的权威：视图不自行写盘、不改编码、不猜测行尾。
- 编辑器只做“用户交互原语”——内容显示、光标、撤销栈、换行开关、语言高亮、只读切换。
- 行表对齐由 `editModel` 完成；引擎写入走 `editIo`；保存收敛由 `textEditSave.test.ts` 中模拟的落盘链路约束；事件总线通过 `editViewBus` 接入壳级命令。
- 与双栏文本比较视图复用纯核心（`findCore`、`langPacks`、`lineTable`），但**不复用对齐窗格**，因为单文件编辑不存在另一侧。

最小使用方式是把一个 `kind: 'edit'` 的标签传入组件即可：组件从 `tab.edit.sessionId` 与 `tab.edit.path` 取得已打开的引擎会话句柄与路径，随后完成渲染与同步。

**章节来源**
- [ui/src/views/text-edit/TextEditView.tsx:22-31](file://ui/src/views/text-edit/TextEditView.tsx#L22-L31)

## 项目结构

`text-edit` 按职责分层组织：视图容器、编辑器宿主、查找面板、IO 适配器、模型与会话缓存、事件总线以及测试用例。

```mermaid
graph TB
  TextEditView["TextEditView<br/>标签视图 / 渲染管线"] --> EditablePane["EditablePane<br/>CodeMirror 单窗格"]
  TextEditView --> EditFindBar["EditFindBar<br/>查找与替换输入"]
  TextEditView --> editModel["editModel<br/>文档模型与行区间算法"]
  TextEditView --> editIo["editIo<br/>text/edit 写入口"]
  TextEditView --> textEditSave["textEditSave<br/>收敛 + 落盘结果"]
  TextEditView --> editViewBus["editViewBus<br/>壳级命令入口"]
  editModel --> editParams["editParams<br/>协议载荷构造"]
  editIo --> editParams
  TextEditView --> findCore["lib/findCore<br/>查询与替换纯核心"]
```

**图示来源**
- [ui/src/views/text-edit/TextEditView.tsx:22-31](file://ui/src/views/text-edit/TextEditView.tsx#L22-L31)
- [ui/src/views/text-edit/editablePane.ts:12-17](file://ui/src/views/text-edit/editablePane.ts#L12-L17)
- [ui/src/views/text-edit/editViewBus.ts:1-18](file://ui/src/views/text-edit/editViewBus.ts#L1-L18)
- [ui/src/views/text-edit/editModel.ts:80-100](file://ui/src/views/text-edit/editModel.ts#L80-L100)
- [ui/src/views/text-edit/editIo.ts:12-15](file://ui/src/views/text-edit/editIo.ts#L12-L15)

**章节来源**
- [ui/src/views/text-edit/TextEditView.tsx:22-31](file://ui/src/views/text-edit/TextEditView.tsx#L22-L31)

## 核心组件

| 组件 | 主要职责 | 对外暴露的关键成员 |
| --- | --- | --- |
| `TextEditView` | 打开会话、初始化文档、编排编辑与保存、管理查找、注册壳级命令 | `TextEditView`、`releaseEditDoc` |
| `EditablePane` | 以 CodeMirror 6 承载单文件文档，提供读写、光标、选区、撤销、换行与语言扩展原语 | `create`、`setText`、`replaceRange`、`selectRange`、`cursor`、`setReadOnly`、`setWrap`、`setLanguage`、`undo`、`redo`、`focus`、`destroy` |
| `EditFindBar` | 查找条件输入、命中计数、上/下导航、当前替换与全部替换、退出 | `EditFindState`、`EditFindBarProps`、`EditFindBar` |
| `editorSyncIo` | 把 UI 编辑转换为左侧 `text/edit` 调用，并把末行换行标记归一到协议要求的字段 | `editorSyncIo(sessionId)` |
| `registerEditView` | 注册并注销最近挂载的编辑视图动作，供命令表与快捷键分发 | `registerEditView(actions)`、`activeEditView()` |
| 文档模型 | 计算最小行区间、生成 `text/edit` 载荷、执行序列化收敛、维护会话级缓存 | `newEditDoc`、`getEditDoc`、`putEditDoc`、`deleteEditDoc`、`syncDocToEngine`、`computeLineEdit`、`isDocDirty`、`docNeedsSync` |

`TextEditView` 的 props 只有 `tab` 一个属性，类型为 `Tab`，其中需要关注 `tab.id`、`tab.kind === 'edit'`、`tab.edit` 中的 `sessionId`、`path`、`name`、`encoding`、`lineCount`、`singleSide`。状态则覆盖加载、错误、只读、自动换行、备份选项、保存中、光标位置、查找面板与查找结果。

**章节来源**
- [ui/src/views/text-edit/TextEditView.tsx:78-121](file://ui/src/views/text-edit/TextEditView.tsx#L78-L121)
- [ui/src/views/text-edit/editablePane.ts:44-74](file://ui/src/views/text-edit/editablePane.ts#L44-L74)
- [ui/src/views/text-edit/EditFindBar.tsx:12-36](file://ui/src/views/text-edit/EditFindBar.tsx#L12-L36)
- [ui/src/views/text-edit/editViewBus.ts:10-20](file://ui/src/views/text-edit/editViewBus.ts#L10-L20)
- [ui/src/views/text-edit/editModel.ts:36-96](file://ui/src/views/text-edit/editModel.ts#L36-L96)

## 架构总览

单文件编辑的生命周期分为五个阶段：打开、分页拉取、可编辑展示、增量同步、保存与关闭。

```mermaid
sequenceDiagram
  participant Shell as "壳级标签"
  participant View as "TextEditView"
  participant Engine as "AI 引擎"
  participant Model as "editModel"
  participant Pane as "EditablePane"
  participant Bus as "editViewBus"
  participant Save as "textEditSave"

  Shell->>View: 渲染 tab(编辑模式)
  View->>Engine: text/open(left; 可选 right)
  Engine-->>View: TextOpenResult(会话号、行数、编码、EOF 标记)
  View->>Engine: text/lines(left, lineCount, path)
  Engine-->>View: 行数组
  View->>Model: newEditDoc(放入会话缓存)
  View->>Pane: EditablePane.create(docText, editorState)
  Pane-->>View: onStateChange、onChange、onCursor
  View->>Model: syncDocToEngine(engineSyncIO)
  Model->>Engine: text/edit(最小区间，含 EOF 标记)
  Engine-->>Model: TextEditResult(修订号、行数)
  Shell->>Bus: 触发 openFind / toggleWrap / saveFile / saveFileAs
  Bus-->>View: 执行对应动作
  View->>Save: saveEditDoc(converge → flush)
  Save->>Engine: text/save(side=left, backup)
  Engine-->>Save: 保存结果(目标路径、备份路径、是否改目标)
  Save-->>View: 更新 savedLines、dirty 与通知
  Shell->>View: 关闭标签
  View->>Model: docNeedsSync ? flush → sync
  Model->>Engine: text/edit
  Shell->>Engine: session/close(外壳会话清理)
```

**图示来源**
- [ui/src/views/text-edit/TextEditView.tsx:223-355](file://ui/src/views/text-edit/TextEditView.tsx#L223-L355)
- [ui/src/views/text-edit/TextEditView.tsx:356-430](file://ui/src/views/text-edit/TextEditView.tsx#L356-L430)
- [ui/src/views/text-edit/editModel.ts:157-173](file://ui/src/views/text-edit/editModel.ts#L157-L173)
- [ui/src/views/text-edit/editIo.ts:17-26](file://ui/src/views/text-edit/editIo.ts#L17-L26)
- [ui/src/protocol/editParams.ts:11-20](file://ui/src/protocol/editParams.ts#L11-L20)

`TextEditView` 的渲染管线可以拆成四个阶段：

1. **水合或打开。** 若会话级缓存中存在同 `sessionId` 的文档，则直接恢复，并在能力就绪后决定是否可编辑；否则构造 `text/open` 请求。
2. **构建文档与窗格。** 把引擎行表与 `trailingEol` 换算为 CM6 文档文本，再通过 `EditablePane.create` 实例化编辑器。
3. **绑定回调。** `onChange` 刷新模型、设置脏标记、防抖调度同步；`onCursor` 更新状态栏行列；`onStateChange` 保存编辑器状态用于重挂。
4. **卸载冲刷。** 卸载前把待发编辑交给引擎，销毁窗格，并置位停用标记防止异步回写污染新实例。

**章节来源**
- [ui/src/views/text-edit/TextEditView.tsx:223-355](file://ui/src/views/text-edit/TextEditView.tsx#L223-L355)
- [ui/src/views/text-edit/TextEditView.tsx:561-596](file://ui/src/views/text-edit/TextEditView.tsx#L561-L596)

## 组件详细分析

### TextEditView：视图容器与编排层

`TextEditView` 承担三类职责：

- **会话编排：** 读取 `tab.edit`，在能力就绪后发起 `text/open`，并根据 `singleSide` 决定是否省略 `right`。
- **文档转换：** 使用 `docTextOf` 和 `applyDocText` 在“行数组 + EOF 标记”与 CM6 文档字符串之间往返；后者会判断是否需要保留末尾空行与行尾符。
- **交互编排：** 保存、另存为、撤销、退格、换行、查找、关闭保护、脏标记与通知。

它的 `props` 非常小：

| 属性 | 类型 | 说明 |
| --- | --- | --- |
| `tab` | `Tab` | 包含 `id` 与 `edit`，其中 `edit.sessionId` 与 `edit.path` 是打开必需项 |

它的内部状态包括：

| 状态 | 用途 |
| --- | --- |
| `loading` | 打开与能力协商期间禁用保存 |
| `error` | `text/open` 失败时向用户展示原因 |
| `readOnly` | 引擎不支持 `text/edit` 时的只读降级标志 |
| `wrap` | 自动换行开关，同时写入 `wrapRef` 避免下一次渲染丢失 |
| `backup` | 是否启用备份 |
| `saving` | 保存进行中 |
| `cursor` | 状态栏显示的“第几行 第几列”，由 0 基偏移加一得出 |
| `findState` | 查找面板的显隐与参数 |
| `findResult` | 查找命中总数、当前位置与正则错误信息 |

副作用方面，最重要的有两处：

- **主打开副作用** 监听 `sessionId`、`path` 与 `tab.id`，处理缓存、会话创建、能力等待、行装载、错误与卸载冲刷。
- **命令注册副作用** 调用 `registerEditView`，把 `openFind`、`toggleWrap`、`saveFile`、`saveFileAs` 注入到最近挂载的编辑视图中，卸载时自动摘除。

查找与替换的核心行为如下：

1. 查询编译失败时，记录错误并让 `result.total` 保持 `-1` 或 `0`。
2. `doFind(backward)` 根据当前光标偏移选择前一个或后一个命中。
3. `replaceAt` 仅替换命中区段，并把结果提交进 CodeMirror 的事务，从而进入撤销栈。
4. `doReplaceAll` 逐行应用替换，仅在最终内容与旧内容不同时才一次替换全文，并且保留 `trailingEol` 语义，避免末尾换行静默消失。
5. `closeFind` 关闭面板并把焦点退回编辑器。

保存流程遵循“先收敛、再落盘”的顺序：`flushSync` 保证防抖队列也清空，`saveEditDoc` 内部再进行一次收敛并串行落盘；成功时更新目标路径、`savedLines` 与脏标记，失败时保留文件指针与未保存内容。

```mermaid
flowchart TD
  Start(["用户点击保存"]) --> CanEdit{"是否可编辑且存在文档？"}
  CanEdit -->|否| End(["退出"])
  CanEdit -->|是| Flush["flushSync：清防抖 + 等待队列"]
  Flush --> Converge["saveEditDoc：convergeDocInLock 收敛"]
  Converge --> Diverged{"收敛成功？"}
  Diverged -->|否| Fail["返回失败结果：不清脏、不改目标"]
  Diverged -->|是| CallSave["调用引擎保存 side=left"]
  CallSave --> Saved{"保存成功？"}
  Saved -->|否| Fail
  Saved -->|是| Retarget{"是否修改目标路径？"}
  Retarget -->|是| UpdatePath["retargetEditPath"]
  Retarget -->|否| SkipUpdate["保留原路径"]
  UpdatePath --> MarkDirty["按 isDocDirty 重新设置脏标记"]
  SkipUpdate --> MarkDirty
  MarkDirty --> Notice["通知 + bump 重新渲染"]
  Notice --> End
```

**图示来源**
- [ui/src/views/text-edit/TextEditView.tsx:356-430](file://ui/src/views/text-edit/TextEditView.tsx#L356-L430)

**章节来源**
- [ui/src/views/text-edit/TextEditView.tsx:78-195](file://ui/src/views/text-edit/TextEditView.tsx#L78-L195)
- [ui/src/views/text-edit/TextEditView.tsx:223-355](file://ui/src/views/text-edit/TextEditView.tsx#L223-L355)
- [ui/src/views/text-edit/TextEditView.tsx:431-596](file://ui/src/views/text-edit/TextEditView.tsx#L431-L596)

#### 使用示例

以下示例只描述用法，具体实现请参见测试文件中的 `seedTab`、`editTab`、`caps` 与渲染过程。

```ts
import { seedTab } from '../../shell/store';
import { useShell } from '../../shell/store';
import { TextEditView } from './TextEditView';

function Example() {
  const tab = {
    id: 'tab-edit-sample',
    kind: 'edit',
    title: 'sample.txt（文本编辑）',
    edit: {
      sessionId: 'my-session-id',
      path: '/tmp/sample.txt',
      name: 'sample.txt',
      encoding: 'UTF-8',
      lineCount: 50,
      singleSide: true,
    },
  };

  // 把编辑标签放入 shell 窗口
  useShell.setState((st) => ({
    ...st,
    windows: st.windows.map((w) => ({
      ...w,
      tabs: [...w.tabs, tab],
      activeTabId: tab.id,
    })),
  }));

  return <TextEditView tab={tab} />;
}
```

上述写法满足三个必要条件：

1. `tab.kind` 为 `edit`。
2. `tab.edit.sessionId` 指向已打开的引擎会话。
3. `tab.edit.path` 给出该会话的左路径。

如果希望组件自己打开会话，则应先在标签管理层完成 `text/open`，再把会话句柄传给 `TextEditView`。组件本身不负责首次会话分配，因此不应重复构造相同的 `text/open` 请求，否则引擎可能报出会话已存在的错误。

**章节来源**
- [ui/src/views/text-edit/TextEditView.tsx:223-355](file://ui/src/views/text-edit/TextEditView.tsx#L223-L355)
- [ui/src/views/text-edit/TextEditView.test.tsx:108-128](file://ui/src/views/text-edit/TextEditView.test.tsx#L108-L128)

### EditablePane：基于 CodeMirror 的可编辑 Pane

`EditablePane` 是一个真实 DOM 类封装，不是普通 React 函数组件。它持有 `EditorView` 引用，并提供对外的程序化接口。

它的主要设计特点包括：

| 特性 | 实现要点 |
| --- | --- |
| 初始状态复用 | 当已有 `editorState` 且文档字符串相同时，通过 `StateEffect.reconfigure` 重建扩展，而不销毁视图 |
| 内容变化抑制 | `suppress` 字段配合 `transactionFilter`，使 `setText` 不触发 `onChange`，避免自激同步循环 |
| 撤销边界 | `setText` 作为一次变更事务落账；`replaceRange` 正常进入撤销栈 |
| 选区与光标 | `selectRange` 不仅改变选择，还调用 `scrollIntoView` 并聚焦视图 |
| 配置解耦 | 只读、自动换行、语言扩展各占一个 `Compartment`，通过 `reconfigure` 热切换 |
| 生命周期 | `destroy` 调用底层视图销毁，释放资源 |

它的关键方法契约如下：

| 方法 | 约定 |
| --- | --- |
| `create(parent, options)` | 构造函数，返回实例 |
| `getText()` | 返回当前文档文本 |
| `setText(text)` | 程序化全文替换，不触发视图变更回调 |
| `replaceRange(from, to, insert)` | 区间替换，进入撤销栈并触发变更回调 |
| `selectRange(from, to)` | 选中文本区间，滚动进入视野并聚焦 |
| `cursor()` | 返回 `{ line, col }`，两者均为 0 基 |
| `setReadOnly(readOnly)` | 动态切换只读 |
| `setWrap(wrap)` | 动态切换自动换行 |
| `setLanguage(ext)` | 动态安装或清除语言扩展 |
| `undo()` / `redo()` | 调用 CodeMirror 撤销栈 |
| `focus()` | 聚焦编辑器 |
| `destroy()` | 销毁内部视图 |

`EditablePaneOptions` 是它与 `TextEditView` 之间的稳定接口：

| 选项 | 类型 | 说明 |
| --- | --- | --- |
| `docText` | `string` | 初始文档文本 |
| `editorState` | `EditorState` | 会话复用时可恢复的状态 |
| `onStateChange` | `(state) => void` | 编辑器状态发生变化时调用 |
| `canEdit` | `() => boolean` | 同步检查能否编辑，不得阻塞渲染 |
| `onChange` | `(text) => void` | 用户编辑时回调 |
| `onCursor` | `(line, col) => void` | 光标或选区变化时回调 |
| `readOnly` | `boolean` | 初始只读 |
| `wrap` | `boolean` | 默认开启自动换行 |

```mermaid
classDiagram
  class EditablePane {
    +EditorView view
    -PaneState state
    -Compartment readOnlyComp
    -Compartment wrapComp
    -Compartment langComp
    -EditablePaneOptions opts
    +static create(parent, opts)
    -readOnlyExtensions(readOnly)
    +getText() string
    +setText(text) void
    +replaceRange(from, to, insert) void
    +selectRange(from, to) void
    +cursor() Cursor
    +setReadOnly(readOnly) void
    +setWrap(wrap) void
    +setLanguage(ext) void
    +undo() void
    +redo() void
    +focus() void
    +destroy() void
  }

  class EditablePaneOptions {
    +string docText
    +EditorState editorState
    +onStateChange(state)
    +canEdit()
    +onChange(text)
    +onCursor(line, col)
    +boolean readOnly
    +boolean wrap
  }

  EditablePane ..> EditablePaneOptions : "消费"
```

**图示来源**
- [ui/src/views/text-edit/editablePane.ts:44-189](file://ui/src/views/text-edit/editablePane.ts#L44-L189)

**章节来源**
- [ui/src/views/text-edit/editablePane.ts:12-17](file://ui/src/views/text-edit/editablePane.ts#L12-L17)
- [ui/src/views/text-edit/editablePane.ts:44-189](file://ui/src/views/text-edit/editablePane.ts#L44-L189)
- [ui/src/views/text-edit/editablePane.test.ts:13-79](file://ui/src/views/text-edit/editablePane.test.ts#L13-L79)

### EditFindBar：查找与替换界面

`EditFindBar` 本身不参与行扫描，只负责：

- 维护查找模式对象 `EditFindState`，包括搜索词、替换词、正则、大小写敏感与全字匹配。
- 根据 `result` 显示命中计数、非法正则错误或“无匹配”。
- 把回车键在搜索框映射为下一个/上一个命中，在替换框映射为替换当前匹配。
- 把 `Escape` 映射为关闭面板。
- 把替换按钮的可用性与 `result.total` 关联，无命中时禁止替换。

它的公开状态如下：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `needle` | `string` | 当前搜索词 |
| `replacement` | `string` | 当前替换词 |
| `regex` | `boolean` | 是否使用正则 |
| `caseSensitive` | `boolean` | 是否区分大小写 |
| `wholeWord` | `boolean` | 是否全字匹配 |

它要求外部提供：

| 回调 | 作用 |
| --- | --- |
| `state` | 当前查找状态 |
| `onChange(next)` | 上层合并后更新状态 |
| `result` | 命总数、索引与可能的正则错误 |
| `onFind(backward)` | 查找上一个或下一个命中 |
| `onReplaceCurrent()` | 替换当前命中 |
| `onReplaceAll()` | 全篇替换 |
| `onClose()` | 隐藏查找条 |

注意 `result.error` 非空表示正则不合法，此时不应继续跳转命中；`result.total === -1` 表示尚未真正执行第一次计算，通常出现在尚未输入时。

**章节来源**
- [ui/src/views/text-edit/EditFindBar.tsx:12-36](file://ui/src/views/text-edit/EditFindBar.tsx#L12-L36)
- [ui/src/views/text-edit/EditFindBar.tsx:39-131](file://ui/src/views/text-edit/EditFindBar.tsx#L39-L131)

### editIo：编辑写入入口

`editIo` 的职责很窄：把 UI 侧的行为翻译成 `text/edit` 协议所需参数。

它暴露唯一工厂方法 `editorSyncIo(sessionId)`，返回一个符合 `EditSyncIO` 接口的对象。每次调用会把编辑列表与 `leftTrailingEol` 组合成 `textEditParams(sessionId, edits, options)`。

需要注意两个重要约束：

1. 单窗格编辑器始终操作左侧，所以 `side` 固定为 `left`。
2. `undefined` 表示本次不改变末行换行标记，而 `null` 表示显式改为“不带末行换行”。`textEditParams` 把缺省值统一为 `null`，因此 `editorSyncIo` 只在确实收到 `trailing` 时才改写 `leftTrailingEol`。

这保证了“编辑器内部防抖同步”“关闭冲刷”“保存收敛”三条路径使用同一份载荷语义，避免因某条路径遗漏 `leftTrailingEol` 而在保存链路中丢掉末尾换行。

**章节来源**
- [ui/src/views/text-edit/editIo.ts:12-27](file://ui/src/views/text-edit/editIo.ts#L12-L27)
- [ui/src/protocol/editParams.ts:1-21](file://ui/src/protocol/editParams.ts#L1-L21)

### editViewBus：编辑视图内部事件总线

`editViewBus` 解决的是“命令应该交给哪个编辑视图”的问题。它的规则是：

- 多个视图可同时注册。
- 最近挂载的视图位于栈顶。
- `activeEditView()` 取栈顶。
- 注册函数返回一个清理器，可在 `useEffect` 中直接 `return`。
- 导出 `resetEditViewBusForTest` 供测试重置全局栈。

它暴露的动作有四个：

| 动作 | 典型调用方 | 用途 |
| --- | --- | --- |
| `openFind()` | 壳快捷键或菜单 | 打开或聚焦查找替换条 |
| `toggleWrap()` | 菜单 | 切换自动换行 |
| `saveFile()` | 菜单或快捷键 | 保存当前文件 |
| `saveFileAs()` | 菜单或快捷键 | 另存为 |

这种设计避免了把查找面板状态、换行开关等局部状态提升到全局 shell store。

```mermaid
stateDiagram-v2
  [*] --> 未注册
  未注册 --> 已注册 : "registerEditView(actions)"
  已注册 --> 已注册 : "stack.push(新视图)"
  已注册 --> 已注册 : "activeEditView 取栈顶"
  已注册 --> 未注册 : "disposer 移除 token"
  未注册 --> 未注册 : "resetEditViewBusForTest"
```

**图示来源**
- [ui/src/views/text-edit/editViewBus.ts:18-45](file://ui/src/views/text-edit/editViewBus.ts#L18-L45)

**章节来源**
- [ui/src/views/text-edit/editViewBus.ts:1-45](file://ui/src/views/text-edit/editViewBus.ts#L1-L45)

### editModel：编辑器内部模型与收敛

`editModel` 是整套文本编辑行为的数学基础，它不触碰 DOM，也不关心 React。

它维护的数据结构为 `EditDoc`，其关键字段包括：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `sessionId` | `string` | 引擎会话句柄 |
| `editorState` | `EditorState` | CodeMirror 文档、选区与历史 |
| `path` | `string` | 当前落盘目标 |
| `name` | `string` | 显示名，随另存为更新 |
| `encoding` | `string` | 引擎检测到的编码标签 |
| `lines` | `string[]` | UI 真值：当前行，不含行尾符 |
| `engineSnapshot` | `string[]` | 引擎上次确认的行快照 |
| `savedLines` | `string[]` | 上次成功落盘的内容 |
| `savedTrailingEol` | `boolean \| null` | 上次落盘时的末行换行标记 |
| `rev` | `number` | 引擎版本号 |
| `diverged` | `boolean` | 是否无法与引擎重新对齐 |
| `trailingEol` | `boolean \| null` | UI 视角的末行换行标记 |
| `engineTrailingEol` | `boolean \| null` | 引擎视角的末行换行标记 |

核心算法包括：

| 函数 | 复杂度特征 | 作用 |
| --- | --- | --- |
| `computeLineEdit` | 线性时间前后缀裁剪 | 把目标行表换算为最小 `start/end/text` 区间 |
| `editOpFor` | 常数时间 | 加上 `side: 'left'` |
| `replayOpFor` | 线性时间 | 整侧重放，用于收敛兜底 |
| `queueDocOp` | 每文档一条 Promise 链 | 把 `text/edit` 与 `text/save` 排成串行操作 |
| `syncDocToEngine` | 含 RPC，受队列约束 | 幂等收敛 |
| `convergeDocInLock` | 在文档锁内部再次收敛 | 供保存流程直接使用 |
| `docNeedsSync` | 行表对比 | 决定卸载前是否需要冲刷 |
| `isDocDirty` | 行表与 EOF 均比较 | 决定保存按钮与脏点可见性 |

收敛策略值得单独强调：

1. 若 `engineSnapshot` 等于 `lines` 且 `engineTrailingEol` 等于 `trailingEol`，直接返回成功。
2. 若不是，则以 `targetLines = [...doc.lines]` 建立本轮快照，而不是直接用当前引用，以避免 `await` 期间的新输入被误认为引擎已接收。
3. 发送最小区间后，校验 `res.leftLineCount`；相符则更新快照，不相符则对“同一份发送快照”做一次整侧重放。
4. 仍不一致才会把 `diverged` 置位，调用方必须阻止保存。
5. 队列链永不吞掉异常，但会在失败分支之后继续推进，以免某一次失败永久卡死后续调用。

对于末尾换行这个容易出错的场景，模型采取分离存储：UI 值、引擎值、以及上次落盘值三者分别保存，从而使“只是删掉了最后一行末尾换行”也能被识别为有效变更，并最终产生内容为空、但携带 `leftTrailingEol` 的 `text/edit` 调用。

```mermaid
flowchart TD
  Start(["syncDocToEngine(doc, io)"]) --> InLock["queueDocOp 获取文档锁"]
  InLock --> CheckSync{"engineSnapshot == lines<br/>且 engineTrailingEol == trailingEol？"}
  CheckSync -->|是| Ok(["返回 ok"])
  CheckSync -->|否| Snapshot["锁定 targetLines 与 targetTrailing"]
  Snapshot --> HasSpan{"是否有区间差异？"}
  HasSpan -->|是| SendMin["发送最小编辑区间"]
  HasSpan -->|否| SendOnlyEof["仅发送 EOF 标记"]
  SendMin --> Resp{"响应是否为 null？"}
  SendOnlyEof --> Resp
  Resp -->|是| Unsupported(["返回 unsupported"])
  Resp -->|否| RowsOK{"leftLineCount == 目标行数？"}
  RowsOK -->|是| Update["更新 rev、engineSnapshot、engineTrailingEol"]
  RowsOK -->|否| Replay["对同一份发送快照整侧重放"]
  Replay --> StillOK{"仍不一致？"}
  StillOK -->|是| Diverge(["把 diverged 置位并继续下一轮"])
  StillOK -->|否| Update
  Update --> More{"仍有差异？"}
  More -->|是| Snapshot
  More -->|否| Ok
```

**图示来源**
- [ui/src/views/text-edit/editModel.ts:157-214](file://ui/src/views/text-edit/editModel.ts#L157-L214)

**章节来源**
- [ui/src/views/text-edit/editModel.ts:1-33](file://ui/src/views/text-edit/editModel.ts#L1-L33)
- [ui/src/views/text-edit/editModel.ts:36-96](file://ui/src/views/text-edit/editModel.ts#L36-L96)
- [ui/src/views/text-edit/editModel.ts:80-154](file://ui/src/views/text-edit/editModel.ts#L80-L154)
- [ui/src/views/text-edit/editModel.ts:157-214](file://ui/src/views/text-edit/editModel.ts#L157-L214)

### 保存与收敛：textEditSave 契约

虽然 `textEditSave.ts` 未被列出为模块源路径，但单元测试明确依赖 `describeSaveError`、`saveEditDoc` 与 `savedNotice`，并可从中推出其行为契约。

保存流程必须遵循“先收敛、后落盘”的顺序，并且保存期间的输入不得被当成已保存。测试覆盖了以下情况：

- 普通保存成功后更新 `savedLines`，保留目标路径和备份路径。
- 另存为成功后使用引擎应答路径，并把 `retargeted` 设为 `true`。
- 保存过程中继续编辑：文件内容应落在保存快照，同时 `stillDirty` 为 `true`。
- 连续多次保存：文档锁串行，后一次写入应反映前一次之后的最新内容。
- 编码错误 413、路径缺失 412 与引擎返回 `null` 都视为失败，且不得把文档标记为已保存。
- 内容无法与引擎对齐时不得调起落盘，只能返回失败。
- 只修改末尾换行也应视为有效保存，并向引擎发送空编辑列表和明确的 `leftTrailingEol`。
- 未知错误应透传原始消息，不吞栈信息。

这些性质共同说明：`saveEditDoc` 不仅是 IO 调用，更是对齐、锁定、竞态与语义判定的聚合点。

**章节来源**
- [ui/src/views/text-edit/textEditSave.test.ts:104-200](file://ui/src/views/text-edit/textEditSave.test.ts#L104-L200)
- [ui/src/views/text-edit/textEditSave.test.ts:200-344](file://ui/src/views/text-edit/textEditSave.test.ts#L200-L344)

### 打开与 AI 引擎调用序列

端到端的最小调用序列如下：

1. 外层壳调用 `engine.openText({ sessionId, left, optionalRight })`。
2. 组件拿到 `TextOpenResult` 后调用 `engine.loadSideLines(sessionId, 'left', lineCount, path)`。
3. 编辑发生时，`scheduleSync` 经 200 毫秒防抖调用 `enqueueSync`。
4. `syncDocToEngine` 通过 `editModel.queueDocOp` 取得文档锁。
5. `editorSyncIo(sessionId).edit(edits, trailing)` 调用 `engineEditText`。
6. 用户保存时先 `flushSync`，再由 `saveEditDoc` 收敛。
7. 保存调用引擎 `saveText(side='left')`，得到目标路径与备份路径。
8. 标签关闭时先冲刷未完成同步，最后由外壳关闭会话。

```mermaid
flowchart LR
  Open["text/open"] --> Lines["text/lines"]
  Lines --> Display["CM6 文档"]
  Display --> Edit["text/edit<br/>最小区间或 EOF"]
  Edit --> Save["text/save side=left"]
  Save --> Close["session/close"]
  Display --> Close
```

**图示来源**
- [ui/src/views/text-edit/TextEditView.tsx:223-355](file://ui/src/views/text-edit/TextEditView.tsx#L223-L355)
- [ui/src/views/text-edit/TextEditView.tsx:122-165](file://ui/src/views/text-edit/TextEditView.tsx#L122-L165)
- [ui/src/views/text-edit/editIo.ts:17-26](file://ui/src/views/text-edit/editIo.ts#L17-L26)

**章节来源**
- [ui/src/views/text-edit/TextEditView.tsx:122-165](file://ui/src/views/text-edit/TextEditView.tsx#L122-L165)
- [ui/src/views/text-edit/TextEditView.tsx:223-355](file://ui/src/views/text-edit/TextEditView.tsx#L223-L355)

### 错误处理与关闭保护机制

系统在不同层次设置了防御：

| 层次 | 防护行为 |
| --- | --- |
| `syncDocToEngine` | 使用每文档队列，失败分支仍推进链，不永久卡死 |
| `runSync` | 以固定快照参与收敛，不把 `await` 期间的用户输入误认为引擎已确认 |
| `runSync` | 行数不符时重试整侧重放，仍不一致才标记分叉 |
| `TextEditView` | 打开失败时仅记录错误，不会崩溃 |
| `TextEditView` | 卸载前把 `docNeedsSync` 文档交给引擎，防止长期落后 |
| `doSave` | 保存失败不清脏、不改路径 |
| `editorSyncIo` | 通过 `textEditParams` 强制写出两侧 EOF 标记，避免“不改”被拼错为“改成 false” |
| `editModel` | 引擎返回 `null` 时表示不支持 `text/edit`，返回 `unsupported`，视图转为只读 |
| `saveEditDoc` | 引擎返回 `null`、编码 413、路径 412、对话结果不一致、无 `text/save` 能力时均返回失败 |
| `editablePane` | `transactionFilter` 在只读或 `canEdit` 为假时丢弃变更，而不是抛出 |

关闭保护的具体形态是：卸载副作用中若发现文档仍需同步，立即尝试同步一次，但仍以 `.catch(() => undefined)` 包裹；然后标记 `disposedRef.current = true`，所有后续打开、能力协商、附加与保存逻辑都会跳过本次已废弃的异步工作。

**章节来源**
- [ui/src/views/text-edit/TextEditView.tsx:356-371](file://ui/src/views/text-edit/TextEditView.tsx#L356-L371)
- [ui/src/views/text-edit/TextEditView.tsx:293-353](file://ui/src/views/text-edit/TextEditView.tsx#L293-L353)
- [ui/src/views/text-edit/editModel.ts:136-155](file://ui/src/views/text-edit/editModel.ts#L136-L155)
- [ui/src/views/text-edit/editModel.ts:157-214](file://ui/src/views/text-edit/editModel.ts#L157-L214)
- [ui/src/views/text-edit/textEditSave.test.ts:230-344](file://ui/src/views/text-edit/textEditSave.test.ts#L230-L344)

## 依赖关系分析

组件之间的耦合可以分为三层：

- **视图层耦合较松。** `TextEditView` 只依赖 `editModel`、`editIo`、`EditFindBar`、`EditablePane`、`editViewBus` 以及 `findCore`、`langDetect`、`langPacks`、`lineTable`。
- **模型层面向协议。** `editModel` 只依赖协议类型与 `lineTable`，因而可以直接单测。
- **IO 层最薄。** `editIo` 只包装 `ipc/engineProcess` 和 `protocol/editParams`。

```mermaid
graph LR
  TextEditView --> EditablePane
  TextEditView --> EditFindBar
  TextEditView --> EditModel
  TextEditView --> EditIo
  TextEditView --> EditViewBus
  TextEditView --> FindCore
  TextEditView --> LineTable
  EditIo --> EditParams
  EditModel --> LineTable
```

**图示来源**
- [ui/src/views/text-edit/TextEditView.tsx:22-31](file://ui/src/views/text-edit/TextEditView.tsx#L22-L31)
- [ui/src/views/text-edit/editIo.ts:12-15](file://ui/src/views/text-edit/editIo.ts#L12-L15)
- [ui/src/views/text-edit/editModel.ts:34-35](file://ui/src/views/text-edit/editModel.ts#L34-L35)

## 性能与正确性考量

编辑路径上的重点不是单次计算速度，而是并发一致性和数据口径一致性。

### 关键性能决策

| 决策 | 效果 |
| --- | --- |
| 编辑输入 200 毫秒防抖 | 减少高频键盘输入的引擎往返次数 |
| 最小区间替换 | 公共前缀与后缀不被重复重写 |
| 每文档 Promise 队列 | 避免多段异步写入造成区间错位 |
| CodeMirror Compartment | 语言、换行与只读可以热切换而不用重建视图 |
| 编辑器状态重用 | 重挂时用相同文档字符串触发 `reconfigure`，避免重建 |
| 行表与文档文本分开缓存 | 便于精确判断 EOF 字节差异引起的脏标记 |

### 容易出错的位置

| 位置 | 风险 | 处理方式 |
| --- | --- | --- |
| 行数组转文档 | 末尾空行缺少换行符会导致引擎少解析一行 | 使用 `linesToEditText` 与 `buildDocText` |
| 全文替换 | 可能抹掉末尾换行 | 保留 `trailingEol` 并通过 `buildDocText` 生成 |
| 只读切换 | 若同步发生在能力为空的时间窗口 | 使用 `getEngineCapabilitiesReady` 异步等待 |
| 并发保存 | 保存期间用户继续输入会产生脏标记漂移 | 用 `queueDocOp` 串行，并用快照而非可变引用参与收敛 |
| 旧引擎兼容 | 不提供 `textOpenOne` 或 EOF 标记 | 回退到双开形状与 `null` 语义 |
| 查找命中 | 正则非法时不应跳转 | 通过 `result.error` 停止命中导航 |

**章节来源**
- [ui/src/views/text-edit/TextEditView.tsx:36-38](file://ui/src/views/text-edit/TextEditView.tsx#L36-L38)
- [ui/src/views/text-edit/editModel.ts:17-33](file://ui/src/views/text-edit/editModel.ts#L17-L33)
- [ui/src/views/text-edit/TextEditView.tsx:223-292](file://ui/src/views/text-edit/TextEditView.tsx#L223-L292)

## 故障排查指南

| 现象 | 可能原因 | 排查建议 |
| --- | --- | --- |
| 打开后立即只读 | 引擎能力未就绪或 `text/edit` 为假 | 检查 `getEngineCapabilitiesReady` 的结果与 `editable` 判定 |
| 保存一直失败 | 编辑器与引擎内容不可对齐 | 查看 `diverged` 与提示中的“对齐”字样 |
| 保存成功但仍有脏点 | 保存期间有新的用户输入 | 属于期望行为；`stillDirty` 应为 `true` |
| 末尾换行在保存后消失 | 全文替换路径没有保留 `trailingEol` | 检查替换代码是否使用 `buildDocText` |
| 保存时报编码错误 | 字符不能由目标编码表示 | 检查 `RpcError.code === 413` 与提示信息 |
| 保存时报路径错误 | 目标路径无效 | 检查 `RpcError.code === 412` |
| 标签切走后内容丢回引擎 | 卸载前未冲刷 | 检查 `docNeedsSync` 分支与队列状态 |
| 查找按钮不可用 | `result.total <= 0` | 确认 `refreshFind` 已经运行 |
| 打开失败只显示通用错误 | 捕获分支统一格式化 | 区分 `err instanceof Error` 与普通字符串 |

`describeSaveError` 的作用是让未预期类型的错误也尽可能带上原始消息。如果日志里出现长堆栈或无意义提示，应先确认失败来自引擎返回 `null`、协议错误码还是真正的运行时异常。

**章节来源**
- [ui/src/views/text-edit/textEditSave.test.ts:315-344](file://ui/src/views/text-edit/textEditSave.test.ts#L315-L344)
- [ui/src/views/text-edit/TextEditView.tsx:318-326](file://ui/src/views/text-edit/TextEditView.tsx#L318-L326)

## 结论

`TextEditView` 是一个职责清晰的编辑外壳：它负责会话状态、引擎调用编排、用户交互、查找与保存，但不碰磁盘或编码细节。实际的内容权威、保存权威与编码权威都在引擎一侧。

这套体系最值得注意的工程取舍有三点：

1. 用“会话级模型 + 每文档 Promise 队列”替代简单的 `useState`，从而同时解决编辑、收敛、保存与关闭冲刷四条路径的串行问题。
2. 用 `engineSnapshot`、`savedLines` 与 `trailingEol` 三类基准分离建模，使行数相同但字节不同的情况也能被识别与保存。
3. 用协议必填的 `leftTrailingEol`/`rightTrailingEol` 取代“默认值”习惯，把“不改末行换行”变成可由编译器保证的类型事实。

在二次开发时，优先改动 `editModel` 中的行换算和收敛算法，而不是在 `TextEditView` 中手写保存或同步逻辑。若新增引擎交互，应把它封装为新的编辑管线，并由 `editIo` 或 `editModel` 集中表达协议负载。

[本节不直接分析源码文件，无需来源]

## 附录

### 最小 API 清单

| 模块 | 名称 | 用途 |
| --- | --- | --- |
| `TextEditView` | `TextEditView` | 单文件编辑视图 |
| `TextEditView` | `releaseEditDoc` | 关闭标签时删除会话级文档 |
| `editModel` | `newEditDoc`、`getEditDoc`、`putEditDoc`、`deleteEditDoc` | 文档生命周期 |
| `editModel` | `computeLineEdit`、`editOpFor`、`replayOpFor` | 行区间到协议载荷 |
| `editModel` | `syncDocToEngine`、`convergeDocInLock`、`queueDocOp` | 收敛与串行化 |
| `editModel` | `isDocDirty`、`docNeedsSync`、`linesEqual`、`docLinesOf`、`linesToEditText` | 差量与格式转换 |
| `editIo` | `editorSyncIo` | 生成 `text/edit` IO |
| `EditFindBar` | `EditFindState`、`EditFindBarProps`、`EditFindBar` | 查找与替换界面 |
| `editViewBus` | `registerEditView`、`activeEditView` | 命令分发 |
| `editParams` | `textEditParams` | 协议参数构造 |

**章节来源**
- [ui/src/views/text-edit/TextEditView.tsx:602-604](file://ui/src/views/text-edit/TextEditView.tsx#L602-L604)
- [ui/src/views/text-edit/editModel.ts:80-154](file://ui/src/views/text-edit/editModel.ts#L80-L154)
- [ui/src/views/text-edit/editModel.ts:218-321](file://ui/src/views/text-edit/editModel.ts#L218-L321)
- [ui/src/views/text-edit/editIo.ts:17-26](file://ui/src/views/text-edit/editIo.ts#L17-L26)
- [ui/src/views/text-edit/editViewBus.ts:10-45](file://ui/src/views/text-edit/editViewBus.ts#L10-L45)
- [ui/src/protocol/editParams.ts:11-20](file://ui/src/protocol/editParams.ts#L11-L20)