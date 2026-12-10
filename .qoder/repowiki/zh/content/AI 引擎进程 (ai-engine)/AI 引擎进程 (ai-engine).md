# AI 引擎进程 (ai-engine)

<cite>
**本文档引用的文件**
- [main.rs](file://engine/ai-engine/src/main.rs)
- [lib.rs](file://engine/ai-engine/src/lib.rs)
- [server.rs](file://engine/ai-engine/src/server.rs)
- [handlers.rs](file://engine/ai-engine/src/handlers.rs)
- [mapping.rs](file://engine/ai-engine/src/mapping.rs)
- [pump.rs](file://engine/ai-engine/src/pump.rs)
- [outbound.rs](file://engine/ai-engine/src/outbound.rs)
- [batch.rs](file://engine/ai-engine/src/batch.rs)
- [log.rs](file://engine/ai-engine/src/log.rs)
- [Cargo.toml](file://engine/ai-engine/Cargo.toml)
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
9. [结语](#结语)
10. [附录：与外部模块调用关系](#附录：与外部模块调用关系)

## 简介

`ai-engine` 是 ai-compare 的无头引擎进程。它以 `--stdio` 形态暴露 JSON-RPC 2.0 服务，stdin/stdout 传输 NDJSON 帧，日志走 stderr；CLI 直接以库方式链接同一二进制时不经过进程边界，而 GUI sidecar 和协议级 golden / 录制回放测试则通过子进程 + stdin/stdout 与引擎交互。

其设计要点包括：

- 启动参数 `--stdio`、`--record <file>`、`--log-level <level>`、`--help`、`--version` 在进程入口处解析。
- 请求串行执行，保证 golden 与回放输出的确定性；通知先于后续请求入队。
- 支持 `$\slash$/cancel` 的请求级与会话级取消，并维护可取消方法白名单。
- dir/open 的 P2 后台 scan 由常驻 pump 任务批量推送 delta，受 `max_delta_batch_rows` 控制。
- 出站队列使用有界 `OutboundTx`，满队列等待而非无限缓存，配合关闭信号防止慢读者让进程永久挂死。

该文档面向希望理解 engine 启动流程、NDJSON 读写循环、方法调度、会话模型、取消机制以及批量与背压行为的读者，同时说明 `ai-protocol`、`ai-core`、`ai-vfs`、`ai-dir` 四类外部依赖的分工。

## 项目结构

engine 模块位于 `engine/ai-engine/src`，以单 crate 形式提供库目标 `ai_engine` 和二进制目标 `ai-engine`。

| 文件 | 职责 |
|---|---|
| [main.rs](file://engine/ai-engine/src/main.rs) | CLI 选项解析、tokio 多线程运行时创建、`ServerOptions` 传递、异常退出码处理。 |
| [lib.rs](file://engine/ai-engine/src/lib.rs) | 公开 `batch`、`handlers`、`log`、`mapping`、`outbound`、`pump`、`server` 等模块，并导出 `ServerOptions`。 |
| [server.rs](file://engine/ai-engine/src/server.rs) | `run_stdio` 主循环、NDJSON 解析、JSON-RPC 信封校验、$\slash$/cancel 受理、串行链、录音、进程关闭。 |
| [handlers.rs](file://engine/ai-engine/src/handlers.rs) | `dispatch` 分发与各方法实现、`HandlerCtx`、`Handled`、`PumpStart`、会话数据结构。 |
| [mapping.rs](file://engine/ai-engine/src/mapping.rs) | VFS/扫描错误到 RPC 错误对象映射，core DTO 与协议类型之间的双向转换。 |
| [pump.rs](file://engine/ai-engine/src/pump.rs) | dir/delta 常驻推送任务、轮询周期、进度事件、`dir/cancelled` 与 backpressure 退出。 |
| [outbound.rs](file://engine/ai-engine/src/outbound.rs) | 有界出站队列、`Shutdown` 广播、`send`、`send_with_cancel` 及单元测试。 |
| [batch.rs](file://engine/ai-engine/src/batch.rs) | `Batch`、`batch_rows`、`make_delta`、`make_delta_with_progress`、扫描错误序列化。 |
| [log.rs](file://engine/ai-engine/src/log.rs) | stderr 结构化日志、`AI_ENGINE_LOG` 级别过滤、测试辅助 `enabled`。 |

```mermaid
graph TB
    Main["main.rs<br/>CLI 解析与时序起点"] --> Lib["lib.rs<br/>ServerOptions 与模块出口"]
    Lib --> Server["server.rs<br/>run_stdio 主循环"]
    Server --> Handlers["handlers.rs<br/>dispatch 与方法实现"]
    Handlers --> Mapping["mapping.rs<br/>DTO 与错误映射"]
    Handlers --> Pump["pump.rs<br/>目录后台推送"]
    Server --> Outbound["outbound.rs<br/>有界出站通道"]
    Server --> Log["log.rs<br/>stderr 日志"]
    Lib --> Batch["batch.rs<br/>批次切分"]
    Pump --> Batch
    Handlers --> Batch
```

**图表来源**
- [main.rs:1-101](file://engine/ai-engine/src/main.rs#L1-L101)
- [lib.rs:1-47](file://engine/ai-engine/src/lib.rs#L1-L47)
- [server.rs:200-470](file://engine/ai-engine/src/server.rs#L200-L470)
- [handlers.rs:1-100](file://engine/ai-engine/src/handlers.rs#L1-L100)
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)
- [outbound.rs:1-200](file://engine/ai-engine/src/outbound.rs#L1-L200)
- [batch.rs:1-150](file://engine/ai-engine/src/batch.rs#L1-L150)
- [log.rs:1-66](file://engine/ai-engine/src/log.rs#L1-L66)

**本节来源**
- [main.rs:1-101](file://engine/ai-engine/src/main.rs#L1-L101)
- [lib.rs:1-47](file://engine/ai-engine/src/lib.rs#L1-L47)
- [Cargo.toml:1-29](file://engine/ai-engine/Cargo.toml#L1-L29)

## 核心组件

### 启动选项与 tokio 运行时初始化

`main` 函数是进程的单一入口。它调用 `parse_args()` 获取 `ServerOptions`：

| 选项 | 行为 | 无效值处理 |
|---|---|---|
| `--stdio` | 声明引擎以 stdio 模式运行；当前实现中不改变数据结构，仅作为明确意图标记。 | 正常解析通过。 |
| `--record <file>` | 把双向 NDJSON 写入 `{"dir": "in"|"out","msg": {...}}` 格式。 | 缺少路径时输出错误并返回退出码 `2`。 |
| `--log-level <level>` | 设置环境变量 `AI_ENGINE_LOG`。 | 非 `error|warn|info|debug|off` 时返回退出码 `2`。 |
| `--help` | 打印帮助后返回成功。 | — |
| `--version` | 打印 `CARGO_PKG_VERSION` 后返回成功。 | — |
| 未知参数 | 打印用法后返回退出码 `2`。 | — |

随后 `run(opts)` 使用 `tokio::runtime::Builder::new_multi_thread().enable_all()` 构建运行时。若构建失败或 `server::run_stdio` 返回错误，则通过 stderr 写入错误信息并以退出码 `1` 结束。

运行时关闭前设置了 `shutdown_timeout(300ms)`。这一超时用于规避一种边缘场景：当 Tokio 的 `Stdout` 写操作仍在阻塞，且进程已没有消费者时，默认 drop 会一直等待 blocking 池；给定时器可避免「逻辑已退出、进程却 hang」的情况。

**本节来源**
- [main.rs:1-101](file://engine/ai-engine/src/main.rs#L1-L101)

### 服务端选项 `ServerOptions`

`ServerOptions` 是 engine 对外公开的进程级配置：

| 字段 / 方法 | 类型 | 语义 |
|---|---|---|
| `record_path` | `Option<PathBuf>` | 指向 `--record` 指定的 NDJSON 录制目标。 |
| `max_delta_batch_rows` | `usize` | dir/delta 单批最大行数。为 `0` 时回退到 `batch::DEFAULT_MAX_BATCH_ROWS`。 |
| `max_delta_batch_rows()` | `fn(&self) -> usize` | 计算实际生效的单批上限。 |

`HandlerCtx` 从 `opts.max_delta_batch_rows()` 取得 `max_batch_rows`，再由 handler、pump 与 batch 消费。`initialize` 能力上报也携带 `max_delta_batch_rows`，因此客户端可以依据服务器默认值决定自己的分页策略。

**本节来源**
- [lib.rs:29-47](file://engine/ai-engine/src/lib.rs#L29-L47)
- [handlers.rs:55-84](file://engine/ai-engine/src/handlers.rs#L55-L84)
- [handlers.rs:201-260](file://engine/ai-engine/src/handlers.rs#L201-L260)

### NDJSON 帧读写与 JSON-RPC 路由

`server::run_stdio` 是整个引擎的主循环。它依次完成以下工作：

1. 根据 `ServerOptions` 构造 `CancelRegistry` 与 `HandlerCtx`。
2. 打开录制器（失败只告警，不停止服务端）。
3. 创建有界出站队列 `OutboundTx`，并启动独立的 `writer_task` 负责写入 stdout 与录制。
4. 用 `BufReader::lines()` 逐行读取 stdin。
5. 对每一行 trim、跳过空行、解析 JSON。
6. 对整数安全范围做前检查，超范围直接以 `InvalidParams` 拒绝。
7. 含 `id` 的请求进入请求分支；不含 `id` 的通知进入通知分支。
8. 请求按到达顺序通过 `chain_prev` 串行执行。
9. `$\slash$/shutdown` 在串行链尾部应答并跳出读循环。
10. EOF 或异常退出时取消所有目录会话、必要时 fire 关闭信号并优雅回收 writer 任务。

#### 请求路由

请求信封中的 `method` 会进入 `handlers::dispatch`，再由 dispatch 表派发到具体实现。目前涵盖的方法命名空间包括：

| 方法 | 命名空间 | 典型用途 |
|---|---|---|
| `initialize` | 会话协商 | 版本、能力、许可证、可取消方法列表。 |
| `dir/open` | 目录比较 | 同步扫描或 P2 模型，注册会话。 |
| `dir/expand` | 目录比较 | 按需展开目录节点。 |
| `dir/filter` | 目录比较 | 重扫与更新 delta。 |
| `dir/align` | 目录比较 | 手动对齐结果提交。 |
| `dir/operate` | 目录比较 | 元数据操作。 |
| `dir/compareContent` | 目录比较 | 手动内容比较入口。 |
| `text/open` | 文本比较 | 建立两侧文本会话。 |
| `text/sections` | 文本比较 | 按段取 diff 结果。 |
| `text/lines` | 文本比较 | 按行分页。 |
| `text/inlineDiff` | 文本比较 | 行内差异懒计算。 |
| `text/edit` | 文本编辑 | 增量编辑并提交有效性变更。 |
| `text/save` | 文本保存 | 落盘或另存，含自动备份。 |
| `text/merge3/*` | 三向合并 | open、sections、decide、output、save。 |
| `table/open|sections` | 表格比较 | 解析后分页 diff。 |
| `hex/open|bytes` | 十六进制比较 | 驻内存字节流分页。 |
| `text/patch/apply` | 补丁 | 应用补丁并产出结果。 |
| `dir/execute` | 目录执行 | 基于 dir model 的文件操作执行。 |
| `dir/mergeScan|mergePlan|mergeExecute` | 目录三向合并 | 扫描、计划、执行。 |
| `formats/list|save|load` | 格式管理 | 文件格式注册表。 |
| `rules/get|set` | 规则 | 全局/类别/会话规则。 |
| `report/generate` | 报告 | 生成汇总报告。 |
| `picture/open` | 图片比较 | 大图片差异会话。 |
| `session/close` | 会话生命周期 | 关闭指定会话。 |

如果方法不在表中，dispatch 返回 `METHOD_NOT_FOUND`。此外，测试构建中包含一个 `test/panic` 方法，用于验证 panic 隔离不会导致请求永不应答。

**本节来源**
- [server.rs:230-470](file://engine/ai-engine/src/server.rs#L230-L470)
- [handlers.rs:116-200](file://engine/ai-engine/src/handlers.rs#L116-L200)

### 串行请求链

串行链的核心是 `chain_prev` 与前序任务的 JoinHandle。每次请求到来时：

1. 取出上一个任务句柄。
2. 新建任务，await 上一个任务。
3. 无论前序是否 panic，都继续执行当前任务。
4. 将新任务赋值给 `chain_prev`。

这使得响应和通知严格按请求到达顺序入队，也是 golden 快照与消息录制回放具备确定性的前提。

注意两点边界行为：

- 前序 panic 会通过 `let _ = p.await` 被忽略，当前请求仍可正常派发。
- 若最后一个请求本身产生 panic，`process_request` 会把 JoinError 转换为 `-32603 InternalError`，而不是留下未完成的请求。

**本节来源**
- [server.rs:290-370](file://engine/ai-engine/src/server.rs#L290-L370)
- [server.rs:480-600](file://engine/ai-engine/src/server.rs#L480-L600)

### $\slash$/cancel 即时受理路径与 CANCELLABLE_METHODS 白名单

通知分支会在收到 `$/cancel` 后立即调用 `CancelRegistry`，而不进入串行请求链。这样可以做到“尽快停止正在运行的 I/O 或扫描”。

当前接收的新载荷允许 `id` 与 `sessionId` 同时出现：

| 载荷特征 | 效果 |
|---|---|
| 包含 `id` | 调用 `cancels.cancel_request(cancel_key)`。 |
| 包含非空 `sessionId` | 调用 `cancels.cancel_session(sid)`。 |
| 既无 `id` 也无有效 `sessionId` | 记录警告并忽略。 |
| 参数无法反序列化为 `CancelParams` | 记录警告并忽略。 |

`$\\slash$/cancel` 只针对白名单方法生效，而不是让引擎对所有接口无条件接受取消。`initialize` 通过 `cancel_methods` 返回 `CANCELLABLE_METHODS`，客户端据此知道自己可以向哪些方法发送取消。

此外，会话级取消还会通过 `bind_session_flag` 把请求级的取消旗标绑定到 `sessionId`，从而使 `$\slash$/cancel {sessionId}` 在 dir/open 应答后仍能停掉后台扫描。

**本节来源**
- [server.rs:370-440](file://engine/ai-engine/src/server.rs#L370-L440)
- [handlers.rs:201-260](file://engine/ai-engine/src/handlers.rs#L201-L260)

### 会话数据结构与 HandlerCtx

`server.rs` 定义多种会话模型，并通过 `SessionMapInner` 由 `Arc<Mutex<HashMap<String, Session>>>` 共享：

| 会话 | 关键状态 |
|---|---|
| `DirSessionData` | 可选的 `DirModel`、旧扫描结果、两侧根路径。 |
| `TextSessionData` | 骨架 sections、summary、左侧右侧行表、`DiffConfig`、标签、`rev`、编码、BOM、未保存标记、打开指纹、单侧编辑标志。 |
| `MergeSessionData` | 三方行表、不可变模型、决策表、`rev`。 |
| `TableSessionData` | 两侧 `TableData`、diff 模型、选项与标签。 |
| `HexSessionData` | 字节流、diff 模型、每字节状态、选项与标签。 |
| `PictureSessionData` | 全内存差异结果、选项与标签。 |
| `DirMergeSessionData` | 根、扫描 arena、三向合并结果。 |

`SideEncoding` 保存解码时的字符集标签与原 BOM，供 `text/save` 与 merge3 output/save 写回，避免 GBK 文件被静默写成 UTF-8 或丢失 BOM。

`HandlerCtx` 持有：

- 共享会话表。
- 路由型 VFS provider，`RouteFs` 默认本地文件系统，zip 透明可用，ftp/ftps/sftp 不支持。
- `max_batch_rows`。
- 进程内 `FormatRegistry` 与 `RuleSet`，二者都加 `Mutex` 保护。
- 共享 `CancelRegistry`。

**本节来源**
- [server.rs:25-180](file://engine/ai-engine/src/server.rs#L25-L180)
- [handlers.rs:35-84](file://engine/ai-engine/src/handlers.rs#L35-L84)

## 架构总览

下图展示一次标准 `dir/open → text/open → dir/delta 批量推送 → $\slash$/cancel → 进程关闭` 的整体流程。

```mermaid
sequenceDiagram
    participant Client as "客户端"
    participant Stdin as "stdin NDJSON 读循环"
    participant Server as "server::run_stdio"
    participant Dispatch as "handlers::dispatch"
    participant Model as "ai_dir::DirModel"
    participant Pump as "pump.rs"
    participant Queue as "outbound::OutboundTx"
    participant Writer as "writer_task"
    
    Client->>Stdin: "dir/open"
    Stdin->>Server: "解析 JSON-RPC 请求"
    Server->>Dispatch: "派发到 dir_open_model"
    Dispatch->>Model: "open 并建立会话"
    Model-->>Dispatch: "首次 upsert/stats/progress"
    Dispatch-->>Server: "Handled::WithDeferredPump"
    Server->>Queue: "response 首批 delta 入队"
    Queue->>Writer: "写入 stdout"
    Server->>Pump: "start 后台推送"
    Pump->>Model: "take_delta()"
    Pump->>Queue: "dir/delta 批量推送"
    Queue->>Writer: "写入 stdout"
    Client->>Stdin: "$\slash$/cancel {sessionId}"
    Stdin->>Server: "通知分支立即受理"
    Server->>Model: "会话级取消"
    Pump->>Pump: "检测到取消并退出"
    Client->>Stdin: "$\slash$/shutdown"
    Stdin->>Server: "终止 read loop"
    Server->>Pump: "cancel_all_dir_sessions"
```

**图表来源**
- [server.rs:230-470](file://engine/ai-engine/src/server.rs#L230-L470)
- [handlers.rs:350-520](file://engine/ai-engine/src/handlers.rs#L350-L520)
- [pump.rs:30-115](file://engine/ai-engine/src/pump.rs#L30-L115)
- [outbound.rs:80-160](file://engine/ai-engine/src/outbound.rs#L80-L160)

## 详细组件分析

### server::run_stdio 的 NDJSON 帧读写循环

`run_stdio` 的处理流如下：

```mermaid
flowchart TD
    Start(["运行 run_stdio"]) --> Init["创建 CancelRegistry、HandlerCtx、Recorder、OutboundTx"]
    Init --> ReadLine["逐行读取 stdin"]
    ReadLine --> IsEmpty{"空行?"}
    IsEmpty -->|"是"| ReadLine
    IsEmpty -->|"否"| Parse["serde_json 解析整行"]
    Parse --> ParseOk{"解析成功?"}
    ParseOk -->|"否"| ParseErr["记录 WARN 并以 id=null 返回 PARSE_ERROR"]
    ParseOk -->|"是"| CheckInt["检测 JS 不安全整数"]
    CheckInt --> IntUnsafe{"超出安全范围?"}
    IntUnsafe -->|"是"| IntErr["INVALID_PARAMS 并继续读"]
    IntUnsafe -->|"否"| HasId{"包含 id?"}
    HasId -->|"否"| Notif["解析为 RpcNotification"]
    Notif --> IsCancel{"方法等于 \\$/cancel ?"}
    IsCancel -->|"是"| Cancel["cancel_request / cancel_session"]
    IsCancel -->|"否"| Ignore["DEBUG 忽略其他通知"]
    HasId -->|"是"| Request["解析为 RpcRequest"]
    Request --> Jsonrpc["校验 jsonrpc == \"2.0\""]
    Jsonrpc --> VersionOK{"正确?"}
    VersionOK -->|"否"| VersionErr["INVALID_REQUEST"]
    VersionOK -->|"是"| ShutdownCheck{"method == shutdown ?"}
    ShutdownCheck -->|"是"| ShutdownResp["串行链路尾部 success(null) 并退出读循环"]
    ShutdownCheck -->|"否"| Chain["await chain_prev 后 spawn process_request"]
    Chain --> ReadLine
```

**图表来源**
- [server.rs:230-470](file://engine/ai-engine/src/server.rs#L230-L470)

几个重要细节：

- 解析失败时使用 `RequestId::Null(None)`，不再固定回 `id=0`，避免与真实 `id=0` 客户端撞号。
- JSON-RPC `jsonrpc` 不是 `"2.0"` 时返回 `INVALID_REQUEST`。
- `shutdown` 必须先 await 前序任务，再写入 success 并 `break` 读循环。
- 退出前调用 `cancel_all_dir_sessions`，确保 pump 持有的出站克隆能感知关闭。

#### 进程退出前的收尾逻辑

当 read loop 因 EOF 或其他原因结束时，代码会等待最后一条请求，最多 2 秒。若发现出站因背压而卡住，就 fire 进程级 `Shutdown`，解除 `send` 的 `mpsc::reserve` 等待。之后：

- 全部会话关闭，pump 在下次轮询或 `BACKPRESSURE_POLL` 内退出。
- 释放 `OutboundTx` 所有权，使 writer 的 `rx.recv()` 最终返回 None。
- 等待 writer 任务最多 5 秒，作为泵永久卡死的兜底。

**本节来源**
- [server.rs:420-470](file://engine/ai-engine/src/server.rs#L420-L470)
- [server.rs:450-470](file://engine/ai-engine/src/server.rs#L450-L470)

### handlers::dispatch 与各 method 命名空间的接线关系

`dispatch` 是一个纯粹的 match 表：字符串键到异步方法或同步闭包的映射。它把 `params` 原样下传，具体方法再将其 `serde_json::Value` 反序列化为协议类型。这种设计的优点是新增方法只需改动一处，缺点是方法签名分散在各 handler 中，需要对照 `ai_protocol::method::*` 常量保持一致性。

各 handler 普遍遵循同一返回值模式：

| 返回项 | 含义 |
|---|---|
| `Handled::Value(v)` | 直接以 `success(id, v)` 应答。 |
| `Handled::WithNotifications { response, notifications }` | 先发 response，再按顺序发送通知。 |
| `Handled::WithDeferredPump { handled, pump }` | 先入队 response 与首批通知，然后由 server 调用 `PumpStart::start()`。 |

```mermaid
flowchart TD
    Dispatch["handlers::dispatch(method, params, ctx)"] --> Method{"匹配 method"}
    Method -->|initialize| Initialize["initialize(params)"]
    Method -->|dir/open| DirOpen["dir_open(params, ctx)"]
    Method -->|text/open| TextOpen["text_open(params, ctx)"]
    Method -->|dir/execute| DirExec["dir_execute(params, ctx, cancel)"]
    Method -->|REPORT_GENERATE| Report["report_generate(params, ctx)"]
    Method -->|other| NotFound["METHOD_NOT_FOUND"]
    Initialize --> Handled["Handled 值或通知序列"]
    DirOpen --> Handled
    TextOpen --> Handled
    DirExec --> Handled
    Report --> Handled
    NotFound --> Error["RpcErrorObject"]
```

**图表来源**
- [handlers.rs:116-200](file://engine/ai-engine/src/handlers.rs#L116-L200)

**本节来源**
- [handlers.rs:116-200](file://engine/ai-engine/src/handlers.rs#L116-L200)

### 参数映射与 mapping.rs

`mapping.rs` 承担引擎内部类型与协议 DTO 之间的边界适配，主要功能包括：

- VFS 错误到 RPC 错误对象映射，覆盖 `NotFound`、`NotADirectory`、`NotAFile`、`InvalidPath`、`InvalidEncoding`、`Encoding`、`Cancelled`、`Unsupported`、`Io`、`AlreadyExists` 等情形。
- 目录扫描错误映射，区分根不存在、取消、VFS、内容比较失败。
- `Section`、`LineRange`、`InlineSpanDto`、`InlineLineDiffDto`、`DiffSummary` 等 core 结构到协议 DTO 的一一转换。
- `side_from_dto` 与 `side_to_dto` 的双向 Side 转换。
- `text_options_from_dto` 把协议中的对齐算法、空白模式、大小写、EOL 风格转为 `ai_core::TextDiffOptions`。
- `importance_from_dto`、`manual_from_dto`、`rules_spec_to_core` 等将前端选项收敛为 core 配置。
- 扫描错误列表转为 `DirScanIssue`。

该模块的职责是“翻译”而不是业务逻辑，因此 handler 层仍持有实际比较规则和会话状态，但错误和 DTO 必须经过它。

**本节来源**
- [mapping.rs:1-150](file://engine/ai-engine/src/mapping.rs#L1-L150)

### 目录会话建立：同步路径与 P2 模型路径

`dir/open` 首先检查 `sessionId` 是否为空，再查询会话表。若已存在则返回 `SESSION_EXISTS`，不再静默替换会话。

当参数不包含任何 P2 能力时，走同步路径 `dir_open_sync`：

1. 调用 `ai_dir::scan`。
2. 从 arena 取出行集合。
3. 可选择 `annotate_file_kinds` 添加格式注解。
4. 按 `max_batch_rows` 拆分批次。
5. 写入会话，保留 `scan` 与 `roots`。
6. 返回 `Handled::WithNotifications { response, deltas }`。

当包含 lazy_scan、flat、name_filter、other_filter、display_filter、manual_align 任一特性时，走 P2 模型路径 `dir_open_model`：

1. 计算 `target_depth` 与 `visible_depth`。
2. 通过 `ai_dir::DirModel::open` 建立模型。
3. `model.start_background()` 启动后台推进。
4. 可选地对首批 upsert 做 `format_aware` 注解。
5. 写入会话，保留 `model` 与 `roots`。
6. 调用 `cancels.bind_session_flag(session_id, cancel.0)`，把请求级取消提升为会话级取消。
7. 返回 `Handled::WithDeferredPump`，把泵启动推迟到 response 与首批通知确认入队后。

```mermaid
flowchart TD
    Open["dir/open"] --> Empty{"sessionId 为空?"}
    Empty -->|"是"| BadParam["INVALID_PARAMS"]
    Empty -->|"否"| Exists{"会话已存在?"}
    Exists -->|"是"| SessionExists["SESSION_EXISTS"]
    Exists -->|"否"| UsesModel{"任一 P2 能力?"}
    UsesModel -->|"否"| Sync["ai_dir::scan 同步扫描"]
    UsesModel -->|"是"| Model["DirModel::open 并 start_background"]
    Sync --> Batches["batch::batch_rows"]
    Model --> FirstBatch["首批 upstats/progress/removals"]
    Batches --> WithNotifs["WithNotifications"]
    FirstBatch --> WithPump["WithDeferredPump"]
    WithNotifs --> Done(["出站 response + deltas"])
    WithPump --> Done
```

**图表来源**
- [handlers.rs:270-520](file://engine/ai-engine/src/handlers.rs#L270-L520)
- [server.rs:200-260](file://engine/ai-engine/src/server.rs#L200-L260)

**本节来源**
- [handlers.rs:260-520](file://engine/ai-engine/src/handlers.rs#L260-L520)

### 串行请求链与 P2 后台 pump 机制

`pump::spawn` 创建一个常驻 tokio 任务，传入 `session_id`、`DirModel` 引用、出站通道和 `max_batch_rows`。

它的控制循环如下：

1. 若会话取消旗标已置位，先排空积压 delta，再发送 `ProgressPhase::Cancelled` 通知并退出。
2. 以 `POLL_INTERVAL`（150ms）轮询 `model.notified()`。
3. 调用 `drain` 取尽当前增量。
4. 若模型阶段发生变化，推送 `dir/progress`。
5. 若 `Cancelled` 阶段，直接退出。

`drain` 不断调用 `model.take_delta()`，直到返回 `None`。每个 delta 的 `upserts` 通过 `batch::batch_rows(max_batch_rows)` 分割成多个 `Batch`。首个批次会携带初始移除集与首次 `scan_errors`，后续批次不重复携带移除集。每条 delta 通知都通过 `send_with_cancel(Some(cancel))` 发送，从而让慢读者也能在 100ms 内退出发送等待。

```mermaid
flowchart TD
    Spawn(["pump::spawn"]) --> Loop["循环体"]
    Loop --> CheckCancel{"cancel 旗标?"}
    CheckCancel -->|"是"| DrainAll["drain 剩余增量"]
    DrainAll --> SendCancelled["发送 dir/progress Cancelled"]
    SendCancelled --> Exit(["pump 退出"])
    CheckCancel -->|"否"| Poll["轮询 notified() 或 150ms 超时"]
    Poll --> DrainDelta["取尽 take_delta()"]
    DrainDelta --> Split["batch_rows(upserts, max_delta_batch_rows)"]
    Split --> SendDeltas["send_with_cancel(dir/delta)"]
    SendDeltas --> PhaseChange{"phase != last_phase?"}
    PhaseChange -->|"是"| SendProgress["dir/progress(phase)"]
    PhaseChange -->|"否"| Loop
    SendProgress --> CancelledPhase{"phase == Cancelled?"}
    CancelledPhase -->|"是"| Exit
    CancelledPhase -->|"否"| Loop
```

**图表来源**
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)

**本节来源**
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)

### outbound::push 与 dir/delta/progress 推送语义

`outbound.rs` 定义了引擎的唯一出站扇出点。

| 概念 | 说明 |
|---|---|
| `OUTBOUND_CAPACITY` | 出站消息容量，当前值为 `128`。 |
| `BACKPRESSURE_POLL` | 满载时的取消检查周期，当前值为 `100ms`。 |
| `Shutdown` | 进程级 `watch` 广播，初始为 false。 |
| `OutboundTx` | 可 clone 的发送端，共享队列、关闭信号与一次性日志去重位。 |
| `send(msg)` | 带取消与关闭检查的通用发送。 |
| `send_with_cancel(msg, cancel)` | 专为 pump 等会话级可取消生产者提供。 |

`send_with_cancel` 的关键保障是：

- 先检查 `is_fired()`，避免已进入关闭通道的多余等待。
- `tx.reserve()` 在队列为满时真正阻塞。
- select 同时监听 `shutdown.changed()`、取消旗标变化、`BACKPRESSURE_POLL` 计时器。
- 占用 permit 后才写入，因此 reserve 是 cancellation-safe 的，取消不会造成乱序或丢消息。
- 队列已满的第一条发送会记录一次背压警告，防止刷屏。

响应、通知与 delta 共用同一个 FIFO。`process_request` 明确保证 response 先于其 own notifications 入队；`WithDeferredPump` 保证首批通知先于 pump 开始推送；pump 自身则在 `send_with_cancel` 中遇到取消或关闭时提前放弃消息，从而让 EOF 与 session/close 不会造成进程永久挂死。

**本节来源**
- [outbound.rs:1-200](file://engine/ai-engine/src/outbound.rs#L1-L200)
- [server.rs:480-600](file://engine/ai-engine/src/server.rs#L480-L600)

### batch.rs 批量处理

`batch.rs` 是 P0/P2 共同的分层基础：

| 名称 | 作用 |
|---|---|
| `DEFAULT_MAX_BATCH_ROWS` | 默认单批行数，当前为 `512`。 |
| `Batch` | 批次编号、`has_more` 标志、该行片。 |
| `batch_rows(rows, max)` | 空集返回单个空批次；`max==0` 视为不分批；否则按 `min(start+max, total)` 切分。 |
| `make_delta(session_id, rev, batch, stats)` | 不带 progress 的简单 delta。 |
| `make_delta_with_progress(...)` | 附带 `removals` 与 `ScanProgress` 的完整 delta。 |
| `scan_issues(errors)` | 内部 `(path, message)` 转协议 `DirScanIssue`。 |

协议语义由 `batch.hasMore` 表达：客户端只要 `hasMore` 为 true，就知道该会话还有后续 delta。

```mermaid
flowchart TD
    Rows["rows: Vec<DirRow>"] --> Empty{"len == 0 ?"}
    Empty -->|"是"| OneEmpty["[index:0, hasMore:false, upserts:[]]"]
    Empty -->|"否"| Cap{"max == 0 ?"}
    Cap -->|"是"| NoCap["max = usize::MAX"]
    Cap -->|"否"| UseMax["使用传入 max"]
    NoCap --> Slice["[start..end] 切片"]
    UseMax --> Slice
    Slice --> More{"end < total ?"}
    More -->|"是"| Next["index++，start=end"]
    Next --> Slice
    More -->|"否"| Finish["最后一个批次，hasMore=false"]
```

**图表来源**
- [batch.rs:20-90](file://engine/ai-engine/src/batch.rs#L20-L90)

**本节来源**
- [batch.rs:1-150](file://engine/ai-engine/src/batch.rs#L1-L150)

### log.rs 日志输出

日志是唯一写到 stderr 的输出通道。stdout 严格承载 NDJSON 协议，绝不混入日志，这对录制回放与 golden 测试非常重要。

| 环境变量值 | 对应级别 |
|---|---|
| `error` | ERROR |
| `warn` | WARN |
| `debug` | DEBUG |
| `trace` | DEBUG |
| `off` | ERROR |
| `none` | ERROR |
| 其他或缺省 | INFO |

`max_level()` 使用 `OnceLock` 缓存全局阈值，避免每次调用重新读取环境变量。四个公共 API `error`、`warn`、`info`、`debug` 在写入前先比较级别，然后锁住 stderr 并写出 `[ai-engine LEVEL] message`。`enabled(level)` 为测试暴露当前级别判断。

**本节来源**
- [log.rs:1-66](file://engine/ai-engine/src/log.rs#L1-L66)

### 与 ai-protocol、ai-core、ai-vfs、ai-dir 的调用关系

engine 的依赖可以在 Cargo manifest 中看到四个核心 workspace crate：`ai-protocol`、`ai-core`、`ai-vfs`、`ai-dir`。它们各自承担不同层次职责：

| 依赖 | engine 的使用方式 |
|---|---|
| `ai-protocol` | RPC 信封、请求/通知类型、方法名、错误码、InitializeResult 能力、safe_int 安全整数检查、批量信息、delta/进度 DTO。 |
| `ai-core` | LineTable、Section、DiffSummary、TextDiffOptions、InlineLineDiffDto、Importance、ManualAlignOptions、RulesOptions、format registry、rule set、merge model、table/hex/picture 模型。 |
| `ai-vfs` | VfsPath、DecodedText、VfsProvider、RouteFs、编码、BOM、VfsError。 |
| `ai-dir` | DirScanResult、DirModel、DirSessionOptions、CancelFlag、scan、rows_from_arena、DirOpen、merge3 所需接口。 |

```mermaid
graph LR
    Engine["ai-engine"] --> Protocol["ai-protocol<br/>JSON-RPC 2.0 信封、类型与错误码"]
    Engine --> Core["ai-core<br/>diff、merge、table、hex、picture、格式与规则"]
    Engine --> Vfs["ai-vfs<br/>虚拟文件路径、编码、BOM、路由式 Provider"]
    Engine --> Dir["ai-dir<br/>目录扫描、模型、对齐、执行"]
    Protocol --> Engine
    Core --> Engine
    Vfs --> Engine
    Dir --> Engine
```

**图表来源**
- [Cargo.toml:1-29](file://engine/ai-engine/Cargo.toml#L1-L29)
- [handlers.rs:35-84](file://engine/ai-engine/src/handlers.rs#L35-L84)
- [mapping.rs:1-40](file://engine/ai-engine/src/mapping.rs#L1-L40)

**本节来源**
- [Cargo.toml:1-29](file://engine/ai-engine/Cargo.toml#L1-L29)
- [handlers.rs:35-84](file://engine/ai-engine/src/handlers.rs#L35-L84)
- [server.rs:25-180](file://engine/ai-engine/src/server.rs#L25-L180)

## 依赖关系分析

engine 与其他 crate 的耦合可归纳为三类：

1. **协议契约耦合**：所有 RPC 方法名、DTO 与错误码来自 `ai-protocol`。若修改协议，engine 必须在 `handlers.rs`、`mapping.rs` 和 `initialize` 能力上报处保持同步。
2. **领域能力耦合**：`ai-core` 提供纯计算与模型类型；engine 主要负责持久化态、会话表、并发编排和 protocol boundary。
3. **I/O 与数据耦合**：`ai-vfs` 屏蔽磁盘、zip 与未来扩展，`ai-dir` 封装目录扫描与 P2 模型；engine 只做会话装配与错误映射。

```mermaid
graph LR
    Sub["ai-engine"] --> A["ai-protocol<br/>RPC 契约"]
    Sub --> B["ai-core<br/>核心 diff 与模型"]
    Sub --> C["ai-vfs<br/>虚拟存储抽象"]
    Sub --> D["ai-dir<br/>目录会话"]
    A -.->|方法名/错误码/DTO| B
    C -.->|路径/编码/BOM| B
    D -.->|scan/DirModel| C
    D -.->|行集合/统计| B
```

**图表来源**
- [Cargo.toml:15-24](file://engine/ai-engine/Cargo.toml#L15-L24)
- [handlers.rs:35-84](file://engine/ai-engine/src/handlers.rs#L35-L84)
- [mapping.rs:1-35](file://engine/ai-engine/src/mapping.rs#L1-L35)

| 风险 | 影响 | 缓解方式 |
|---|---|---|
| 方法名与 `ai_protocol::method` 不一致 | 永远命中 `METHOD_NOT_FOUND`。 | 新增方法统一改 `dispatch` 与 `initialize` 能力表。 |
| handler panic 未被捕获 | 请求永不应答。 | `process_request` 用 `AssertUnwindSafe` 与 JoinError 检查统一转为 `-32603`。 |
| pump 永久持有出站通道 | EOF 后进程 hang。 | `cancel_all_dir_sessions` 与进程级 `Shutdown` + 5 秒超时。 |
| 无界出站缓存 | 慢读者导致内存无限增长。 | `OutboundCapacity = 128`，满载等待并留日志。 |
| 录制文件不可写 | 用户以为录制失败而无提示。 | `Recorder::open` 返回错误字符串并在 `run_stdio` 告警。 |

**本节来源**
- [server.rs:230-470](file://engine/ai-engine/src/server.rs#L230-L470)
- [outbound.rs:1-160](file://engine/ai-engine/src/outbound.rs#L1-L160)
- [main.rs:55-95](file://engine/ai-engine/src/main.rs#L55-L95)

## 性能考量

可以从三个方向评估 engine 的性能特点。

**内存上界**

出站内存上界近似为 `OUTBOUND_CAPACITY × max_delta_batch_rows × 单行 DTO 大小`。默认情况下约为 128 × 512，但这是条数相乘的上界估算，单次 delta 实际大小还取决于 row count、status 和 optional annotations。

**CPU 与 I/O 分离**

- 请求串行链保证了输出确定性，代价是长请求会阻塞后续请求。
- 真正的 I/O 集中在 stdout writer 任务和后台 pump。
- `POLL_INTERVAL` 限制后台轮询开销，即使无新增量也不会 busy-loop。
- `MAX_DELTA_BATCH_ROWS` 控制单批 JSON 体积，平衡首屏延迟与往返次数。

**取消与关闭的实时性**

- `$\slash$/cancel` 走通知分支，不排队。
- 请求级取消由 `CancelFlag` 在 handler 的 await 点之间检查。
- 会话级取消绑定到请求级 flag，dir/open 后可继续生效。
- pump 退出粒度约 150ms；背压退出粒度约 100ms。
- 进程关闭时给请求链 2 秒、writer 5 秒的有界等待。

建议优先关注以下指标：

| 指标 | 监控点 |
|---|---|
| 出站背压频率 | `outbound.rs` 中的 full queue 警告。 |
| pump 是否常驻过久 | `$\slash$/cancel {sessionId}` 后进程是否在合理时间内退出。 |
| 单批行数 | 大量 delta 时应调小 `max_delta_batch_rows`。 |
| 解析失败 | 管道中有损坏片段时会反复报错。 |
| 录制写入失败 | `--record` 目标不可写时无损告警。 |

## 故障排查指南

### 常见症状与定位思路

| 现象 | 可能原因 | 建议措施 |
|---|---|---|
| 客户端始终收不到任何响应 | stdin 未收到 EOF，或 stdout 被 UI 层关闭。 | 检查 JSON 是否成行；启用 `--log-level debug` 观察 parse 警告；用 `--record` 录制入站。 |
| 进程退出后仍残留 | 出站队列被慢读者占满。 | 观察 `backpressure` 警告；缩短关闭超时或修复 UI reader。 |
| 目录比较第一屏为空 | 平铺模式下 depth 缺省。 | 显式传 depth，或在 flat 模式下依赖 `None` 的全递归语义。 |
| `$\slash$/cancel` 不生效 | 方法不在白名单，或 `sessionId` 对应的是 P0 会话。 | 检查 `initialize` 返回的 `cancel_methods`；确认 P2 路径已完成 `bind_session_flag`。 |
| 大文件夹首屏很慢 | 选择了非惰性 P2 路径，或者目标深度较大。 | 使用 `lazy_scan=true`，让可视层先显示浅层结果。 |
| 录制文件只有入站 | 录制目标不可写或中途写失败。 | 检查 `run_stdio` 中 disabled warning；查看 stderr。 |
| 日志为空 | `AI_ENGINE_LOG` 为 off，或未设置。 | 设为 `info` 或 `debug`；CLI 中用 `--log-level info`。 |

### 关键错误码来源

| 错误场景 | 错误码 |
|---|---|
| JSON 解析失败 | `PARSE_ERROR` |
| JSON-RPC `jsonrpc` 字段不为 `"2.0"` | `INVALID_REQUEST` |
| 参数缺失或格式错误 | `INVALID_PARAMS` |
| 整数超出 JS 安全范围 | `INVALID_PARAMS` |
| 会话已存在 | `SESSION_EXISTS` |
| 路径不存在 | `PATH_NOT_FOUND` |
| 编码问题 | `INVALID_ENCODING` |
| 操作被取消 | `REQUEST_CANCELLED` |
| 处理器 panic 或任务取消 | `INTERNAL_ERROR` |
| 未知方法 | `METHOD_NOT_FOUND` |

**本节来源**
- [server.rs:230-470](file://engine/ai-engine/src/server.rs#L230-L470)
- [mapping.rs:1-50](file://engine/ai-engine/src/mapping.rs#L1-L50)
- [log.rs:1-66](file://engine/ai-engine/src/log.rs#L1-L66)
- [outbound.rs:1-160](file://engine/ai-engine/src/outbound.rs#L1-L160)

## 结语

`ai-engine` 是一个以 JSON-RPC 2.0 over NDJSON 为核心的引擎进程。它把 CLI 启动参数、会话状态、方法路由、串行请求链、取消、后台扫描与出站背压组装成一个稳定的 headless 服务。其工程价值主要体现在：

- 请求确定性与录制回放一致性。
- 明确的前/后端类型边界，由 `ai-protocol` 与 `mapping.rs` 约束。
- 可组合的错误映射，把 VFS、扫描、core 的错误统一为协议错误对象。
- 有界出站通道，使慢读者不会导致内存无界增长或进程永久挂起。
- 对 P2 后台扫描的生命周期管理，让 `$\slash$/cancel` 不仅在 handler await 期间有效，也能在 dir/open 完成后终止后台任务。

## 附录：与外部模块调用关系

### 与 ai-protocol 的关系

engine 不仅使用协议类型，还负责汇报协议能力。`initialize` 返回的 `EngineCapabilities` 声明了文本比较、目录比较、行内差异、表格比较、十六进制比较、补丁应用、三向合并、格式化与规则体系、报告、图片比较、目录操作、目录过滤器、目录执行、目录背景扫描与编辑保存等能力。可取消方法来自 `ai_protocol::method::CANCELLABLE_METHODS`，由 `initialize` 转换为字符串列表。

### 与 ai-core 的关系

engine 并不实现 diff 算法本身，而是把协议参数映射为 `ai-core` 配置，再把 `ai-core` 的结构体映射为协议 DTO。`LineTable`、`Section`、`DiffSummary`、`TextDiffOptions`、`ImportanceOptions`、`ManualAlignOptions`、`merge::MergeModel`、`table::TableData`、`hex::HexDiffModel`、`picture::PictureDiffResult` 都是核心领域的权威数据。engine 负责的是：会话 `rev`、编辑脏标记、原始 BOM、打开指纹幂等、规则与格式注册表、以及跨 handler 的副作用编排。

### 与 ai-vfs 的关系

`ai-vfs` 抽象了路径、编码与内容读取。engine 通过 `ai_vfs::RouteFs` 得到路由式 provider，未声明 scheme 走本地文件系统，zip 可透明访问，ftp/ftps/sftp 不支持。`VfsPath::parse` 的错误统一经 `mapping::vfs_error_to_rpc` 转为 `PATH_NOT_FOUND`、`INVALID_PARAMS` 或 `INVALID_ENCODING`。`SideEncoding::encode` 保证 save 时以解码时的 label 与 bom 回写。

### 与 ai-dir 的关系

`ai-dir` 承担目录扫描、Arena 行表、`DirModel`、会话选项、对齐、执行与三向合并扫描。engine 负责：

- 判断 P0 同步还是 P2 模型路径。
- 注入 importance、filters、display filter、flat、manual align。
- 写入 `DirSessionData`。
- 把 P2 请求级 flag 绑定为会话级 flag。
- 在 `WithDeferredPump` 中把 pump 启动推迟到首批通知出站确认。
- 在 EOF 时调用 `cancel_all_dir_sessions` 让 pump 退出。

### 终端交互示例

假设 `ai-engine` 可通过标准输入输出与 shell 交互。以下命令描述的是 NDJSON 消息与预期行为的约定，不是可复用的脚本。

**基本启动与退出**

```bash
./ai-engine --stdio \
  --log-level info \
  2>engine.log

echo '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"1.0.0"}}' | ./ai-engine --stdio --log-level info 2>engine.log
echo '{"jsonrpc":"2.0","id":2,"method":"$\\/cancel","params":{"id":2}}' >> engine-in.ndjson
echo '{"jsonrpc":"2.0","id":3,"method":"$\\/shutdown"}' >> engine-in.ndjson
```

**录制会话并回放**

```bash
./ai-engine --stdio --record recorded.ndjson --log-level debug 2>engine.log
tail -f recorded.ndjson
```

录制文件的条目形如：

```json
{"dir":"in","msg":{"jsonrpc":"2.0","id":1,"method":"initialize","params":{...}}}
{"dir":"out","msg":{"jsonrpc":"2.0","id":1,"result":{...},"error":null}}
```

**观察错误**

```bash
./ai-engine --stdio --log-level error --record out.rec 2>err.log
cat err.log
```

**调试 NDJSON 解析**

如果客户端发送换行不完整或 JSON 残缺，engine 会以 `id=null` 返回 `PARSE_ERROR`，并把警告写入 `AI_ENGINE_LOG` 对应的 stderr 级别。录制文件可用于确认损坏发生在哪一行。

### 实际对话样例

下面的步骤描述了头部客户端如何通过 NDJSON 与 engine 进行一次简短对话。

| 步骤 | 客户端发送 | 引擎行为 |
|---|---|---|
| 1 | `initialize` | 返回协议版本、引擎信息和能力列表。 |
| 2 | `dir/open` | 根据 P2 能力选择同步或模型路径；注册会话。 |
| 3 | 零个或多个 `dir/delta` | 由同步路径分批或泵后台推送。 |
| 4 | `$\slash$/cancel` | 立刻取消请求或会话后台扫描。 |
| 5 | `$\slash$/shutdown` | 串行链路尾部应答并退出 read loop。 |

```mermaid
sequenceDiagram
    participant Shell as "Shell"
    participant Engine as "ai-engine"
    participant Protocol as "ai-protocol"
    
    Shell->>Engine: "--stdio --log-level info --record out.ndjson"
    Engine->>Protocol: "initialize 返回 capabilities"
    Shell->>Engine: "dir/open"
    Engine->>Engine: "注册 Session"
    Engine-->>Shell: "dir/open response"
    Engine-->>Shell: "dir/delta 多条"
    Shell->>Engine: "$\slash$/cancel {sessionId}"
    Engine->>Engine: "会话级取消"
    Shell->>Engine: "$\slash$/shutdown"
    Engine-->>Shell: "success(null)"
    Engine->>Engine: "退出 read loop"
```

**图表来源**
- [main.rs:1-101](file://engine/ai-engine/src/main.rs#L1-L101)
- [handlers.rs:116-200](file://engine/ai-engine/src/handlers.rs#L116-L200)
- [server.rs:230-470](file://engine/ai-engine/src/server.rs#L230-L470)

### 开放接口清单

engine 对外暴露的进程级与协议级接口可分为四层：

| 层次 | 接口 | 说明 |
|---|---|---|
| 进程级 | `ai-engine --stdio` | 以 stdio 模式运行引擎。 |
| 进程级 | `--record <file>` | 录制双向 NDJSON。 |
| 进程级 | `--log-level level` | 设置 `AI_ENGINE_LOG`。 |
| 进程级 | `--help` / `--version` | 帮助与版本号。 |
| 协议协商 | `initialize` | 版本、引擎信息与 capability 表。 |
| 会话管理 | `session/close` | 关闭指定会话。 |
| 目录 | `dir/open`、`dir/expand`、`dir/filter`、`dir/align`、`dir/operate`、`dir/compareContent`、`dir/execute`、`dir/mergeScan`、`dir/mergePlan`、`dir/mergeExecute` | 目录比较、筛选、执行与合并。 |
| 文本 | `text/open`、`text/sections`、`text/lines`、`text/inlineDiff`、`text/edit`、`text/save` | 文本比较与编辑保存。 |
| 合并 | `text/merge3/*` | 三向打开、分段、决策、输出、保存。 |
| 其他 | `table/*`、`hex/*`、`text/patch/apply`、`formats/*`、`rules/*`、`report/generate`、`picture/open` | 表格、十六进制、补丁、格式、规则、报告、图片。 |
| 控制 | `$\slash$/cancel` | 请求级与会话级取消。 |
| 控制 | `$\slash$/shutdown` | 请求后退出。 |

**本节来源**
- [handlers.rs:116-260](file://engine/ai-engine/src/handlers.rs#L116-L260)
- [server.rs:230-470](file://engine/ai-engine/src/server.rs#L230-L470)
- [lib.rs:29-47](file://engine/ai-engine/src/lib.rs#L29-L47)