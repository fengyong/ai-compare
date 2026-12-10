# NDJSON 协议服务器与请求分发

<cite>
**本文档引用的文件**
- [engine/ai-engine/src/main.rs](file://engine/ai-engine/src/main.rs)
- [engine/ai-engine/src/lib.rs](file://engine/ai-engine/src/lib.rs)
- [engine/ai-engine/src/server.rs](file://engine/ai-engine/src/server.rs)
- [engine/ai-engine/src/handlers.rs](file://engine/ai-engine/src/handlers.rs)
- [engine/ai-engine/src/mapping.rs](file://engine/ai-engine/src/mapping.rs)
- [engine/ai-engine/src/outbound.rs](file://engine/ai-engine/src/outbound.rs)
- [engine/ai-protocol/src/lib.rs](file://engine/ai-protocol/src/lib.rs)
- [engine/ai-protocol/src/types.rs](file://engine/ai-protocol/src/types.rs)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 简介

`ai-engine` 是 `ai-compare` 的 headless 引擎进程，对外暴露基于 NDJSON（每行一条 JSON 消息）承载的 JSON-RPC 2.0 协议。它的职责可以概括为三条：

1. **传输层**：从标准输入逐行读取消息，写入标准输出；标准错误用于日志。
2. **调度层**：把方法名映射到具体处理函数，维护会话表，负责取消注册、出站背压和 panic 隔离。
3. **适配层**：把协议层的 JSON 参数转换成 `ai-core`、`ai-dir`、`ai-vfs` 的真实类型，再把领域结果序列化为协议 DTO。

本文围绕以下问题展开：`server::run_stdio` 的 NDJSON 读写循环与请求绑定、initialize/shutdown 握手与协议版本协商、`handlers::dispatch` 的方法命名空间接线以及可取消方法白名单、`mapping.rs` 的参数映射逻辑、以及串行执行模型与并发边界。

**章节来源**
- [engine/ai-engine/src/lib.rs:1-47](file://engine/ai-engine/src/lib.rs#L1-L47)
- [engine/ai-protocol/src/lib.rs:1-20](file://engine/ai-protocol/src/lib.rs#L1-L20)

## 项目结构

`ai-engine` crate 采用按职责分模块的 Rust 工程组织方式：入口、服务端循环、分发器、参数映射、出站队列与辅助模块分层清晰。

```mermaid
graph TB
    Main["main.rs<br/>参数解析、Tokio 运行时"] --> Server["server.rs<br/>NDJSON 读循环、会话、出站入队"]
    Server --> Dispatcher["handlers.rs<br/>方法分发、会话管理"]
    Dispatcher --> Mapping["mapping.rs<br/>协议与业务类型互转"]
    Server --> Outbound["outbound.rs<br/>有界队列、背压、关闭传播"]
    Dispatcher --> Core["ai-core<br/>文本/合并/表格/HX 比较"]
    Dispatcher --> Dir["ai-dir<br/>目录扫描、执行、三向合并"]
    Dispatcher --> Vfs["ai-vfs<br/>本地/路由/VFS 路径"]
    Dispatcher --> Protocol["ai-protocol<br/>协议常量、DTO、版本"]
    Server --> Protocol
```

**图示来源**
- [engine/ai-engine/src/main.rs:1-101](file://engine/ai-engine/src/main.rs#L1-L101)
- [engine/ai-engine/src/server.rs:1-260](file://engine/ai-engine/src/server.rs#L1-L260)
- [engine/ai-engine/src/handlers.rs:1-140](file://engine/ai-engine/src/handlers.rs#L1-L140)
- [engine/ai-engine/src/mapping.rs:1-50](file://engine/ai-engine/src/mapping.rs#L1-L50)
- [engine/ai-protocol/src/lib.rs:1-20](file://engine/ai-protocol/src/lib.rs#L1-L20)

### 关键二进制与库

| 构件 | 作用 | 关键实现位置 |
| --- | --- | --- |
| `ai-engine` 二进制 | 启动参数解析、Tokio `multi_thread` 运行时、调用 `server::run_stdio` | [engine/ai-engine/src/main.rs](file://engine/ai-engine/src/main.rs) |
| `ai_engine` 库 | 导出 `ServerOptions`、模块树（`batch`、`cancel`、`handlers`、`mapping`、`outbound`、`pump`、`server`） | [engine/ai-engine/src/lib.rs](file://engine/ai-engine/src/lib.rs) |
| `ServerOptions` | `record_path` 录制路径与 `max_delta_batch_rows` 批次上限 | [engine/ai-engine/src/lib.rs:27-47](file://engine/ai-engine/src/lib.rs#L27-L47) |

CLI 仅接受 `--stdio`、`--record <file>` 与 `--log-level <level>`；`--log-level` 透传环境变量 `AI_ENGINE_LOG`，实际级别由日志模块从该变量读取。未知参数直接打印用法并返回退出码 2。

**章节来源**
- [engine/ai-engine/src/main.rs:20-101](file://engine/ai-engine/src/main.rs#L20-L101)
- [engine/ai-engine/src/lib.rs:27-47](file://engine/ai-engine/src/lib.rs#L27-L47)

## 核心组件

### run_stdio 的 NDJSON 帧读写循环

`run_stdio` 是整个引擎的外部循环。它完成以下步骤：

1. 构建共享的 `HandlerCtx` 与 `CancelRegistry`。
2. 打开录制器（`--record`），失败时记录警告而非禁用录制。
3. 建立有界出站通道，把接收端交给独立的 `writer_task` 写入 stdout。
4. 用 `BufReader<stdin>.lines()` 逐行消费；空行跳过。
5. 对每一行做三步校验：JSON 解析、JS 安全整数范围、信封合法性。
6. 根据是否存在 `id` 字段区分**请求**与**通知**。

```mermaid
flowchart TD
    Start(["进入 run_stdio"]) --> Build["创建上下文、取消表、录制器"]
    Build --> Writer["spawn writer_task<br/>绑定 stdout"]
    Writer --> Loop["lines() 读取下一行"]
    Loop --> Empty{"行是否为空？"}
    Empty -->|是| Loop
    Empty -->|否| Parse{"JSON 解析成功？"}
    Parse -->|否| FailNull["以 id=null 返回 PARSE_ERROR"]
    FailNull --> Loop
    Parse -->|是| SafeInt{"存在 JS 不安全整数？"}
    SafeInt -->|是| Warn["记录警告并跳过（id 非空时返回 INVALID_PARAMS）"]
    Warn --> Loop
    SafeInt -->|否| IdCheck{"存在 id 字段？"}
    IdCheck -->|是| Envelope{"RPCRequest 合法且 jsonrpc=2.0？"}
    Envelope -->|否| InvalidReq["返回 INVALID_REQUEST"]
    InvalidReq --> Loop
    Envelope -->|是| Shutdown{"method == shutdown？"}
    Shutdown -->|是| Drain["等待前序任务后应答并 break"]
    Shutdown -->|否| Queue["注册取消、入队 process_request"]
    IdCheck -->|否| Notification["尝试反序列化为通知"]
    Notification --> Cancel{"method == $/cancel？"}
    Cancel -->|是| Registry["更新请求级或会话级取消标记"]
    Cancel -->|否| Ignore["忽略其他通知"]
    Registry --> Loop
    Ignore --> Loop
    Drain --> End(["退出读循环"])
```

**图示来源**
- [engine/ai-engine/src/server.rs:234-460](file://engine/ai-engine/src/server.rs#L234-L460)

关于 `id` 的处理有几个重要细节：

- 无法确定 `id` 时统一返回 `RequestId::Null(None)`，避免旧的固定 `id=0` 造成客户端应答冲突。
- JSON 解析失败的错误应答使用 `RpcResponse::failure`，并把原始值中的 id 尽量回显。
- 数字契约检查在强类型解析前进行；`find_unsafe_integer` 会报告具体字段路径，便于定位超大请求 ID。

当收到 `shutdown` 请求时，引擎不会立即退出读循环：它先脱离当前链、等待**所有先到达的请求**完成，再发送成功响应才 `break`。这符合 LSP 语义。

**章节来源**
- [engine/ai-engine/src/server.rs:234-460](file://engine/ai-engine/src/server.rs#L234-L460)
- [engine/ai-protocol/src/types.rs:24-85](file://engine/ai-protocol/src/types.rs#L24-L85)

### initialize → shutdown 会话生命周期与版本协商

协议规定引擎必须通过 `initialize` 先验证能力，再通过 `session/close` 逐个释放会话资源；`shutdown` 则要求引擎在写出已排队输出后再终止。

`initialize` 的验证顺序为：

1. 必须携带 `params`，否则返回 `INVALID_PARAMS`。
2. 将 `params` 反序列化为 `InitializeParams`；解析失败同样返回 `INVALID_PARAMS`。
3. 取出 `protocol_version` 的 major 段，与服务端 `PROTOCOL_VERSION` 比较；major 不兼容即拒绝握手。
4. 成功后返回包含 `protocol_version`、`EngineInfo` 与 `capabilities` 的 `InitializeResult`。

`capabilities` 声明了 `dir_compare`、`text_compare` 与 `inline_diff` 三项能力。值得注意的是，取消能力不再被全局广播：只有 `CANCELLABLE_METHODS` 中列出的方法才真正消费 `CancelFlag`。

`shutdown` 不走普通分发流程，而是在 `run_stdio` 的请求分支内识别。它先取走 `chain_prev`，异步等待前序任务完成后发送成功应答，最后让主循环 `break`。退出阶段会：

1. 最多等待 2 秒让在途请求收尾。
2. `cancel_all_dir_sessions` 置位会话取消旗标，使后台 pump 退出。
3. 如发生背压导致阻塞超过限时，触发 `Shutdown.fire()` 解除阻塞。
4. 等待 writer 任务结束（最长 5 秒），保证 `stdout` 管道完全刷新。

`server.rs` 还定义了多个会话数据结构，它们是同一张 `SessionMap` 的取值类型：

| 会话结构 | 主要持有数据 | 对应方法命名空间 |
| --- | --- | --- |
| `TextSessionData` | 两侧 `LineTable`、`sections`、`DiffConfig`、编辑状态、编码 | `text/*` |
| `MergeSessionData` | 三方 `LineTable`、`MergeModel`、`decisions` | `text/merge3/*` |
| `TableSessionData` | 双方 `TableData`、`TableDiffModel` | `table/*` |
| `HexSessionData` | 字节流、`HexDiffModel`、字节状态图 | `hex/*` |
| `PictureSessionData` | `PictureDiffResult` | `picture/*` |
| `DirSessionData` | `DirModel`、旧扫描结果、根路径 | `dir/*` |
| `DirMergeSessionData` | `MergeRoots`、`MergeScanResult` | `dir/merge*` |

**章节来源**
- [engine/ai-engine/src/server.rs:23-200](file://engine/ai-engine/src/server.rs#L23-L200)
- [engine/ai-engine/src/handlers.rs:150-210](file://engine/ai-engine/src/handlers.rs#L150-L210)
- [engine/ai-engine/src/server.rs:380-460](file://engine/ai-engine/src/server.rs#L380-L460)
- [engine/ai-protocol/src/lib.rs:27-33](file://engine/ai-protocol/src/lib.rs#L27-L33)

### dispatch 与各 method 命名空间的接线关系

`handlers::dispatch` 是协议方法的总入口。它把字符串 `method` 与 `ai_protocol::method` 常量匹配，再调用相应处理函数。

| 命名空间 | 典型方法 | 分发目标 | 特殊行为 |
| --- | --- | --- | --- |
| `session` | `session/close` | `session_close` | 释放对应会话；无会话或已关闭应返回合适的失败 |
| `dir` | `dir/open` | `dir_open` | 可能返回 `WithDeferredPump`，延迟启动后台 delta 推送 |
| `dir` | `dir/expand` | `dir_expand` | 子树懒展开 |
| `dir` | `dir/filter` | `dir_filter` | 三类过滤器写入会话 |
| `dir` | `dir/align` | `dir_align` | 手动对齐 |
| `dir` | `dir/execute` | `dir_execute` | dryRun 或执行 + rescan；需要 `CancelFlag` |
| `dir` | `dir/compareContent` | `dir_compare_content` | CRC/二进制/规则内容比较 |
| `text` | `text/open` | `text_open` | 幂等指纹判定、单侧编辑会话、未保存编辑保护 |
| `text` | `text/sections` | `text_sections` | 分批 diff 行 |
| `text` | `text/lines` | `text_lines` | 行分页 |
| `text` | `text/inlineDiff` | `text_inline_diff` | 懒计算行内差异 |
| `text` | `text/edit` | `text_edit` | 增量重 diff |
| `text` | `text/save` | `text_save` | 按 `SideEncoding` 回写 |
| `text/merge3` | `merge3_open/sections/decide/output/save` | 对应 merge3 handler | 不可变模型 + 可变决策表 |
| `table` | `table/open`、`table/sections` | `table_open`、`table_sections` | 表格模型 + 按需分页 |
| `hex` | `hex/open`、`hex/bytes` | `hex_open`、`hex_bytes` | 字节偏移分页 |
| `text/patch/apply` | `TEXT_PATCH_APPLY` | `patch_apply` | 应用补丁并生成结果 |
| `formats` | `formats/list/save/load` | `formats_*` | 会话期 `FormatRegistry` |
| `rules` | `rules/get/set` | `rules_get`、`rules_set` | 三层规则集 |
| `report` | `report/generate` | `report_generate` | 报告生成 |
| `picture` | `picture/open` | `picture_open` | 图片比较，块数有限保护 |
| 未注册方法 | — | 分支末尾 | 返回 `METHOD_NOT_FOUND` 及“未知方法”信息 |

`dispatch` 最后一个通配分支会把所有不在已知列表中的方法名转为错误对象，其错误码来自 `ai_protocol::error::codes::METHOD_NOT_FOUND`，message 形如“未知方法: {name}”。这是客户端检测拼错方法与未来扩展发现的重要信号。

**章节来源**
- [engine/ai-engine/src/handlers.rs:110-200](file://engine/ai-engine/src/handlers.rs#L110-L200)

### CANCELLABLE_METHODS 白名单与处理分支

`ai_protocol::method::CANCELLABLE_METHODS` 是一个只增不改的方法常量数组，目前包含四个方法：

| 方法常量 | 名称 | 取消粒度 | 说明 |
| --- | --- | --- | --- |
| `DIR_OPEN` | `dir/open` | 请求级 | 扫描阶段在 await 点之间检查取消标记 |
| `DIR_EXECUTE` | `dir/execute` | 请求级 | 批量文件操作可中断 |
| `DIR_MERGE_SCAN` | `dir/mergeScan` | 请求级 | 扫描与 diff3 分类可中断 |
| `DIR_MERGE_EXECUTE` | `dir/mergeExecute` | 请求级 | 计划执行可部分成功并中断 |

白名单的意义在于**精确承诺**。`initialize` 的 `capabilities.cancel` 不再返回全局真值，UI 只能根据这张表决定是否支持 `$ / cancel`。与之对应的是 `$/cancel` 通知处理：

- 旧载荷 `{ "id": ... }` 命中请求级取消。
- 新载荷 `{ "sessionId": "..." }` 命中会话级取消；即使 `dir/open` 已经完成并推送首批 delta，后续 pump 推送也能停止。
- 缺少 `id` 或 `sessionId` 的通知只记录警告并忽略。

每个可取消方法的处理器都接收一个 `ai_dir::CancelFlag(cancel_flag)`。注意 `dispatch` 本身不消费取消标记——它只是按约定把同一个 `CancelFlag` 传给需要检查的点。若新增可取消方法却忘记接入，会在测试回归中被 `handlers.rs` 中的断言捕获。

```mermaid
sequenceDiagram
    participant UI as "调用方"
    participant Engine as "run_stdio 读循环"
    participant Registry as "CancelRegistry"
    participant Handler as "可取消 handler"
    participant Pump as "pump 后台任务"

    UI->>Engine: 请求 dir/open
    Engine->>Registry: register_request(键)
    Registry-->>Engine: CancelFlag
    Engine->>Handler: dispatch("dir/open", params, CancelFlag)
    Handler-->>Engine: Handled(带泵启动)
    Engine->>Pump: spawn(session_id, model, out, max_batch_rows)
    Pump-->>UI: dir/delta、dir/progress
    UI->>Engine: 通知 $/cancel { "id": ... }
    Engine->>Registry: cancel_request(key)
    Registry-->>Handler: 取消标志被置位
    Note over Handler,Pump: await 点继续下一次轮询时退出
```

**图示来源**
- [engine/ai-protocol/src/lib.rs:105-125](file://engine/ai-protocol/src/lib.rs#L105-L125)
- [engine/ai-engine/src/server.rs:410-460](file://engine/ai-engine/src/server.rs#L410-L460)

**章节来源**
- [engine/ai-protocol/src/lib.rs:105-128](file://engine/ai-protocol/src/lib.rs#L105-L128)
- [engine/ai-engine/src/server.rs:410-460](file://engine/ai-engine/src/server.rs#L410-L460)

### mapping.rs 的参数映射逻辑

`mapping.rs` 的核心任务是“边界转换”：外部协议类型不能直接进入领域层，反过来也一样。

#### 错误映射

| 源头类型 | 目标 RPC 错误码 | 典型 message |
| --- | --- | --- |
| `VfsError::NotFound` | `PATH_NOT_FOUND` | “路径不存在: {path}” |
| `VfsError::NotADirectory` | `PATH_NOT_FOUND` | “不是目录: {path}” |
| `VfsError::NotAFile` | `PATH_NOT_FOUND` | “不是文件: {path}” |
| `VfsError::InvalidPath` | `INVALID_PARAMS` | “非法路径: {msg}” |
| `VfsError::InvalidEncoding` | `INVALID_ENCODING` | “文件不是合法 UTF-8 文本: {path}” |
| `VfsError::Cancelled` | `REQUEST_CANCELLED` | “操作被取消” |
| `VfsError::AlreadyExists` | `SESSION_EXISTS` | “目标已存在: {path}” |
| `VfsError::Io` | `INTERNAL_ERROR` | “IO 错误: {err}” |

目录扫描错误还会把根缺失、取消、VFS 错误、内容比较失败分别映射到对应的 RPC 错误。

#### 领域 DTO 转换

- `section_to_dto`：`ai_core::sections::Section` → `ai_protocol::Section`，其中 `kind`、`important`、`inline` 三个枚举逐项翻译。
- `summary_to_dto`：`ai_core::DiffSummary` → `ai_protocol::DiffSummary`。
- `inline_span_to_dto`、`inline_line_diff_to_dto`：构造行内差分区与行结果 DTO。
- `side_from_dto` / `side_to_dto`：左右两侧别的双向转换。
- `text_options_from_dto`：协议 `TextDiffOptions` 拆成 `ai_core::TextDiffOptions`，包括算法、空白模式、大小写与 EOL 忽略。
- `importance_from_dto`：协议重要性选项逐项复制。
- `manual_from_dto`：手动对齐锚点、隔离区间、近似匹配等翻译成 `ManualAlignOptions`。

这种一一对应的映射避免了领域层知道协议类型，也方便单独为协议层运行 ts-rs 导出与 TS 类型再生。

**章节来源**
- [engine/ai-engine/src/mapping.rs:1-200](file://engine/ai-engine/src/mapping.rs#L1-L200)

## 架构总览

下图展示一次正常请求从 stdin 到达、经串行链执行、最终写出响应的完整通路。

```mermaid
sequenceDiagram
    participant Reader as "stdin 读取器"
    participant Runner as "run_stdio 循环"
    participant Chain as "串行链 previous task"
    participant Process as "process_request"
    participant Dispatch as "handlers::dispatch"
    participant Session as "会话表 SessionMap"
    participant Writer as "writer_task 出站通道"

    Reader->>Runner: 一行 NDJSON
    Runner->>Runner: 解析 JSON、安全检查、判断请求或通知
    alt 带 id 的请求
        Runner->>Chain: 等待前一请求 JoinHandle
        Chain-->>Runner: 完成
        Runner->>Process: spawn(AssertUnwindSafe(dispatch))
        Process->>Dispatch: 方法名分发
        Dispatch->>Session: 查询或创建会话
        Session-->>Dispatch: 会话数据
        Dispatch-->>Process: Handled
        Process->>Writer: Response/Notification
        Writer-->>Reader: NDJSON 响应
        Note over Process: panic 被 AssertUnwindSafe 捕获
    else 通知
        Runner->>Runner: $/cancel 更新取消表
    end
```

**图示来源**
- [engine/ai-engine/src/server.rs:234-460](file://engine/ai-engine/src/server.rs#L234-L460)
- [engine/ai-engine/src/server.rs:520-620](file://engine/ai-engine/src/server.rs#L520-L620)
- [engine/ai-engine/src/handlers.rs:110-200](file://engine/ai-engine/src/handlers.rs#L110-L200)

### 串行化执行模型与并发边界

引擎采用“**请求串行、后台惰性**”的两级并发模型：

| 维度 | 约束 | 原因 |
| --- | --- | --- |
| 请求执行顺序 | 严格按到达顺序串行 | golden 快照与录制回放要求确定性输出 |
| 单个请求内部 | 可异步 await | 允许 I/O 与扫描挂起 |
| 取消 | 通过 `AtomicBool` 在 await 点检查 | 不抢占，只在同步点退出 |
| 后台 delta 推送 | 常驻 `pump` 任务独立运行 | `dir/open` 立即应答后才启动 |
| 通知顺序 | 与所属请求同一出站 FIFO | `Handled` 内 response 先于 notifications 入队 |
| 会话访问 | 由 `Mutex<SessionMap>` 串行 | 同会话不允许数据竞争 |
| 格式与规则表 | `Arc<Mutex<...>>` | 进程期权威态 |

串行链的实现非常朴素但也关键：每个请求先把 `chain_prev` 上的 `JoinHandle` 接住并在其 `await` 结束后才开始本请求；完成后替换为新 handle。这意味着**同时只有一个请求在执行体代码**，而 I/O 与扫描仍可异步挂起。

并发边界的几个硬约束：

1. `process_request` 在 `tokio::spawn` 中运行，并用 `AssertUnwindSafe` 包裹 `dispatch`。
2. `chain_prev` 的 `let _ = p.await` 会**吞掉 JoinError**；因此 panic 必须由 `process_request` 内部的捕获统一转为 `-32603 InternalError`。如果缺少兜底，请求将永不应答。
3. 后端 `mpsc` 队列改为有界容量 `OUTBOUND_CAPACITY = 128`。生产者满时 `reserve()` 阻塞，而不是无限堆积消息。
4. 慢读者场景下，两重保险解除阻塞：进程级 `Shutdown.fire()` 与会话级取消标记。`send_with_cancel` 每 100ms 检查取消，避免长期死锁。
5. 正常读者存在时，背压与关闭信号都不会触发，所有消息最终有序写出。

```mermaid
flowchart LR
    Req["请求"] --> Serial["串行链：<br/>await 前序 JoinHandle"]
    Serial --> Spawn["tokio::spawn + AssertUnwindSafe"]
    Spawn --> Dispatch["handlers::dispatch"]
    Dispatch --> Domain["ai-core / ai-dir / ai-vfs"]
    Domain --> Handle["Handled 封装"]
    Handle --> Queue["OutboundTx 有界队列"]
    Queue --> Write["writer_task -> stdout"]
    Queue -. 队列满 .-> BackPressure["阻塞生产者"]
    BackPressure -. 100ms 轮询 .-> Cancel["取消或 Shutdown.fire"]
```

**图示来源**
- [engine/ai-engine/src/server.rs:234-460](file://engine/ai-engine/src/server.rs#L234-L460)
- [engine/ai-engine/src/server.rs:520-620](file://engine/ai-engine/src/server.rs#L520-L620)
- [engine/ai-engine/src/outbound.rs:1-160](file://engine/ai-engine/src/outbound.rs#L1-L160)

**章节来源**
- [engine/ai-engine/src/server.rs:520-620](file://engine/ai-engine/src/server.rs#L520-L620)
- [engine/ai-engine/src/outbound.rs:1-160](file://engine/ai-engine/src/outbound.rs#L1-L160)
- [engine/ai-engine/src/lib.rs:1-26](file://engine/ai-engine/src/lib.rs#L1-L26)

## 详细组件分析

### server.rs：会话模型、录制器与出站协调

`server.rs` 承担了三件大事：会话数据定义、NDJSON 帧协调、退出时的清理。

**会话数据类型**

`Session` 是 `HashMap<String, Session>` 的值域，其中键即 JSON-RPC `id` 或客户端生成的会话标识。每种会话结构都记录了“打开时的配置指纹”，以便幂等重开。例如 `TextSessionData.open_fingerprint` 存储省略 `sessionId` 后的原样 `text/open` 载荷：指纹相同就静幂等复用当前 `rev` 与未保存编辑状态；不同则返回 `411 SESSION_EXISTS`，绝不覆盖。

`SideEncoding` 解决了 R3-15 的关键问题：解码得到的编码标签与源 BOM 必须一起回写，否则 GBK 文件会被写成 UTF-8、BOM 丢失。

**录制器**

`Recorder` 是一个可选的文件录制器，每条经过的消息都会被包装为 `{ "dir": "in" | "out", "msg": {...} }` 再写入新行。写入失败只告警一次，因为反复刷屏会影响调试；同时它**不会静默丢弃消息**——用户启用录制就必须看到完整轨迹。

```mermaid
classDiagram
    class ServerOptions {
        +Option~PathBuf~ record_path
        +usize max_delta_batch_rows
        +max_delta_batch_rows() usize
    }

    class Recorder {
        -Option file
        -AtomicBool write_err_logged
        +open(path) (Self, Option~String~)
        +record(dir, value) void
    }

    class OutboundTx {
        -Sender Outbound tx
        -Arc~Shutdown~ shutdown
        -usize capacity
        -Arc~AtomicBool~ logged
        +new(capacity, shutdown) (Self, Receiver)
        +send(msg) bool
        +send_with_cancel(msg, cancel) bool
    }

    class Shutdown {
        -Sender~bool~ tx
        +subscribe() Receiver
        +fire() void
        +is_fired() bool
    }

    class Session {
        <<enumeration>>
    }

    class TextSessionData {
        +Vec sections
        +DiffSummary summary
        +LineTable left
        +LineTable right
        +DiffConfig config
        +string labels
        +u64 rev
        +SideEncoding encodings
        +tuple modified
        +Value open_fingerprint
        +bool single_side
    }

    class DirSessionData {
        +Option model
        +Option scan
        +Option roots
    }

    class DirMergeSessionData {
        +MergeRoots roots
        +MergeScanResult scan
    }

    Recorder --> ServerOptions : "消费 record_path"
    OutboundTx --> Shutdown : "订阅关闭信号"
    Session o-- TextSessionData : "持有 text 会话"
    Session o-- DirSessionData : "持有 dir 会话"
    Session o-- DirMergeSessionData : "持有 dir/merge 会话"
```

**图示来源**
- [engine/ai-engine/src/server.rs:23-200](file://engine/ai-engine/src/server.rs#L23-L200)
- [engine/ai-engine/src/outbound.rs:1-160](file://engine/ai-engine/src/outbound.rs#L1-L160)
- [engine/ai-engine/src/lib.rs:27-47](file://engine/ai-engine/src/lib.rs#L27-L47)

**请求与通知的并行出队**

`Outbound` 是一个简单的区分类型：既可以是响应，也可以是服务器通知。这样 handler 不必关心下游到底是 `mpsc::Receiver` 还是异步 writer，只需把结果投递进同一个通道。

**章节来源**
- [engine/ai-engine/src/server.rs:1-200](file://engine/ai-engine/src/server.rs#L1-L200)
- [engine/ai-engine/src/outbound.rs:1-160](file://engine/ai-engine/src/outbound.rs#L1-L160)

### handlers.rs：Handled 语义与延迟 pump

`handlers::dispatch` 不仅做命名空间跳转，还承担会话容器的构造与共享状态的注入：

- `sessions: Arc<Mutex<HashMap<String, Session>>>`
- `vfs: Arc<dyn ai_vfs::VfsProvider>`，默认 `RouteFs`
- `formats: Arc<Mutex<ai_core::FormatRegistry>>`
- `rules: Arc<Mutex<ai_core::RuleSet>>`
- `cancels: Arc<CancelRegistry>`
- `max_batch_rows` 控制 delta 批大小

处理器返回 `Handled`，有三种形态：

| 形态 | 含义 |
| --- | --- |
| `Value(v)` | 普通请求，只返回响应体 |
| `WithNotifications { response, notifications }` | 先应答，再依次推送通知 |
| `WithDeferredPump { handled, pump }` | 先入队 response 与首批通知，再由 server 调用 `pump.start()` 启动后台推送 |

`PumpStart` 被设计成**延迟启动**：只有在 `Handled` 全部入队后才会 `spawn pump::spawn(...)`，从而保证 `dir/open` 响应一定早于首批 delta，同时让 pump 成为唯一可能的后台输出源。

**章节来源**
- [engine/ai-engine/src/handlers.rs:1-140](file://engine/ai-engine/src/handlers.rs#L1-L140)

### 使用 jq 向引擎发送 NDJSON 请求

由于引擎以 NDJSON 形式工作，任何能按行输出 UTF-8 JSON 的终端工具都可以驱动它。下面的命令演示如何启动引擎并发送请求。示例中使用 `jq` 格式化输入、用 `--raw-output` 输出纯文本；`jq` 也可用于过滤响应。

| 场景 | 终端命令 |
| --- | --- |
| 发起 initialize 握手 | `echo '{"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"1.0"},"id":1}' \| ./ai-engine --stdio` |
| 打开目录对比会话 | `echo '{"jsonrpc":"2.0","method":"dir/open","params":{"left":{"path":"<左路径>"},"right":{"path":"<右路径>"},"criteria":{"contentCompare":"none"}},"id":2}' \| ./ai-engine --stdio` |
| 查看初始化响应 | `echo '{"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"1.0"},"id":1}' \| ./ai-engine --stdio \| jq '.result.protocolVersion'` |
| 取消正在执行的长任务 | `printf '{"jsonrpc":"2.0","method":"$/cancel","params":{"id":2}\n}' \| ./ai-engine --stdio` |
| 终止引擎 | `printf '{"jsonrpc":"2.0","method":"shutdown","id":99\n}' \| ./ai-engine --stdio` |
| 录制往返流量 | `printf '{"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"1.0"},"id":1\n}' \| ./ai-engine --stdio --record session.record.ndjson` |

几点实践提醒：

- 每条 NDJSON 消息必须以 `\n` 结尾。管道中多行一次性发送或逐行 `echo` 都行，只要最终形成正确换行。
- 没有 `id` 字段的消息被视为通知，引擎不会应答。
- `protocolVersion` 必须匹配当前 `PROTOCOL_VERSION`（“1.0”）；不匹配会收到 `INVALID_PARAMS` 及客户端/服务端版本对照。
- `./ai-engine` 不带 `--stdio` 时会打印帮助并成功退出，适合确认二进制可用。

**章节来源**
- [engine/ai-engine/src/main.rs:20-101](file://engine/ai-engine/src/main.rs#L20-L101)
- [engine/ai-engine/src/server.rs:234-320](file://engine/ai-engine/src/server.rs#L234-L320)

### 常见错误的返回形式

| 条件 | JSON-RPC 错误码 | 语义 | 典型消息 |
| --- | --- | --- | --- |
| JSON 行无法解析 | `PARSE_ERROR` | 连 `id` 都无法定位 | “JSON 解析失败: …” |
| 缺少 `method`/`id` 等必填成员 | `INVALID_REQUEST` | 信封结构非法 | “请求信封不合法: …” |
| `jsonrpc` 不等于 `"2.0"` | `INVALID_REQUEST` | 协议版本非法 | “jsonrpc 版本必须为 "2.0"，收到 …” |
| 方法名未在 `dispatch` 注册 | `METHOD_NOT_FOUND` | 扩展时发现拼写错误或旧方法已移除 | “未知方法: {name}” |
| `initialize` 缺少 params | `INVALID_PARAMS` | 握手请求不完整 | “initialize 缺少 params” |
| `initialize.params` 不是 `InitializeParams` | `INVALID_PARAMS` | 字段缺失或类型错误 | “initialize params 非法: …” |
| 客户端协议 major 不兼容 | `INVALID_PARAMS` | 破坏性升级时被拒绝 | “协议版本不兼容: client=… server=1.0” |
| 请求中存在超出 JS 安全范围的整数 | `INVALID_PARAMS` | 防止 JSON.parse 静默精度截断 | “整数超出 JS 安全范围（2^53-1）: {path}…” |
| 路径不存在或路径不合法 | `PATH_NOT_FOUND` | VFS 层找不到目标 | “路径不存在: {path}” |
| 目标路径已存在 | `SESSION_EXISTS` | 通常意味着需要关闭后重建会话 | “目标已存在: {path}” |
| 请求被取消 | `REQUEST_CANCELLED` | handler 主动提前返回 | “操作被取消” |
| handler 抛出 panic | `INTERNAL_ERROR` | panic 已被转换为错误，不会让进程崩溃 | “handler panic: {method}” |
| VFS IO 异常 | `INTERNAL_ERROR` | 底层磁盘/文件系统错误 | “IO 错误: …” |

对于**未注册方法**，建议客户端把 error.message 当作方法发现信号。对于**参数缺失**，JSON-RPC 并不强制列出具体缺失字段；引擎会选择相对明确的 `INVALID_PARAMS` 消息，客户端应据此提示用户补全必要项。

**章节来源**
- [engine/ai-engine/src/server.rs:234-320](file://engine/ai-engine/src/server.rs#L234-L320)
- [engine/ai-engine/src/handlers.rs:180-210](file://engine/ai-engine/src/handlers.rs#L180-L210)
- [engine/ai-engine/src/mapping.rs:1-40](file://engine/ai-engine/src/mapping.rs#L1-L40)

## 依赖关系分析

```mermaid
graph LR
    AiEngine["ai-engine"] --> Protocol["ai-protocol"]
    AiEngine --> Core["ai-core"]
    AiEngine --> Dir["ai-dir"]
    AiEngine --> Vfs["ai-vfs"]

    Protocol --> Core
    Vfs --> Dir
    Core --> Dir

    Dir["ai-dir"] --> DirImpl["scan / execute / merge3way / quick"]
    Core["ai-core"] --> CoreImpl["diff / hex / table / merge"]
    Vfs["ai-vfs"] --> VfsImpl["Local / Route / FTP"]
    Protocol["ai-protocol"] --> Types["types.rs 与 error 常量"]
```

**图示来源**
- [engine/ai-engine/Cargo.toml:18-28](file://engine/ai-engine/Cargo.toml#L18-L28)
- [engine/ai-engine/src/lib.rs:12-19](file://engine/ai-engine/src/lib.rs#L12-L19)

各 crate 的职责边界很明确：

- `ai-protocol` 不依赖任何业务 crate，只定义信封、常量、DTO 与错误码。它是协议演进的唯一稳定面。
- `ai-vfs` 抽象文件系统，提供 `RouteFs`，把无 scheme 路径落到 `LocalFs`，并对 ftp/ftps/sftp 门控。
- `ai-dir` 专注目录扫描、展开、过滤器、执行与三向合并；对外暴露 `DirModel`、`CancelFlag` 与 `MergeScanResult`。
- `ai-core` 集中 diff 算法、行表、合并模型与表格/HX/Picture 的结果模型。
- `ai-engine` 只做编排：协议 ↔ 领域类型、会话装配、取消表、出站队列与退出顺序。

`Cargo.toml` 中 engine 对 protocol/core/vfs/dir 都是 workspace 引用，没有引入平台相关 crate；`image` 仅在 dev-dependencies，说明图片路径在测试环境可用，生产二进制保持最小依赖。

**章节来源**
- [engine/ai-engine/Cargo.toml:1-29](file://engine/ai-engine/Cargo.toml#L1-L29)
- [engine/ai-engine/src/lib.rs:12-19](file://engine/ai-engine/src/lib.rs#L12-L19)

## 性能考量

以下是面向生产部署的性能约束与建议，均可在源码中找到依据。

1. **出站队列是有界的**  
   `OUTBOUND_CAPACITY = 128` 条。单条消息最大大小由 `max_delta_batch_rows` 决定，因此内存上界约等于两者的乘积。慢读者会导致生产者阻塞，但不会无限制增长 RSS。

2. **背压检查周期为 100ms**  
   `BACKPRESSURE_POLL` 让队列满载时在合理时间内感知取消或 `Shutdown.fire()`。首次出现背压只记录一次去重警告，避免日志风暴。

3. **请求串行输出，保证 golden 确定性**  
   这是回放测试的基础；代价是在长时间扫描期间无法并行推进下一个请求。可通过 `$ / cancel` 快速失败耗时操作，而不是开启更宽的并发度。

4. **后台 pump 是唯一异步输出源**  
   `dir/open` 应答后立即拉起 pump。它持有出站发送端克隆，若在 EOF 后仍不退出，会使 writer 永久等待。因此 `cancel_all_dir_sessions` 必须在退出前执行，并通过会话取消旗标与 `Shutdown` 双重机制保证退出。

5. **`/bin/stdout` 写回退超时**  
   `main` 中的 `shutdown_timeout(millis(300))` 解决“runtime 默认 drop 无限等待 blocking 线程池”导致的进程 hang。正常路径立即返回，卡住时进程也会退出。

6. **大内容按 windowing 消费**  
   `text/lines`、`text/sections`、`hex/bytes`、`table/sections` 均采用按页拉取；`picture/open` 在打开时按块数量上限截断。不要在单个请求中一次性拉取整份大数据。

7. **编码敏感文件必须按 `SideEncoding` 回写**  
   保留 `label` 与 `bom`，避免 GBK 等文件被静默改码。这是 `TextSessionData.encodings` 设计的直接原因。

**章节来源**
- [engine/ai-engine/src/outbound.rs:1-160](file://engine/ai-engine/src/outbound.rs#L1-L160)
- [engine/ai-engine/src/server.rs:234-460](file://engine/ai-engine/src/server.rs#L234-L460)
- [engine/ai-engine/src/lib.rs:1-26](file://engine/ai-engine/src/lib.rs#L1-L26)
- [engine/ai-engine/src/main.rs:60-90](file://engine/ai-engine/src/main.rs#L60-L90)

## 故障排查指南

### 症状：发送请求后永远没有响应

排查顺序如下：

1. **确认 stdout 是否可读**  
   如果 stdout 被重定向到不消费的位置，`writer_task` 的 `write_all` 会一直等待，进而阻塞整个串行链。观察管道另一端是否在消费 NDJSON。

2. **检查是否进入了背压**  
   日志中出现“出站背压：队列已满”后，生产者会阻塞直到读者消费。这不是丢消息，只是限速。

3. **检查是否在 $ / cancel 之后**  
   如果之前已经发送过针对该 `id` 的取消通知，该请求的 `CancelFlag` 会被置位，handler 可能在下一个 await 点提前返回“操作被取消”。

4. **确认没有 panic 被吞掉**  
   如果日志出现“handler panic，已转为 InternalError”，对应请求应仍有 `-32603` 响应；若无响应，多半是 panic 发生在 panic 捕获之外的 `tokio::spawn` 边缘。

5. **核对 `jsonrpc` 字段**  
   不是 `"2.0"` 会得到 `INVALID_REQUEST`，不会走分发器。

### 症状：initialize 立刻失败

- 错误码 `INVALID_PARAMS`，message 中包含客户端与服务端版本号。  
- 检查 `protocolVersion` 是否与当前 `PROTOCOL_VERSION` 一致；若客户端更老，优先升级客户端而不是修改引擎版本常量。

### 症状：路径相关请求报 `PATH_NOT_FOUND`

- 确认 `left.path` 与 `right.path` 在引擎进程的可见文件系统内。  
- 注意 `VfsPath` 不是裸字符串：`not-a-file`、`not-a-directory`、`invalid-path` 会被归入同一错误族。  
- 若是合并或保存类目标，重复路径可能变成 `SESSION_EXISTS`，需要改用新的 sessionId 或先 `session/close`。

### 症状：进程在 EOF 后仍然存活

正常情况下，引擎应在写出所有响应后退出。若仍然卡住，大概率是：

- pump 没有感知取消；检查会话 `DirModel.cancel()` 是否被执行。
- `Shutdown.fire()` 是否触发；若触发则说明之前的出站通道曾处于长期阻塞。
- 检查 `--record` 的目标路径是否可读——录制写入失败只会警告，但不会阻止引擎正常退出。

### 症状：TS 或前端类型与引擎不一致

`ai-protocol` 通过 ts-rs 把协议 DTO 导出到 `ui/src/protocol/generated/`。新增字段必须只增不改；若类型不匹配，重新运行协议类型生成测试即可。

**章节来源**
- [engine/ai-engine/src/outbound.rs:1-160](file://engine/ai-engine/src/outbound.rs#L1-L160)
- [engine/ai-engine/src/server.rs:234-460](file://engine/ai-engine/src/server.rs#L234-L460)
- [engine/ai-engine/src/mapping.rs:1-40](file://engine/ai-engine/src/mapping.rs#L1-L40)

## 结论

`ai-engine` 的协议服务器用尽可能清晰的边界实现了稳健的 headless 网关：

- **传输层**以 NDJSON 行为单位，严格区分请求与通知，用 `RequestId::Null(None)` 安全处理无法确定 id 的场景。
- **会话生命周期**由 `initialize` 的 major 版本检查、`session/close` 的资源释放与 `shutdown` 的有序收尾共同保障。
- **分发层**通过 `handlers::dispatch` 把所有 `dir/text/table/hex/picture/formats/rules/report/session` 方法统一接入，未注册方法返回明确的 `METHOD_NOT_FOUND`。
- **可取消能力**由 `CANCELLABLE_METHODS` 精确声明，配合 `$ / cancel` 的请求级与会话级两级注册表，避免过度承诺。
- **参数映射**集中在 `mapping.rs`，协议类型与业务类型之间只做双向转换，不越界耦合。
- **执行模型**是严格的请求串行化，仅在 await 点开放取消，并通过有界出站队列、backpressure 轮询与进程级 shutdown 信号保证慢读者与异常路径都能退出。

对于使用者而言，最重要的三条实践是：**始终通过 `initialize` 建立能力契约、用 `$ / cancel` 及时中断长任务、通过 `session/close` 释放引擎侧模型**；对引擎开发者而言，最重要的约束则是**不改变已注册的协议形状，新方法必须补齐 `dispatch` 接线、可选地接入取消白名单，并在 `mapping.rs` 中提供必要的 DTO 转换**。

[无额外来源]