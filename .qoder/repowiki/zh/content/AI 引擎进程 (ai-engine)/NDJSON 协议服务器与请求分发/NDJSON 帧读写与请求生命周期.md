# NDJSON 帧读写与请求生命周期

<cite>
**本文档引用的文件**
- [main.rs](file://engine/ai-engine/src/main.rs)
- [server.rs](file://engine/ai-engine/src/server.rs)
- [lib.rs](file://engine/ai-engine/src/lib.rs)
- [handlers.rs](file://engine/ai-engine/src/handlers.rs)
- [outbound.rs](file://engine/ai-engine/src/outbound.rs)
- [pump.rs](file://engine/ai-engine/src/pump.rs)
- [log.rs](file://engine/ai-engine/src/log.rs)
- [error.rs](file://engine/ai-protocol/src/error.rs)
- [lib.rs（协议层）](file://engine/ai-protocol/src/lib.rs)
- [jsonrpc.ts](file://ui/src/protocol/jsonrpc.ts)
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

`ai-engine` 是一个 headless 的 Rust 引擎进程，通过标准输入输出承载 **NDJSON 化的 JSON-RPC 2.0** 消息。它的核心职责是：

- 从 `stdin` 逐行读取 NDJSON 帧；
- 将每条请求帧拆解为 `(method, params, id)`；
- 把有 `id` 的请求分发到对应 handler，并通过**串行出站通道**回写响应或通知；
- 在 `initialize` / `shutdown` 握手阶段完成协议版本协商和会话清理；
- 使用有界出站队列提供背压与优雅关闭；
- 保证 handler panic 不会让客户端请求永久悬挂。

理解这套“帧 → 解析 → 分发 → 序列化 → 串行写出”的闭环，是定位协议兼容性、录制回放、以及 UI 长时间无响应的关键。

[本节不直接分析具体源文件，因此不含小节来源]

## 项目结构

`engine/ai-engine` 采用按职责分层的 Rust crate：

```mermaid
graph TB
    BIN["二进制入口 main.rs<br/>参数解析、tokio runtime"]
    LIB["库导出 lib.rs<br/>ServerOptions、并发模型约定"]
    SERVER["服务端 server.rs<br/>run_stdio 主循环、Recorder、process_request"]
    HANDLERS["处理器 dispatch/handler<br/>initialize/shutdown/dir/text/*"]
    OUTBOUND["出站通道 outbound.rs<br/>OutboundTx、Shutdown、有界队列"]
    PUMP["后台泵 pump.rs<br/>DirModel delta 推送"]
    LOG["日志 log.rs<br/>stderr 结构化输出"]
    PROTO["协议 ai-protocol<br/>错误码、方法名、PROTOCOL_VERSION"]
    CLIENT["UI jsonrpc.ts<br/>LineBuffer 行缓冲、消息模型"]

    BIN --> LIB
    BIN --> SERVER
    SERVER --> HANDLERS
    SERVER --> OUTBOUND
    SERVER --> PUMP
    SERVER --> LOG
    HANDLERS --> PROTO
    OUTBOUND --> PROTO
    PROTO --> CLIENT
    CLIENT --> BIN
```

**图示来源**
- [main.rs:1-101](file://engine/ai-engine/src/main.rs#L1-L101)
- [server.rs:1-200](file://engine/ai-engine/src/server.rs#L1-L200)
- [outbound.rs:1-80](file://engine/ai-engine/src/outbound.rs#L1-L80)

### 构建产物与模块

| 路径 | 作用 | 说明 |
| --- | --- | --- |
| `src/main.rs` | CLI 入口 | 解析 `--stdio --record --log-level`，创建 multi-thread tokio runtime，调用 `server::run_stdio` |
| `src/lib.rs` | 库导出 | `ServerOptions { record_path, max_delta_batch_rows }`，以及 P0 串行链语义注释 |
| `src/server.rs` | 运行时核心 | 读循环、Recorder、串行链、cancel registry、`process_request` |
| `src/handlers.rs` | 方法实现 | `dispatch` 路由、`initialize`、各类 dir/text/table/hex/session 方法 |
| `src/outbound.rs` | 出站背压 | `OutboundTx` + `Shutdown`，容量 128 条 |
| `src/pump.rs` | 后台 delta 推送 | `dir/open` 惰性扫描后的增量通知 |
| `src/log.rs` | stderr 日志 | 级别由 `AI_ENGINE_LOG` 环境变量控制 |
| `engine/ai-protocol/src/error.rs` | RPC 错误对象与错误码 | `-32700 .. -32603`、`-32800`、领域错误 |
| `engine/ai-protocol/src/lib.rs` | 方法常量与协议版本 | `PROTOCOL_VERSION = "1.0"`、`CANCELLABLE_METHODS` |
| `ui/src/protocol/jsonrpc.ts` | 客户端帧缓冲 | `LineBuffer.push` 重组字符块 |

**小节来源**
- [main.rs:1-101](file://engine/ai-engine/src/main.rs#L1-L101)
- [lib.rs:1-47](file://engine/ai-engine/src/lib.rs#L1-L47)
- [Cargo.toml](file://engine/ai-engine/Cargo.toml)

## 核心组件

### `ServerOptions`

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `record_path` | `Option<PathBuf>` | `--record <file>` 目标；值为 `None` 时不调用 `Recorder::record` |
| `max_delta_batch_rows` | `usize` | 单批最大行数，0 回落到 `batch::DEFAULT_MAX_BATCH_ROWS` |

`max_delta_batch_rows()` 对外暴露默认值合并逻辑，避免调用方感知 `0 == 未配置`。

### `Recorder`

双向录制器持有互斥保护的 `BufWriter<File>`，写入失败时**仅记录一次警告**，通过 `AtomicBool` 去重避免刷屏。失败时返回可描述错误原因；`Recorder::open` 若文件不可创建，上层只记录 `warn` 并继续以空 recorder 运行。

### `OutboundTx` + `Shutdown`

- `OUTBOUND_CAPACITY = 128`；`BACKPRESSURE_POLL = 100ms`。
- `send` 内部走 `reserve()` 的 cancellation-safe 保留槽：满载等待、不丢消息、不重排。
- 携带 `Shutdown` watch 通道：任一发送者在收到 close 信号后不再阻塞，改写日志并返回 false。
- `send_with_cancel(cancel_flag)` 额外检查会话级取消旗标，使 pump 在慢读者场景下也能退出。

**小节来源**
- [lib.rs:24-47](file://engine/ai-engine/src/lib.rs#L24-L47)
- [server.rs:201-241](file://engine/ai-engine/src/server.rs#L201-L241)
- [outbound.rs:1-160](file://engine/ai-engine/src/outbound.rs#L1-L160)

## 架构总览

下面这张时序图描述了 `initialize` → 业务方法 → 通知/响应 → `shutdown` 的完整端到端流程。它同时映射到实际源码中的函数与数据结构。

```mermaid
sequenceDiagram
    participant Client as "客户端 / 测试驱动"
    participant Main as "main.rs 入口"
    participant Server as "server::run_stdio"
    participant Chain as "chain_prev 串行链"
    participant Handler as "handlers::dispatch"
    participant Queue as "outbound::OutboundTx"
    participant Writer as "writer_task"

    Client->>Main: echo | ./ai-engine --stdio
    Main->>Main: parse_args()
    Main->>Server: run_stdio(opts)
    Server->>Queue: OutboundTx::new(128)
    Server->>Writer: spawn(rx, stdout, recorder)
    loop 逐行读取 stdin
        Server->>Server: BufReader.lines().next_line()
        Server->>Server: serde_json::from_str(trimmed)
        alt 含 id
            Server->>Chain: 取 prev.await
            Server->>Handler: dispatch(method, params)
            Handler-->>Chain: Handled(Value / WithNotifications)
            Chain->>Queue: send(Response)
            Chain->>Queue: send(Notification...)
        else 通知
            Server->>Server: 处理 $/cancel
        end
    end
    Client->>Server: $/shutdown
    Server->>Chain: 先等前序任务，再发 success(null)
    Server->>Server: cancel_all_dir_sessions()
    Server->>Writer: drop(tx)，退出 writer
    Server-->>Client: Ok(()) → ExitCode::SUCCESS
```

**图示来源**
- [main.rs:56-101](file://engine/ai-engine/src/main.rs#L56-L101)
- [server.rs:241-520](file://engine/ai-engine/src/server.rs#L241-L520)
- [handlers.rs:116-188](file://engine/ai-engine/src/handlers.rs#L116-L188)
- [outbound.rs:80-160](file://engine/ai-engine/src/outbound.rs#L80-L160)

## 详细组件分析

### `server::run_stdio` 主循环

整个 stdio 生命周期集中在 `run_stdio` 中，可分为四个阶段：**初始化 → 读循环 → shutdown 收尾 → 进程退出**。

#### 阶段一：准备

1. 构造 `CancelRegistry`，再用它构造 `HandlerCtx`。
2. `Recorder::open` 打开录制文件或返回错误原因。
3. `OutboundTx::new(OUTBOUND_CAPACITY, shutdown)` 创建有界出站通道与接收端。
4. 启动 `writer_task`，把 `mpsc::Receiver<Outbound>` 写出到 `stdout` 并录制。

#### 阶段二：逐行读取与解析

对每一行执行如下分支：

| 输入形态 | 处理方式 | 输出 |
| --- | --- | --- |
| 空行 | 跳过 | 无 |
| 非法 JSON | `codes::PARSE_ERROR`，`id` 置 `null` | 错误响应 |
| 整数超出 JS 安全范围 | `codes::INVALID_PARAMS`，日志告警 | 若有 `id` 则回显原 id |
| 合法 `RpcRequest` 且无 `id` | 视作**通知**（见下方） | 无 |
| `jsonrpc` 不为 `"2.0"` | `codes::INVALID_REQUEST` | 带原请求 id 的错误响应 |
| `method == "shutdown"` | 挂入串行链后立即跳出读循环 | 成功响应 `{}` |
| `method` 已注册 | 注册 `key.cancel_key()` 到 cancel registry，交给 `process_request` | 响应或通知 |
| 通知 | 仅识别 `$/cancel`，其余忽略并打 debug | 无 |

注意这里没有“把 id 挂到内部表”的实现——当前 `run_stdio` 只做两件事：为有 `id` 的请求注册取消键，并在 `process_request` 结束后 `unregister_request(&key)`。请求 id 与出站句柄的绑定由 `OutboundTx` 的同一 FIFO 顺序保证；若要支持异步 handler 返回后仍精确回写，应在此处维护 `RequestId → mpsc::Sender` 的映射表。

#### 阶段三：shutdown 收尾

- `chain_prev` 最多保存一个前序任务 handle；`break` 前先把 shutdown 本身的响应也包进串行链。
- `tokio::time::timeout(2s, prev.await)` 保护慢读者：超时才认为被背压卡住。
- 调用 `cancel_all_dir_sessions`：先注销会话级取消 flag，再遍历 `ctx.sessions` 对所有 `Session::Dir` 调用 `model.cancel()`。这样常驻 pump 任务在下一轮 `POLL_INTERVAL` 内即可退出。
- 若 2s 仍未结束，`shutdown.fire()` 解除所有 `OutboundTx::send_with_cancel` 的等待。
- `drop(tx)` 关闭接收端，`writer_task` 的 `recv` 返回 None 后自然结束；最后给 `writer.await` 加 5s 兜底超时。

```mermaid
flowchart TD
    Start(["进入 run_stdio"]) --> Init["构造 Cancels + HandlerCtx + Recorder<br/>+ OutboundTx(128) + writer_task"]
    Init --> Loop{"lines.next_line()"}
    Loop -->|EOF| End(["取消全部 dir 会话<br/>drop(tx) → writer 退出"])
    Loop -->|Some(line)| Trim["trim 后判空"]
    Trim --> Empty{"为空?"}
    Empty -->|是| Loop
    Empty -->|否| Parse["serde_json::from_str"]
    Parse --> ParseOk{"合法?"}
    ParseOk -->|否| ErrParse["PARSE_ERROR,id=null"]
    ErrParse --> Loop
    ParseOk -->|是| CheckId{"有无 id?"}
    CheckId -->|有| Rpc["RpcRequest 解析"]
    Rpc --> RpcOk{"合法?"}
    RpcOk -->|否| ErrReq["INVALID_REQUEST,回显 id/null"]
    ErrReq --> Loop
    RpcOk -->|是| Ver{"jsonrpc==2.0?"}
    Ver -->|否| ErrVer["INVALID_REQUEST"]
    ErrVer --> Loop
    Ver -->|是| Meth{"method=shutdown?"}
    Meth -->|是| ShutdownCh["挂入串行链响应 {}<br/>break"]
    Meth -->|否| Dispatch["注册取消 key<br/>spawn chain 任务"]
    Dispatch --> Loop
    CheckId -->|无| Notif["解析为通知"]
    Notif --> IsCancel{"is $/cancel?"}
    IsCancel -->|是| CancelExec["取消请求或会话"]
    IsCancel -->|否| Ignore["debug 忽略"]
    CancelExec --> Loop
    Ignore --> Loop
```

**图示来源**
- [server.rs:241-520](file://engine/ai-engine/src/server.rs#L241-L520)

**小节来源**
- [server.rs:241-560](file://engine/ai-engine/src/server.rs#L241-L560)

### `initialize` / `shutdown` 握手语义

#### `initialize`

`handlers::initialize(params)` 的流程：

1. 若 `params` 为 `None`，返回 `INVALID_PARAMS("initialize 缺少 params")`。
2. `serde_json::from_value` 反序列化为 `InitializeParams`，失败返回 `INVALID_PARAMS("initialize params 非法: ...")`。
3. 取 `protocol_version.split('.').next()` 为 major，再与服务端 `PROTOCOL_VERSION` 做比较。
4. 若无法解析 major，或 major 不一致，返回 `INVALID_PARAMS("协议版本不兼容: client=... server=...")`。
5. 返回 `InitializeResult`，其中包含 `protocol_version`（服务端版本）、`EngineInfo { name: "ai-engine", version }`，以及 `capabilities`（`dir_compare`、`text_compare`、`inline_diff` 等）。

注意这里采用**主版本比对而非语义化版本匹配**：`"1.x"` 与 `"1.y"` 视为兼容，`"2.0"` 与 `"1.0"` 不兼容。破坏性变更必须递增主版本号。

#### `shutdown`

- 读循环里遇到 `method == SHUTDOWN` 时，会 `chain_prev.take()` 出前序任务 handle，然后把“先发成功响应、再 break”的新任务挂入 `chain_prev`。
- 跳出循环后统一 `cancel_all_dir_sessions`：确保后台扫描全部停止、delta pump 全部退出。
- LSP 语义要求：`shutdown` 之后不应再收到新的工作请求，因此进程随后退出。

#### 错误响应对象结构

RPC 错误对象由 `ai_protocol::RpcErrorObject` 定义，包含：

| 字段 | 类型 | 含义 |
| --- | --- | --- |
| `code` | `i64` | JSON-RPC 标准错误或领域错误码 |
| `message` | `String` | 人类可读描述 |
| `data` | `Option<serde_json::Value>` | 可选附加数据；`None` 时省略该字段 |

构造器为 `error_object(code, message)` 与 `error_object_with_data(...)`。测试覆盖了 `data` 缺省时不出现 `"data": null`。

**小节来源**
- [handlers.rs:188-260](file://engine/ai-engine/src/handlers.rs#L188-L260)
- [lib.rs（协议层）:1-138](file://engine/ai-protocol/src/lib.rs#L1-L138)
- [error.rs:1-96](file://engine/ai-protocol/src/error.rs#L1-L96)

### 录制模式 `--record`

`Recorder::open(path)` 的行为：

- `path == None` 或 `File::create` 失败：返回空 recorder 与可选错误字符串；上层 `warn` 提示录制禁用，但**进程继续运行**。
- 成功：返回带互斥 `BufWriter` 的 recorder。

`Recorder::record(dir, value)`：

- 用 `serde_json::to_writer` 写出形如 `{"dir":"in","msg":{...}}` 的行，再加 `\n` 并 flush。
- 任何阶段失败都收集为 String；若 `write_err_logged.swap(true, Relaxed)` 首次命中，打印 `warn("--record 写入失败，后续录制可能不完整: ...")`，此后相同错误不再刷屏。
- 方向由 `dir` 区分：入站是 `"in"`，出站由 `writer_task` 传入（通常为 `"out"`），从而实现**双向捕获**。

```mermaid
flowchart TD
    Open["Recorder::open(path?)"] --> HasPath{"有 path?"}
    HasPath -->|否| Empty["返回空 recorder，no error"]
    HasPath -->|是| Create["std::fs::File::create"]
    Create --> Created{"成功?"}
    Created -->|否| WarnOpen["warn('--record 录制已禁用')"]
    Created -->|是| Wrap["StdMutex + BufWriter"]
    Wrap --> Record
    WarnOpen --> Record
    Record["record(dir,msg)"] --> FileOk{"file 有效?"}
    FileOk -->|否| Skip["直接返回"]
    FileOk -->|是| Serialize["to_writer + \\n + flush"]
    Serialize --> WriteOk{"成功?"}
    WriteOk -->|是| Done["完成"]
    WriteOk -->|否| Logged{"第一次写入失败?"}
    Logged -->|是| WarnOnce["warn('写入失败，后续录制可能不完整')"]
    Logged -->|否| SkipWarn["静默重复失败"]
    WarnOnce --> Done
    SkipWarn --> Done
```

**图示来源**
- [server.rs:201-241](file://engine/ai-engine/src/server.rs#L201-L241)

**小节来源**
- [server.rs:201-241](file://engine/ai-engine/src/server.rs#L201-L241)

### Panic 隔离边界

`process_request` 的职责是把 handler 的运行结果转成 `Handled` 或 `RpcErrorObject`，然后统一发出响应。其 panic 防护的关键点：

1. `dispatch(...).await` 用 `tokio::spawn(AssertUnwindSafe(async {...}))` 包裹，再把 `JoinHandle` 的 `.await` 结果取出。
2. 若 `outcome` 为 `Err(join_err)` 且 `join_err.is_panic()`，则记录 `warn("{} {} handler panic，已转为 InternalError")`，并把错误转换为 `INTERNAL_ERROR(-32603, "handler panic: {method}")`。
3. 非 panic 的 JoinError 也会被当作 INTERNAL_ERROR，提示 “handler 任务被取消”。
4. 无论正常结果还是错误，都会调用 `cancels.unregister_request(&key)`，释放取消索引。
5. 对 `Handled::Value`、`Handled::WithNotifications`、`Handled::WithDeferredPump` 分别处理，保证 Response 总是在对应 Notification 之前入队。

若在 `process_request` 之外 panic，tokio 会把异常转成 `JoinError::Panic`，此时该任务已结束，而 `chain_prev` 只 `let _ = p.await` 丢弃了结果——这就是文档目标中所指的“请求永不应答”风险。因此 `dispatch` 里的每个分支都必须把自身 panic 也限制在本请求任务范围内。

#### 回归验证分支 `test/panic`

`dispatch` 的末尾存在条件编译分支：

```
#[cfg(test)]
"test/panic" => panic!("故意 panic：panic 隔离回归"),
```

仅在测试构建启用。测试通过调用 `test/panic` 断言服务器仍返回 `-32603` 而非客户端永久悬挂。生产二进制不包含该分支。

**小节来源**
- [server.rs:560-700](file://engine/ai-engine/src/server.rs#L560-L700)
- [handlers.rs:116-188](file://engine/ai-engine/src/handlers.rs#L116-L188)

### 串行执行模型

串行的关键点有三处：

1. **链式 JoinHandle**：每次读入新请求前 `chain_prev.take()` 得到前序任务的 handle，并把它放入新 spawn 的任务里先 `await`。因此第二个请求一定等第一个请求的 handler 完全结束才启动。
2. **单一出站 FIFO**：所有 `send` 都发到同一个 `OutboundTx` 的 `mpsc` 通道；`reserve()` + `permit.send` 保证同一份 permit 内的顺序绝对不变。
3. **Response 必须先于 Notifications**：`WithNotifications` 分支先 `send(Response)`，再逐项 `send(Notification)`；`WithDeferredPump` 分支先成功入队响应和首批通知，才允许 `pump.spawn(...)` 启动后台推送。

此外，`pump` 不是无条件抢占出站通道的。它只在 `dir/open` 响应与首批通知**已成功入队**后才通过 `PumpStart::start` 启动；且 `send_with_cancel(Some(&cancel))` 会在 EOF 后主动放弃等待，从而避免泵任务让进程挂死。

```mermaid
stateDiagram-v2
    [*] --> Idle : "run_stdio 启动"
    Idle --> ReadLoop : "stdin 就绪"
    ReadLoop --> Dispatched : "请求有 id"
    ReadLoop --> Notification : "通知或 $/cancel"
    Dispatched --> ResponseSent : "response 入队"
    ResponseSent --> NotificationSent : "notifications 逐项入队"
    NotificationSent --> ReadLoop : "完成"
    Notification --> ReadLoop : "处理 $/cancel"
    ReadLoop --> ShuttingDown : "收到 shutdown"
    ShuttingDown --> SessionClean : "cancel_all_dir_sessions"
    SessionClean --> WriterDone : "drop(tx)"
    WriterDone --> [*] : "exit_code SUCCESS"
```

**图示来源**
- [server.rs:241-560](file://engine/ai-engine/src/server.rs#L241-L560)
- [handlers.rs:150-188](file://engine/ai-engine/src/handlers.rs#L150-L188)
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)

**小节来源**
- [server.rs:241-560](file://engine/ai-engine/src/server.rs#L241-L560)
- [outbound.rs:80-160](file://engine/ai-engine/src/outbound.rs#L80-L160)

### 终端示例与常见错误

#### 可直接运行的示例

```bash
echo '{"jsonrpc":"2.0","method":"initialize","params":{"protocolVersion":"1.0"},"id":1}' \
  | ./ai-engine --stdio
```

**正常响应形态**（一行 JSON）：

```json
{"jsonrpc":"2.0","result":{"protocolVersion":"1.0","engine":{"name":"ai-engine","version":"..."},...},"id":1}
```

如果 `params` 缺失，会得到：

```json
{"jsonrpc":"2.0","error":{"code":-32602,"message":"initialize 缺少 params"}}
```

如果客户端传的 `protocolVersion` 与引擎不一致，会得到：

```json
{"jsonrpc":"2.0","error":{"code":-32602,"message":"协议版本不兼容: client=<client_ver> server=1.0"}}
```

#### 常见错误场景对照

| 场景 | JSON-RPC 错误码 | `message` 特征 | 触发位置 |
| --- | --- | --- | --- |
| 帧不是合法 JSON | `-32700 PARSE_ERROR` | `JSON 解析失败:` | `run_stdio` 行解析 |
| `jsonrpc` 不是 `"2.0"` | `-32600 INVALID_REQUEST` | `jsonrpc 版本必须为 "2.0"` | `run_stdio` 信封校验 |
| 请求信封缺 method 或缺失必要成员 | `-32600 INVALID_REQUEST` | `请求信封不合法:` | `run_stdio` 反序列化 |
| 整数超出 JS 安全范围 | `-32602 INVALID_PARAMS` | `整数超出 JS 安全范围（2^53-1）` | `run_stdio` safe_int 检查 |
| `initialize` 缺少 params | `-32602 INVALID_PARAMS` | `initialize 缺少 params` | `handlers::initialize` |
| `initialize.params` 非法 | `-32602 INVALID_PARAMS` | `initialize params 非法:` | `handlers::initialize` |
| 协议版本不兼容 | `-32602 INVALID_PARAMS` | `协议版本不兼容: client=... server=...` | `handlers::initialize` |
| `method` 未注册 | `-32601 METHOD_NOT_FOUND` | `未知方法: <method>` | `handlers::dispatch` |
| handler 内部 panic | `-32603 INTERNAL_ERROR` | `handler panic: <method>` | `process_request` |
| 请求被 `$/cancel` 取消 | `-32800 REQUEST_CANCELLED` | 由 handler 填充 | 各 handler |

关于 `id` 回填的细节值得强调：当一行只是非法 JSON、`id` 根本不存在时，代码刻意把响应 id 写成 `Null(None)`，而不是旧实现的固定 `0`。这样可以避免与真实 `id=0` 的请求撞号，防止“客户端幽灵应答”。

**小节来源**
- [server.rs:241-560](file://engine/ai-engine/src/server.rs#L241-L560)
- [handlers.rs:188-260](file://engine/ai-engine/src/handlers.rs#L188-L260)
- [error.rs:26-44](file://engine/ai-protocol/src/error.rs#L26-L44)

## 依赖关系分析

```mermaid
graph LR
    SUBSYS_ai_engine["ai-engine"] --> ai_protocol["ai-protocol"]
    SUBSYS_ai_engine --> ai_core["ai-core"]
    SUBSYS_ai_engine --> ai_dir["ai-dir"]
    SUBSYS_ai_engine --> ai_vfs["ai-vfs"]
    ai_dir --> ai_core
    ai_dir --> ai_vfs
    ui_client["ui/protocol/* TS"] --> ai_protocol
    SUBSYS_ai_engine --> Tokio["tokio"]
    SUBSYS_ai_engine --> Serde["serde_json"]
```

**图示来源**
- [Cargo.toml](file://engine/ai-engine/Cargo.toml)
- [lib.rs（协议层）:1-138](file://engine/ai-protocol/src/lib.rs#L1-L138)

### 组件耦合要点

- `ai-engine` 对 `ai-protocol` 的依赖集中在三个面：方法名常量、错误码与错误对象、`RequestId`、`safe_int`。这保证了跨语言 TS/Rust 双端契约一致。
- `outbound.rs` 反向引用 `crate::server::Outbound` enum，属于 crate 内部环形引用，通过把 `Outbound` 移到 `server` 并以外部模块路径解耦。
- `handlers.rs` 依赖 `ai_dir::CancelFlag`，这是连接 LSP 风格 `$ / cancel` 与后台扫描的唯一桥接点。
- `pump.rs` 仅依赖 `ai_dir::DirModel` 与 `crate::batch`，不持有任何会话所有权，靠 `rev` 单调性实现幂等 upsert。

**小节来源**
- [Cargo.toml:1-29](file://engine/ai-engine/Cargo.toml#L1-L29)
- [handlers.rs:1-115](file://engine/ai-engine/src/handlers.rs#L1-L115)
- [outbound.rs:1-40](file://engine/ai-engine/src/outbound.rs#L1-L40)

## 性能考量

- **串行执行牺牲吞吐换确定性**：同一出站通道上的响应/通知顺序可被 golden 与录制回放严格校验。代价是长耗时 handler 会阻塞其后所有请求。长任务建议内部并行（例如 `ai_dir::DirModel` 的 background worker），但仍通过 `rev` 顺序下发。
- **有界出站队列是内存上限保障**：`128` 条容量 × `max_batch_rows` 决定内存上界；超过容量时生产者真正 block，而非无界增长。
- **`OUTBOUND_CAPACITY` 与 `BACKPRESSURE_POLL` 的权衡**：更小的容量降低峰值内存，但会让背压日志更频繁；poll 周期越短，关闭信号响应越快。两者都在 `outbound.rs` 顶部集中定义。
- **Writer 侧阻塞**：`tokio::io::Stdout` 的写入走 blocking 线程池；若读者永不消费，最后一次 write 会卡在管道缓冲区。`main::run` 使用 `runtime.shutdown_timeout(300ms)` 作为最后一道保险，避免进程 hang。
- **日志 I/O 开销**：`log.rs` 对每条日志都 lock `stderr`，级别过滤放在外层避免序列化开销；`debug` 与 `info` 在生产环境默认可能被抑制。

[本节提供通用指导，不直接分析具体源文件]

## 故障排查指南

| 现象 | 诊断思路 | 相关代码 |
| --- | --- | --- |
| 进程在客户端断开后仍然 hang | 检查是否还有活跃的 `dir/open` 会话；确认 `cancel_all_dir_sessions` 已被调用 | [server.rs:520-560](file://engine/ai-engine/src/server.rs#L520-L560) |
| 内存持续增长 | 查看是否存在慢读者导致 `OutboundTx` 满载 128 条；关注 `warn("出站背压：队列已满")` 日志 | [outbound.rs:100-160](file://engine/ai-engine/src/outbound.rs#L100-L160) |
| `--record` 看起来没生成文件 | 优先看第一条 `warn("--record 录制已禁用")`；若文件已创但写失败，只会看到一次 `写入失败` 警告 | [server.rs:201-241](file://engine/ai-engine/src/server.rs#L201-L241) |
| 客户端请求永远不返回 | 排查 handler 是否 panic；确认 `process_request` 的 `JoinError` 分支没有被外漏 | [server.rs:600-700](file://engine/ai-engine/src/server.rs#L600-L700) |
| `initialize` 报版本不兼容 | 确认客户端 `params.protocolVersion` 的 major 部分等于 `1`；引擎侧为 `PROTOCOL_VERSION="1.0"` | [lib.rs（协议层）:36-38](file://engine/ai-protocol/src/lib.rs#L36-L38), [handlers.rs:188-260](file://engine/ai-engine/src/handlers.rs#L188-L260) |
| 收到 `-32600` 却找不到请求 | 可能是 `jsonrpc != "2.0"` 或请求信封缺失 member；响应 `id` 仍为原 id | [server.rs:360-430](file://engine/ai-engine/src/server.rs#L360-L430) |
| `$ / cancel` 无效 | 检查是否在 `CANCELLABLE_METHODS` 列表内；该列表目前只有 `dir/open`、`dir/execute`、`dir/mergeScan`、`dir/mergeExecute` | [lib.rs（协议层）:105-136](file://engine/ai-protocol/src/lib.rs#L105-L136) |
| 日志看不到 | 设置环境变量 `AI_ENGINE_LOG=debug`；默认是 `info` | [log.rs:38-66](file://engine/ai-engine/src/log.rs#L38-L66) |

**小节来源**
- [server.rs:241-700](file://engine/ai-engine/src/server.rs#L241-L700)
- [outbound.rs:1-200](file://engine/ai-engine/src/outbound.rs#L1-L200)
- [log.rs:1-66](file://engine/ai-engine/src/log.rs#L1-L66)

## 结论

`ai-engine` 的 NDJSON 帧生命周期可以概括为一条清晰的链路：`BufReader` 逐行 → JSON 校验 → `RpcRequest` 解析 → 取消键登记 → handler 串行执行 → `OutboundTx` 顺序写入 → `shutdown` 后置位 + 取消 + 退出。这套设计的关键取舍包括：

- **串行出队**换取 golden / 录制复放的确定性；
- **主版本比对**换取协议演进的向前兼容性；
- **有界队列 + watch 关闭信号**换取慢读者不撑爆内存；
- **panic 转 `-32603`** 换取错误可见性，避免客户端永久悬挂；
- **`test/panic` 分支**把这条约束固化为回归用例。

对于希望扩展引擎的开发者，最安全的做法是在 `dispatch` 新增方法分支、在 `CANCELLABLE_METHODS` 声明可取消范围、并在 handler 内部使用 `CancelFlag` 中断长耗时操作，而不是绕过串行链自行 await。

[本节总结全文，不直接分析具体源文件]