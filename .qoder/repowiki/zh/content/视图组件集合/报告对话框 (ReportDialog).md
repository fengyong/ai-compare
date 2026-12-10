# 报告对话框 ReportDialog

<cite>
**本文引用的文件**
- [ReportDialog.tsx](file://ui/src/views/report/ReportDialog.tsx)
- [reportModel.ts](file://ui/src/views/report/reportModel.ts)
- [reportModel.test.ts](file://ui/src/views/report/reportModel.test.ts)
- [engineProcess.ts](file://ui/src/ipc/engineProcess.ts)
- [ReportGenerateParams.ts](file://ui/src/protocol/generated/ReportGenerateParams.ts)
- [ReportGenerateResult.ts](file://ui/src/protocol/generated/ReportGenerateResult.ts)
- [ReportLayout.ts](file://ui/src/protocol/generated/ReportLayout.ts)
- [ReportColorMode.ts](file://ui/src/protocol/generated/ReportColorMode.ts)
- [ReportWrapMode.ts](file://ui/src/protocol/generated/ReportWrapMode.ts)
- [ReportPatchStyle.ts](file://ui/src/protocol/generated/ReportPatchStyle.ts)
</cite>

## 目录

1. [介绍](#介绍)
2. [项目结构](#项目结构)
3. [核心组件与数据模型](#核心组件与数据模型)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考虑](#性能考虑)
8. [故障排查](#故障排查)
9. [结论](#结论)

## 介绍

`ReportDialog` 是 AI Compare 用户界面中用于生成各类会话报告的对话框。它把“视图配置”“参数构造”“引擎调用”和“输出落地”整合在一起，使文本、文件夹、同步、三路合并等比较结果都能统一导出为摘要、统计、补丁、XML、HTML、目录树或清单等格式。

本组件遵循两条前端行为约定：

- 表单只负责状态与可选值；
- 真正与底层差异引擎通信的参数构造、类型映射、HTML 转义、文件下载和浏览器打印等操作集中在 `reportModel.ts`，便于独立单元测试覆盖。

## 项目结构

```mermaid
graph TB
    ReportDialog["报告对话框<br/>ReportDialog.tsx"] --> reportModel["报告模型<br/>reportModel.ts"]
    ReportDialog --> engineProcess["引擎进程封装<br/>engineProcess.ts"]
    reportModel --> generatedParams["协议请求类型<br/>ReportGenerateParams.ts"]
    reportModel --> generatedResult["协议响应类型<br/>ReportGenerateResult.ts"]
    reportModel --> layoutType["布局类型<br/>ReportLayout.ts"]
    reportModel --> colorType["颜色模式<br/>ReportColorMode.ts"]
    reportModel --> wrapType["换行模式<br/>ReportWrapMode.ts"]
    reportModel --> patchType["补丁格式<br/>ReportPatchStyle.ts"]
    engineProcess --> sessionClose["会话关闭<br/>session/close"]
```

**图表来源**
- [ReportDialog.tsx:1-30](file://ui/src/views/report/ReportDialog.tsx#L1-L30)
- [reportModel.ts:1-27](file://ui/src/views/report/reportModel.ts#L1-L27)
- [engineProcess.ts:614-628](file://ui/src/ipc/engineProcess.ts#L614-L628)
- [engineProcess.ts:724-727](file://ui/src/ipc/engineProcess.ts#L724-L727)

### 文件职责

| 文件 | 主要职责 |
|---|---|
| `ReportDialog.tsx` | 打开对话框、维护表单状态、显示预览、调用报告生成并处理错误提示 |
| `reportModel.ts` | 按会话种类提供可用布局、构建引擎参数、HTML 包装、换行、文件名和投递逻辑 |
| `engineProcess.ts` | 将 `report/generate` 和 `session/close` 转换为远程过程调用 |
| `ReportGenerateParams.ts` | 声明报告生成的请求字段 |
| `ReportGenerateResult.ts` | 声明报告分块响应的内容、偏移、是否继续等字段 |
| `ReportLayout.ts` | 声明布局字符串联合类型 |
| `ReportColorMode.ts` | 声明彩色或单色输出 |
| `ReportWrapMode.ts` | 声明无换行、按字符硬折、按词换行 |
| `ReportPatchStyle.ts` | 声明普通、上下文、统一补丁格式 |
| [reportModel.test.ts](file://ui/src/views/report/reportModel.test.ts) | 校验布局可用性、默认表单、参数映射、换行、HTML 包装、会话句柄提取 |

**章节来源**
- [ReportDialog.tsx:1-311](file://ui/src/views/report/ReportDialog.tsx#L1-L311)
- [reportModel.ts:1-270](file://ui/src/views/report/reportModel.ts#L1-L270)
- [engineProcess.ts:610-740](file://ui/src/ipc/engineProcess.ts#L610-L740)

## 核心组件与数据模型

### 报告对话角色关系

```mermaid
classDiagram
    class ReportDialog {
        +form : "ReportForm"
        +target : "ReportTarget"
        +content : "string"
        +busy : "boolean"
        +error : "string"
        +generate() void
    }

    class ReportForm {
        +layout : "ReportLayout"
        +title : "string"
        +display : "ReportDisplayFilter"
        +dirDisplay : "ReportDirDisplayFilter"
        +ignoreUnimportant : "boolean"
        +lineNumbers : "boolean"
        +contextLines : "number"
        +patchStyle : "ReportPatchStyle"
        +delimiter : "csv | tsv"
        +color : "ReportColorMode"
        +wrap : "ReportWrapMode"
        +wrapColumns : "number"
        +includeFileLinks : "boolean"
        +columns : "ReportDirColumns"
    }

    class ReportGenerateParams {
        +sessionId : "string"
        +layout : "ReportLayout"
        +offset : "number"
        +limit : "number"
    }

    class ReportGenerateResult {
        +layout : "ReportLayout"
        +content : "string"
        +totalChars : "number"
        +offset : "number"
        +hasMore : "boolean"
    }

    class SessionCloseParams {
        +sessionId : "string"
    }

    ReportDialog --> ReportForm : "渲染并更新"
    ReportDialog --> ReportGenerateParams : "调用生成"
    ReportDialog --> ReportGenerateResult : "消费分块响应"
    engineProcess --> ReportGenerateParams : "发起 report/generate"
    engineProcess --> ReportGenerateResult : "返回分块结果"
    engineProcess --> SessionCloseParams : "可选释放会话"
```

**图表来源**
- [ReportDialog.tsx:56-116](file://ui/src/views/report/ReportDialog.tsx#L56-L116)
- [reportModel.ts:69-107](file://ui/src/views/report/reportModel.ts#L69-L107)
- [ReportGenerateParams.ts:14-66](file://ui/src/protocol/generated/ReportGenerateParams.ts#L14-L66)
- [ReportGenerateResult.ts:5-22](file://ui/src/protocol/generated/ReportGenerateResult.ts#L5-L22)
- [engineProcess.ts:610-628](file://ui/src/ipc/engineProcess.ts#L610-L628)

### 关键交互状态

| 状态 | 类型 | 作用 |
|---|---|---|
| `form` | `ReportForm` | 保存对话框中所有可调节报告选项 |
| `target` | `ReportTarget` | 选择“仅预览”“打印机”“HTML 文件”“文本文件”“剪贴板”或“浏览器查看” |
| `content` | `string` | 生成后的完整报告正文，用于预览和投递 |
| `busy` | `boolean` | 防止重复点击“生成”，并在加载时显示等待文案 |
| `error` | `string \| null` | 展示由引擎抛出的用户可读错误 |

### 会话类型与布局映射

每个会话种类对应一组可显示的布局。首页没有报告布局；文本、表格、十六进制、文件夹、同步、三路合并和图片各有不同组合。

| 会话类别 | 可用布局 |
|---|---|
| `home` | 无 |
| `text` | 并排、摘要、交错、补丁、CSV、XML、HTML、统计 |
| `edit` | 摘要、统计、HTML |
| `table` | 并排、摘要、交错、CSV、XML、HTML、统计 |
| `hex` | 并排、摘要、交错、XML、HTML、统计 |
| `folder` | 并排、摘要、XML、目录树、清单、统计、HTML |
| `sync` | 摘要、清单、统计、HTML |
| `merge` | 摘要、清单、统计、HTML |
| `merge3` | 摘要、并排、HTML、XML、统计 |
| `picture` | 并排、摘要、HTML |

**章节来源**
- [reportModel.ts:28-54](file://ui/src/views/report/reportModel.ts#L28-L54)
- [ReportLayout.ts:5-5](file://ui/src/protocol/generated/ReportLayout.ts#L5-L5)

## 架构总览

报告对话框的完整调用链从用户点击“生成”开始，直到最终下载到文件或写入浏览器窗口。

```mermaid
sequenceDiagram
    participant User as "用户"
    participant Dialog as "ReportDialog"
    participant Model as "reportModel"
    participant IPC as "engineProcess"
    participant Engine as "差异引擎"
    participant Browser as "操作系统与浏览器"

    User->>Dialog: "设置布局、样式、输出目标后点击生成"
    Dialog->>Model: "buildReportParams(form, sessionId, kind)"
    Model-->>Dialog: "ReportParams"
    Dialog->>IPC: "generateReport(params)"
    IPC->>Engine: "report/generate"
    Engine-->>IPC: "分块响应"
    IPC-->>Dialog: "ReportGenerateResult"
    loop "存在 hasMore 且偏移未完成"
        Dialog->>IPC: "携带 offset 再次拉取"
        IPC->>Engine: "report/generate(offset, limit)"
        Engine-->>IPC: "下一块"
    end
    Dialog->>Model: "wrapReportText(text, wrap, columns)"
    Model-->>Dialog: "已包装的报告文本"
    Dialog->>Model: "deliverReport(wrapped, target, layout)"
    alt "需要 HTML 输出"
        Model->>Browser: "下载文件、写入剪贴板、打开浏览器或打印"
    else "纯文本输出"
        Model->>Browser: "下载纯文本文件、写入剪贴板或打印"
    end
    Note over Engine,Model: "引擎侧按 Unicode 标量计数 totalChars 与 offset"
```

**图表来源**
- [ReportDialog.tsx:75-116](file://ui/src/views/report/ReportDialog.tsx#L75-L116)
- [reportModel.ts:109-140](file://ui/src/views/report/reportModel.ts#L109-L140)
- [reportModel.ts:228-270](file://ui/src/views/report/reportModel.ts#L228-L270)
- [engineProcess.ts:614-628](file://ui/src/ipc/engineProcess.ts#L614-L628)

## 详细组件分析

### ReportDialog 属性、事件与渲染管线

`ReportDialog` 不是受控组件，而是使用 React `useState` 管理本地 UI 状态。外部通过 `useShell` 提供的报告对话框开关传递 `dialog`。

| 维度 | 说明 |
|---|---|
| 传入信息 | 对话框对象中包含会话种类与 `sessionId` |
| 内部状态 | 表单、输出目标、预览文本、忙碌状态、错误消息 |
| 初始化时机 | 每次打开新 `dialog` 时重新创建默认表单，清空历史预览和错误 |
| 关键事件 | 各下拉框和复选框修改 `form`；按钮触发异步 `generate` |
| 失败表现 | 将引擎错误拼成中文提示，不阻断其他渲染 |
| 完成表现 | 先刷新预览，再根据输出目标执行文件下载、剪贴板或浏览器动作 |

#### 生成流程

```mermaid
flowchart TD
    Start(["用户点击生成"]) --> SetBusy["设置 busy = true 并清空历史错误"]
    SetBusy --> Build["构造 ReportParams"]
    Build --> FirstBlock["调用 report/generate 获取第一块"]
    FirstBlock --> HasMore{"hasMore 为真<br/>且返回内容非空?"}
    HasMore -->|是| Advance["按 content 长度计算下一个 offset"]
    Advance --> NextBlock["再次调用 report/generate"]
    NextBlock --> HasMore
    HasMore -->|否| Wrap["按换行模式包装全文"]
    Wrap --> Deliver["按目标输出到文件、剪贴板、浏览器或打印机"]
    Deliver --> Finish(["重置 busy"])
    HasMore -->|循环超过上限| Finish
```

**图表来源**
- [ReportDialog.tsx:75-116](file://ui/src/views/report/ReportDialog.tsx#L75-L116)

#### 关键属性与行为

| 属性 / 行为 | 含义 |
|---|---|
| `form.layout` | 当前报告布局 |
| `form.title` | 报告标题，会被裁剪、过滤 HTML 敏感字符后传给引擎 |
| `form.display` | 文本差异显示过滤器 |
| `form.dirDisplay` | 目录类会话的记录过滤器 |
| `form.patchStyle` | `normal`、`context`、`unified` |
| `form.delimiter` | CSV 或 TSV |
| `form.color` | `color` 或 `mono` |
| `form.wrap` | `none`、`character`、`word` |
| `form.contextLines` | 上下文行数，小于 0 时归一化为 0 |
| `form.wrapColumns` | 字符硬折列数，最小值为 1 |
| `form.ignoreUnimportant` | 忽略不重要差异 |
| `form.lineNumbers` | 显示行号 |
| `form.includeFileLinks` | HTML 报告中包含逐文件链接 |
| `form.columns` | 目录类会话的可显示列 |
| `target` | 输出目标 |
| `generate` | 主流程函数 |
| `close` | 关闭对话框回调 |
| `notice` | 通知回调 |

#### 最小使用方式

在 shell 层持有 `reportDialog` 后，可直接渲染 `ReportDialog`。典型使用路径包括：

1. 从打开报告的命令或右键菜单进入报告对话框；
2. shell 中的报告对话框条目携带当前 `Tab['kind']` 和 `sessionId`；
3. 对话框渲染 `LAYOUTS_BY_KIND[kind]` 对应的布局下拉框；
4. 用户点击“生成”后，由 `generateReport` 发起引擎请求；
5. 完成后按 `target` 决定交付结果。

具体实现细节可参考 [ReportDialog.tsx:56-116](file://ui/src/views/report/ReportDialog.tsx#L56-L116) 和 [ReportDialog.tsx:118-311](file://ui/src/views/report/ReportDialog.tsx#L118-L311)。

**章节来源**
- [ReportDialog.tsx:56-116](file://ui/src/views/report/ReportDialog.tsx#L56-L116)
- [ReportDialog.tsx:118-311](file://ui/src/views/report/ReportDialog.tsx#L118-L311)

### reportModel 的参数构造与响应解析

`reportModel.ts` 承担三种责任：

1. 暴露 `ReportKind`、`ReportTarget`、`ReportForm` 以及各布局、目标标签；
2. 把表单转换成引擎所需的 `ReportParams`；
3. 处理 HTML 转义、包装、文件命名、浏览器或剪贴板投递。

#### 参数构造要点

`buildReportParams` 接收表单、会话标识和会话种类，返回 `ReportParams`。它的规则包括：

| 输入 | 转换规则 |
|---|---|
| `title` | 去掉首尾空白；如果为空则省略该字段 |
| `title` | 过滤 HTML 敏感字符，避免注入 `<`、`&`、`"`、`'` |
| `display` | 原样传递给引擎 |
| `dirDisplay` | 原样传递给引擎 |
| `contextLines` | 用截断函数取整数，并以 0 作为下限 |
| `wrapColumns` | 以 1 作为下限 |
| `wrap` | 若布局是 HTML 且选择“按字符硬折”，则归一化为“按词换行” |
| `columns` | 仅在目录、同步或合并类会话中出现 |

这些规则在测试中被显式验证，例如负上下文行数变为 0、零列数变为 1、不安全标题被过滤、文件夹会话携带列、普通会话不携带列。

#### 响应解析与分块拼接

`ReportGenerateResult` 提供：

- `content`：当前块的内容；
- `totalChars`：全文 Unicode 标量总数；
- `offset`：当前块起始偏移；
- `hasMore`：是否还有后续块；
- `layout`：本次生成使用的布局。

对话框中的分块循环具有以下特性：

- 第一次请求的偏移为 0，每块最多 `REPORT_CHUNK` 个字符；
- 下一次偏移等于之前已经累积的 Unicode 字符数；
- 当 `hasMore` 为假，或者 `content` 为空时停止；
- 循环最多尝试 1000 次，用作异常路径保护；
- 每次读取成功后立即追加到 `text`；
- 全部到达后再进行换行包装，最后执行输出投递。

```mermaid
flowchart TD
    Request["发起 report/generate"] --> Response{"hasMore 为假<br/>或内容为空?"}
    Response -->|是| Concat["拼接 text"]
    Response -->|否| Move["offset += content.length"]
    Move --> Request
    Concat --> Wrap["换行包装"]
    Wrap --> Deliver["投递输出"]
```

**图表来源**
- [ReportDialog.tsx:75-116](file://ui/src/views/report/ReportDialog.tsx#L75-L116)
- [ReportGenerateResult.ts:5-22](file://ui/src/protocol/generated/ReportGenerateResult.ts#L5-L22)

**章节来源**
- [reportModel.ts:109-140](file://ui/src/views/report/reportModel.ts#L109-L140)
- [reportModel.ts:201-220](file://ui/src/views/report/reportModel.ts#L201-L220)
- [reportModel.test.ts:1-119](file://ui/src/views/report/reportModel.test.ts#L1-L119)

### 输出目标与渲染管线

`deliverReport` 接收包裹后的完整文本、输出目标、布局和通知回调。它会区分以下情况：

| 输出目标 | 行为 |
|---|---|
| 仅预览 | 不做文件操作 |
| 纯文本剪贴板 | 写入系统剪贴板，失败时提示不可用 |
| HTML 剪贴板 | 以 HTML 形式写入剪贴板 |
| 纯文本文件 | 以 `text/plain;charset=utf-8` 创建 Blob 并触发下载 |
| HTML 文件 | 对非 HTML 布局额外包裹合法 HTML 文档，再以 `text/html;charset=utf-8` 下载 |
| 浏览器查看 | 打开新窗口，`document.write` 写入文档并关闭流 |
| 打印预览 | 打开窗口、写入文档后调用 `window.print()` |
| 弹窗拦截 | 如果 `window.open` 返回空，提示用户允许弹窗 |

HTML 输出判定由 `isHtmlTarget` 控制。只要目标是 HTML 文件、HTML 剪贴板、打印机或浏览器，或者布局本身就是 `html`，就视为 HTML 输出。这样打印预览和浏览器查看能正确进入 HTML 分支。

对于非 HTML 布局但选择 HTML 输出的情况，`reportHtmlBody` 会把内容放入 `<pre>`，并用 `escapeHtml` 过滤 HTML 元字符。只有 `layout === 'html'` 时才原样输出引擎生成的 HTML，保证原始报告结构和内嵌脚本不受影响。

```mermaid
flowchart TD
    Text["完整报告文本"] --> IsPreview{"是否为仅预览?"}
    IsPreview -->|是| Done(["结束"])
    IsPreview -->|否| Target{"输出目标"}
    Target -->|剪贴板| Clipboard["写入剪贴板并提示"]
    Target -->|文件| File["生成 Blob 并触发下载"]
    Target -->|浏览器或打印机| Window["打开窗口写入 HTML"]
    Window --> Print{"是否为打印目标?"}
    Print -->|是| CallPrint["调用 window.print()"]
    Print -->|否| Done
    File --> Done
    Clipboard --> Done
```

**图表来源**
- [reportModel.ts:228-270](file://ui/src/views/report/reportModel.ts#L228-L270)

**章节来源**
- [reportModel.ts:186-226](file://ui/src/views/report/reportModel.ts#L186-L226)
- [reportModel.ts:228-270](file://ui/src/views/report/reportModel.ts#L228-L270)

### 与底层引擎的调用序列

`ReportDialog` 本身不调用 JSON-RPC。真正的引擎通道位于 `engineProcess.ts`，其中：

| 调用点 | RPC 方法 | 用途 |
|---|---|---|
| `generateReport` | `report/generate` | 提交会话快照、布局与可选参数，取得报告字符串或分块 |
| `closeSession` | `session/close` | 释放指定会话 |

对话框在一次生成过程中可能多次调用 `report/generate`，因为大型 HTML 报告会按 `offset` 和 `limit` 分批返回。`session/close` 通常不在 `ReportDialog` 中直接调用；它在其它流程中清理长时间存活的图片、表格、十六进制等会话，或由上层会话生命周期管理模块决定是否关闭会话。

```mermaid
sequenceDiagram
    participant View as "ReportDialog"
    participant Process as "engineProcess.generateReport"
    participant Transport as "JSON-RPC 传输层"
    participant Server as "引擎服务端"

    View->>Process: "generateReport(ReportParams)"
    Process->>Transport: "request('report/generate', params, 超时)"
    Transport->>Server: "发送 sessionId + layout + 可选参数"
    Server-->>Transport: "报告块"
    Transport-->>View: "ReportGenerateResult"
    opt "hasMore 为真"
        View->>Process: "携带 offset 再次调用"
        Process->>Server: "report/generate(offset, limit)"
        Server-->>Process: "后续块"
    end
    View-->>View: "拼接文本、包装、交付"
```

**图表来源**
- [ReportDialog.tsx:75-116](file://ui/src/views/report/ReportDialog.tsx#L75-L116)
- [engineProcess.ts:614-628](file://ui/src/ipc/engineProcess.ts#L614-L628)
- [engineProcess.ts:724-727](file://ui/src/ipc/engineProcess.ts#L724-L727)

## 依赖关系分析

```mermaid
graph LR
    Types["协议生成类型"] --> Model["reportModel.ts"]
    Params["ReportGenerateParams.ts"] --> Model
    Result["ReportGenerateResult.ts"] --> Dialog["ReportDialog.tsx"]
    Layout["ReportLayout.ts"] --> Model
    Color["ReportColorMode.ts"] --> Model
    Wrap["ReportWrapMode.ts"] --> Model
    Patch["ReportPatchStyle.ts"] --> Model
    Model --> Dialog
    Dialog --> Ipc["engineProcess.ts"]
    Ipc --> Protocol["JSON-RPC 客户端"]
    Protocol --> Engine["report/generate"]
    Ipc --> Close["session/close"]
```

**图表来源**
- [reportModel.ts:1-13](file://ui/src/views/report/reportModel.ts#L1-L13)
- [ReportGenerateParams.ts:1-67](file://ui/src/protocol/generated/ReportGenerateParams.ts#L1-L67)
- [ReportGenerateResult.ts:1-23](file://ui/src/protocol/generated/ReportGenerateResult.ts#L1-L23)
- [ReportLayout.ts:1-6](file://ui/src/protocol/generated/ReportLayout.ts#L1-L6)
- [ReportColorMode.ts:1-6](file://ui/src/protocol/generated/ReportColorMode.ts#L1-L6)
- [ReportWrapMode.ts:1-6](file://ui/src/protocol/generated/ReportWrapMode.ts#L1-L6)
- [ReportPatchStyle.ts:1-6](file://ui/src/protocol/generated/ReportPatchStyle.ts#L1-L6)
- [engineProcess.ts:610-740](file://ui/src/ipc/engineProcess.ts#L610-L740)

### 对外类型契约

| 类型 | 取值 | 说明 |
|---|---|---|
| `ReportLayout` | `summary`、`sideBySide`、`interleaved`、`patch`、`html`、`xml`、`csv`、`tree`、`list`、`stats` | 报告布局族 |
| `ReportColorMode` | `color`、`mono` | HTML 输出彩色或单色 |
| `ReportWrapMode` | `none`、`character`、`word` | 无换行、按字符硬折、按词换行 |
| `ReportPatchStyle` | `normal`、`context`、`unified` | 补丁输出格式 |
| `ReportGenerateParams` | `sessionId`、`layout`、`title`、`display`、`dirDisplay`、`ignoreUnimportant`、`lineNumbers`、`contextLines`、`patchStyle`、`delimiter`、`color`、`wrap`、`wrapColumns`、`columns`、`includeFileLinks`、`offset`、`limit` | 报告生成请求 |
| `ReportGenerateResult` | `layout`、`content`、`totalChars`、`offset`、`hasMore` | 报告生成响应 |

**章节来源**
- [ReportLayout.ts:1-6](file://ui/src/protocol/generated/ReportLayout.ts#L1-L6)
- [ReportColorMode.ts:1-6](file://ui/src/protocol/generated/ReportColorMode.ts#L1-L6)
- [ReportWrapMode.ts:1-6](file://ui/src/protocol/generated/ReportWrapMode.ts#L1-L6)
- [ReportPatchStyle.ts:1-6](file://ui/src/protocol/generated/ReportPatchStyle.ts#L1-L6)
- [ReportGenerateParams.ts:14-66](file://ui/src/protocol/generated/ReportGenerateParams.ts#L14-L66)
- [ReportGenerateResult.ts:5-22](file://ui/src/protocol/generated/ReportGenerateResult.ts#L5-L22)

## 性能考虑

### 大体积 HTML 报告的分块策略

HTML 报告可能非常庞大，因此：

1. 请求体携带 `offset` 与 `limit`；
2. 单次最大字符数为 `REPORT_CHUNK`，即 64 KB；
3. 引擎按 Unicode 标量计数字符；
4. 客户端用 `Array.from` 计算实际字符长度，而非 JS 字符串长度；
5. 拼接完成后只做一次全局换行包装。

这种“增量拉取 + 末尾统一包装”的方式避免了对中间大块反复重算，也让 `preview` 区域能够显示最后一次收到的内容。

### 换行复杂度

`wrapReportText` 先按换行符拆分为行，再对每一行按字符或按词切分：

| 换行模式 | 近似时间复杂度 | 适用场景 |
|---|---|---|
| `none` | O(n) | 长行较多、无需截断的输出 |
| `character` | O(n) | 日志、原始字节输出等严格定长行 |
| `word` | O(n) | 英文报告，尽量保留单词边界 |

由于 `wrap` 只在全部拉取结束后调用一次，不会在循环内频繁执行。

### 输出副作用成本

- 剪贴板写入属于 I/O 操作，需捕获不可用情况；
- `URL.createObjectURL` 会在下载后及时释放，减少内存残留；
- 浏览器 `document.write` 在 `window.close()` 前不应产生后续异步写入；
- 打印预览仅在支持 `window.print()` 的浏览器环境生效。

[本节为通用性能指导，不直接引用具体实现片段]

## 故障排查

| 现象 | 可能原因 | 排查建议 |
|---|---|---|
| 点击生成无响应 | 仍处在 `busy` 状态或未选择有效布局 | 检查按钮禁用标记和 `LAYOUTS_BY_KIND[kind]` 是否至少有一个布局 |
| 预览显示空报告 | 引擎返回块顺序错误或 `offset` 累加不正确 | 确认每次循环都使用 `Array.from(content).length` 累加偏移 |
| 提示“报告生成失败” | 引擎返回 JSON-RPC 错误、超时或内容损坏 | 查看 `error` 拼装的错误消息，并检查 `generateReport` 超时 |
| HTML 文件内容被当作标签解析 | 非 HTML 布局被包装进 HTML 但未转义 | 检查 `reportHtmlBody` 与 `escapeHtml` |
| 浏览器拦截下载 | 弹出窗口被阻止 | 使用 `browser` 或 `printer` 前先允许弹窗，或改用 HTML 文件输出 |
| 剪贴板权限不足 | 浏览器环境缺少安全上下文 | 捕获剪贴板异常并提示改用文件输出 |
| 超长报告卡顿 | 报告远超 `REPORT_CHUNK` | 保持 `limit` 固定，让分块循环逐步推进；不要在循环内做 DOM 插入 |

**章节来源**
- [ReportDialog.tsx:75-116](file://ui/src/views/report/ReportDialog.tsx#L75-L116)
- [reportModel.ts:201-270](file://ui/src/views/report/reportModel.ts#L201-L270)
- [engineProcess.ts:614-628](file://ui/src/ipc/engineProcess.ts#L614-L628)
- [engineProcess.ts:724-727](file://ui/src/ipc/engineProcess.ts#L724-L727)
- [reportModel.test.ts:62-119](file://ui/src/views/report/reportModel.test.ts#L62-L119)

## 结论

`ReportDialog` 是 AI Compare 报告能力的用户入口，其设计重点在于：

- 用 `ReportForm` 表达完整的 UI 配置；
- 用 `buildReportParams` 把 UI 字段稳定映射为 `ReportGenerateParams`；
- 用分块循环把大型 HTML 报告安全聚合为单一字符串；
- 用 `deliverReport` 集中处理剪贴板、文件和浏览器输出；
- 用 `isHtmlTarget`、`reportHtmlBody` 和 `escapeHtml` 保证非 HTML 输出也能安全显示在 HTML 容器中。

这套分工既满足 FR-RPT-001 和 FR-RPT-002 所要求的外观与交互，也保留了与底层 `report/generate` 及 `session/close` 扩展点的清晰边界。新增报告目标或布局时，优先在 `reportModel.ts` 和类型定义处扩展，再由 `ReportDialog.tsx` 增加少量输入控件。

[本节为总结性内容，不直接引用特定代码行]