# P2 后台通道与推送流（outbound/pump）

<cite>
**本文引用的文件**   
- [pump.rs](file://engine/ai-engine/src/pump.rs)
- [outbound.rs](file://engine/ai-engine/src/outbound.rs)
- [batch.rs](file://engine/ai-engine/src/batch.rs)
- [lib.rs](file://engine/ai-engine/src/lib.rs)
- [main.rs](file://engine/ai-engine/src/main.rs)
- [server.rs](file://engine/ai-engine/src/server.rs)
- [handlers.rs](file://engine/ai-engine/src/handlers.rs)
- [Cargo.toml](file://engine/ai-engine/Cargo.toml)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能与背压权衡](#性能与背压权衡)
8. [故障诊断指南](#故障诊断指南)
9. [结论](#结论)

## 简介

`engine/ai-engine` 是 `ai-compare` 的 headless JSON-RPC over stdio 服务端。它通过标准输入读取 NDJSON 请求、通过标准输出发送响应，并把日志写到标准错误。对目录比较会话来说，该进程采用两种并发输出路径：

- **请求级串行链**：每个请求按到达顺序执行，最终通过一个有界出站通道返回普通响应。
- **P2 后台 pump**：`dir/open` 立即返回后，由一个常驻后台任务持续消费 `DirModel` 的增量，并把 `dir/delta` 和 `dir/progress` 通知推送到同一出站通道。

这个文档聚焦以下五个问题：

1. `pump.rs` 中的 delta 批量推送原理。
2. `outbound::push` 的响应流语义与区分方式。
3. `batch.rs` 的分片机制、内存占用与反压策略。
4. 推送序列号与一致性保证。
5. `max_delta_batch_rows` 与性能的权衡，以及大量推送时的优化建议。

## 项目结构

`engine/ai-engine` 是一个独立的 Cargo crate，既被 CLI 直接链接，也作为独立二进制运行于 sidecar 模式：

- `src/main.rs` 解析命令行参数，启动 Tokio 运行时，并调用 `server::run_stdio`。
- `src/server.rs` 维护会话表、NDJSON 读循环、请求分发器、取消注册表与录制器。
- `src/lib.rs` 导出模块与 `ServerOptions`，把 `max_delta_batch_rows: 0` 映射为默认值。
- `src/pump.rs` 启动常驻任务，持续把 `DirModel` 增量推入出站通道。
- `src/outbound.rs` 提供有界出站队列与取消信号。
- `src/batch.rs` 负责把行切片成批、组装 `dir/delta` 载荷。

```mermaid
graph TB
    subgraph "外部"
        Client["客户端或 UI Sidecar"]
        Stdout["标准输出 NDJSON"]
    end

    subgraph "引擎进程"
        Main["进程入口 main.rs"]
        Server["服务层 server.rs<br/>会话表 / 分发 / 取消"]
        Handler["处理层 handlers.rs<br/>业务处理器"]
        SubgraphPump["后台 pump.rs"]
        Batch["批量 batch.rs"]
        Outbound["出站 outbound.rs"]
    end

    subgraph "领域模型"
        DirModel["DirModel<br/>take_delta / phase / progress / notified"]
    end

    Main --> Server
    Server --> Handler
    Handler --> Server
    Handler --> DirModel
    Server --> Outbound
    SubgraphPump --> DirModel
    SubgraphPump --> Outbound
    SubgraphPump --> Batch
    Outbound --> Stdout
    Client --> Stdout
```

**图表来源**
- [main.rs:1-101](file://engine/ai-engine/src/main.rs#L1-L101)
- [server.rs:1-200](file://engine/ai-engine/src/server.rs#L1-L200)
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)
- [outbound.rs:1-200](file://engine/ai-engine/src/outbound.rs#L1-L200)
- [batch.rs:1-150](file://engine/ai-engine/src/batch.rs#L1-L150)

**章节来源**
- [main.rs:1-101](file://engine/ai-engine/src/main.rs#L1-L101)
- [Cargo.toml:1-29](file://engine/ai-engine/Cargo.toml#L1-L29)

## 核心组件

| 组件 | 职责 | 关键常量 |
|---|---|---|
| `ServerOptions` | 保存记录路径与单批最大行数；零值表示使用协议默认值 | `max_delta_batch_rows` |
| `OutboundTx` | 有界出站发送端，提供 `send` 和带取消语义的 `send_with_cancel` | `OUTBOUND_CAPACITY`、`BACKPRESSURE_POLL` |
| `Shutdown` | 进程级关闭广播，使用 `watch` channel | — |
| `Batch` | 批次数据结构，携带序号、`has_more` 与行切片 | — |
| `batch_rows` | 把行切分为多个批次，空集合仍返回单个空批次 | `DEFAULT_MAX_BATCH_ROWS = 512` |
| `spawn` | 启动 pump 后台任务 | `POLL_INTERVAL = 150 ms` |
| `drain` | 排空当前增量，逐批发送 `dir/delta`，并在取消或通道关闭时退出 | — |

`ServerOptions::max_delta_batch_rows()` 把配置值 `0` 解释为不使用自定义大小，回退到 `batch::DEFAULT_MAX_BATCH_ROWS`。这使得协议能力上报与实际分片行为保持一致。

**章节来源**
- [lib.rs:18-47](file://engine/ai-engine/src/lib.rs#L18-L47)
- [outbound.rs:1-200](file://engine/ai-engine/src/outbound.rs#L1-L200)
- [batch.rs:1-150](file://engine/ai-engine/src/batch.rs#L1-L150)

## 架构总览

请求、响应与后台推送共同写入同一条有界 FIFO：

1. 服务端收到 `dir/open`，调用处理函数创建会话模型；若走 P2 惰性扫描路径，则立即返回 `dir/open` 结果并启动 pump。
2. 处理函数与普通请求响应使用 `OutboundTx::send`。
3. pump 在模型通知到来后调用 `drain`，逐批构造 `dir/delta` 通知，并使用 `send_with_cancel` 写入通道。
4. `send_with_cancel` 在通道未满时立即入队；满载时在 `BACKPRESSURE_POLL` 轮询周期内同时检查取消标志与进程关闭信号。
5. 如果读者慢，生产者等待而不是无限缓存；如果读者消失，通道断开，后续消息不再阻塞进程退出。

```mermaid
sequenceDiagram
    participant Client as "客户端"
    participant Server as "服务层 server.rs"
    participant Handler as "处理器 handlers.rs"
    participant Model as "DirModel"
    participant Pump as "pump.rs"
    participant Batch as "batch.rs"
    participant Queue as "outbound::OutboundTx"
    participant Reader as "stdout 接收方"

    Client->>Server: "dir/open"
    Server->>Handler: "分发请求"
    Handler->>Model: "创建会话模型"
    Handler->>Queue: "send 普通 dir/open 响应"
    Handler-->>Client: "dir/open 结果"
    Server->>Pump: "spawn(session_id, model, tx, max)"
    loop "模型增量"
        Pump->>Model: "notified()"
        Pump->>Model: "take_delta()"
        Model-->>Pump: "delta 上行/统计/进度"
        Pump->>Batch: "batch_rows(upserts, max)"
        Batch-->>Pump: "分批上排行"
        Pump->>Queue: "send_with_cancel(dir/delta)"
        alt "队列未满"
            Queue-->>Pump: "成功"
        else "队列已满"
            Queue-->>Pump: "按 BACKPRESSURE_POLL 重试"
        end
    end
    Queue->>Reader: "ndjson 通知帧"
```

**图表来源**
- [server.rs:1-200](file://engine/ai-engine/src/server.rs#L1-L200)
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)
- [outbound.rs:1-200](file://engine/ai-engine/src/outbound.rs#L1-L200)
- [batch.rs:1-150](file://engine/ai-engine/src/batch.rs#L1-L150)

## 详细组件分析

### 1. pump.rs：delta 批量推送原理

#### 任务生命周期

`spawn` 接收会话标识、共享的 `DirModel`、出站发送端和每批最大行数，然后启动一个独立任务。它的循环逻辑包含三个阶段：

1. **取消检查**：若会话取消标志已置位，先排空剩余增量，再发送 `Cancelled` 进度事件后退出。
2. **增量等待**：通过 `model.notified()` 配合 `POLL_INTERVAL` 超时兜底。这意味着即使没有新通知，泵也会每隔固定时间重新检查模型状态。
3. **进度事件去重**：仅当 `model.phase()` 发生变化时才发送 `dir/progress`；首次以虚拟 `Running` 状态确保客户端一定收到终态，避免长耗时任务完成后没有任何完成通知。

`POLL_INTERVAL = 150 ms` 既是取消粒度的上限，也是无新通知时重新探测 `take_delta` 的频率。

#### drain 的执行流程

`drain` 是一个 `while` 循环：

1. 调用 `model.take_delta().await`，获取一次批量增量。
2. 用 `batch_rows(d.upserts, max_batch_rows)` 把上排行切分成批次。
3. 对第 0 批保留 `removals`；其余批次传入空列表，因为移除语义只需在一次批量中声明。
4. 扫描错误仅附着到第 0 批，避免重复传输相同错误信息。
5. 对每一批构造 `dir/delta` 通知，并通过 `send_with_cancel` 写入通道。
6. 如果任一消息无法入队，返回 `false`，外层 `spawn` 停止循环。

```mermaid
flowchart TD
    Start(["进入 drain"]) --> HasDelta{"还有模型增量？"}
    HasDelta -->|否| ExitTrue["返回 true，保持泵运行"]
    HasDelta -->|是| Slice["按 max_delta_batch_rows 切分 upserts"]
    Slice --> LoopBatches{"遍历批次"}
    LoopBatches --> MakeDelta["组装 DirDelta 与 BatchInfo"]
    MakeDelta --> AttachErrors{"是否第 0 批？"}
    AttachErrors -->|是| AddRemoval["附加 removals 与 scan_errors"]
    AttachErrors -->|否| SkipRemoval["使用空 removals"]
    AddRemoval --> Send
    SkipRemoval --> Send["send_with_cancel(dir/delta)"]
    Send --> SendOK{"发送成功？"}
    SendOK -->|否| ExitFalse["返回 false，泵退出"]
    SendOK -->|是| LoopBatches
    LoopBatches --> HasMore{"还有下一批？"}
    HasMore -->|是| LoopBatches
    HasMore -->|否| HasDelta
```

**图表来源**
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)
- [batch.rs:1-150](file://engine/ai-engine/src/batch.rs#L1-L150)

**章节来源**
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)

### 2. outbound：响应流语义

#### 两类出站消息

`Outbound` 枚举只有两种分支：

- `Response(RpcResponse)`：请求级响应，承载 `RequestId`，必须与应用层的请求严格配对。
- `Notification(RpcServerNotification)`：服务端主动推送，`dir/delta`、`dir/progress` 都属于此类。

这种设计保证了普通响应与会话级推送在同一 FIFO 中有序出队，因此不会出现“后面的推送先于某个未完成响应”的顺序错乱问题。请求响应与会话推送的关键区别不在类型本身，而在语义边界：

| 维度 | 请求级响应 | 会话级推送 |
|---|---|---|
| 消息类型 | `Outbound::Response` | `Outbound::Notification` |
| 关联对象 | `RpcResponse.id` | `sessionId` |
| 生命周期 | 单次请求结束 | `dir/open` 到会话关闭 |
| 典型方法 | `text/lines`、`report/generate`、`dir/open` | `dir/delta`、`dir/progress` |
| 取消语义 | 由分发器控制请求任务 | 由 pump 携带 `cancel` 旗标 |

#### send 与 send_with_cancel 的差异

`send` 不关心会话取消，适用于普通请求链。`send_with_cancel` 额外接受一个可选的 `AtomicBool`，仅在取消未触发时才继续等待读者。这正是修复 R3-22 背压问题的关键：当客户端断开、管道写满且用户按下取消时，pump 必须在最多约 `BACKPRESSURE_POLL` 的时间内放弃待发消息并退出，而不能永久挂住整个引擎。

#### 背压机制

`OutboundTx` 内部持有 `mpsc::Sender<Outbound>`，其容量为 `OUTBOUND_CAPACITY`：

- 未满时，`reserve()` 立即取得 permit，一次性入队消息。
- 已满时，选择分支会睡眠 `BACKPRESSURE_POLL`，并检查三种恢复条件：读者消费、进程关闭、会话取消。
- 关闭后再发起发送会立刻失败。
- 日志使用 `logged` 原子标志，防止背压期间每条消息都产生一条警告。
- 测试覆盖了容量上界、顺序不变性以及取消和关闭能解除阻塞的情形。

```mermaid
stateDiagram-v2
    [*] --> 空闲
    空闲 --> 入队 : "队列未满"
    空闲 --> 等待背压 : "队列已满"
    等待背压 --> 入队 : "读者消费释放空间"
    等待背压 --> 放弃消息 : "取消或进程关闭"
    入队 --> 空闲
    放弃消息 --> 空闲
```

**图表来源**
- [outbound.rs:1-259](file://engine/ai-engine/src/outbound.rs#L1-L259)

**章节来源**
- [outbound.rs:1-259](file://engine/ai-engine/src/outbound.rs#L1-L259)
- [server.rs:1-200](file://engine/ai-engine/src/server.rs#L1-L200)

### 3. batch.rs：批量处理机制

#### Batch 数据模型

`Batch` 只携带三个字段：

- `index`：批次索引，从 `0` 开始递增。
- `has_more`：客户端是否应继续消费后续批次。
- `upserts`：本次提交的上推行。

`make_delta` 用于简单路径，`make_delta_with_progress` 用于 P2 惰性扫描路径，可携带 `ScanProgress` 与 `removals`。两者都会写入 `BatchInfo { index, has_more }`，这是协议层判断完整性的核心字段。

#### batch_rows 分片策略

`batch_rows(rows, max)` 的行为可以概括为：

1. 空行集返回单个索引为 `0`、`has_more` 为 `false` 的空批次。
2. `max == 0` 表示不分批，等价于使用无穷大上限。
3. 否则按 `min(start + max, total)` 切分，直到覆盖全部行。
4. 除最后一批外，所有批次的 `has_more` 均为 `true`。

这一实现的时间复杂度大致为 `O(n + b)`，其中 `n` 是总行数、`b` 是批次数量；主要开销是子向量的切片拷贝。

#### 内存与反压

批量机制不是独立反压点，而是与两个层级共同作用：

| 层级 | 控制位置 | 作用 |
|---|---|---|
| 行切片 | `batch::batch_rows` | 限制 `DirDelta.upserts` 单次驻留体积 |
| 出站队列 | `OutboundTx::new(OUTBOUND_CAPACITY, ...)` | 限制仍在内存中等待写入的消息条数 |
| 消费者 | stdout 管道 / UI 解码线程 | 决定实际吞吐瓶颈 |

两者的乘积给出粗略的内存上界：`DIR_DELTA_UPSERT_PER_BATCH × OUTBOUND_CAPACITY`。增大 `max_delta_batch_rows` 可减少协议往返，但可能让单次推送的字节量更高；减小它会降低峰值内存，却增加帧数量和解码开销。

```mermaid
flowchart TD
    Rows["原始行 Vec<DirRow>"] --> Split["batch_rows 切片"]
    Split --> Batches["Vec<Batch>"]
    Batches --> Delta0["第 0 批<br/>含 removals 与 scan_errors"]
    Batches --> DeltaN["后续批次<br/>removals 为空"]
    Delta0 --> Notification["Outbound::Notification(dir/delta)"]
    DeltaN --> Notification
    Notification --> Queue["OutboundTx 有界队列"]
    Queue --> Writer["stdout 写循环"]
```

**图表来源**
- [batch.rs:1-150](file://engine/ai-engine/src/batch.rs#L1-L150)
- [outbound.rs:1-200](file://engine/ai-engine/src/outbound.rs#L1-L200)

**章节来源**
- [batch.rs:1-150](file://engine/ai-engine/src/batch.rs#L1-L150)
- [lib.rs:36-47](file://engine/ai-engine/src/lib.rs#L36-L47)

### 4. 推送序列号与一致性保证

系统没有使用自增全局编号来标记每次推送，而是通过以下几个约定达成 UI 端一致性：

| 约定 | 目的 | 位置 |
|---|---|---|
| `rev` | 批次所属模型快照版本，单调递增 | `pump::drain` 传入 `d.rev` |
| `session_id` | 区分不同会话的推送 | `dir/delta` 载荷 |
| `Batch.index` | 同一次 `dir/delta` 内的子批次序号 | `batch::make_delta*` |
| `Batch.has_more` | 告诉客户端是否还有下一批 | `batch::batch_rows` |
| 相等同步 | `upsert` 以 `DirRow.id` 为键 | `DirModel` 幂等插入语义 |
| 退出确认 | `dir/progress(Completed)`、`Cancelled` 明确终止态 | `pump::progress_event` 与取消分支 |

`pump` 的头注释明确说明：**`rev` 单调由模型保证，`upsert` 幂等**。因此 UI 不需要依赖批次之间的绝对顺序来完成去重；它可以依据 `session_id + rev + 行 id` 合并增量，而用 `has_more` 判断一批是否完整、用 `phase` 判断会话生命周期是否结束。

此外，请求响应与会话推送共用同一个出站 FIFO，所以普通响应的时序不会因为后台推送而重排。`send_with_cancel` 的 reserve-and-send 设计也不会在取消时改变入队顺序。

**章节来源**
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)
- [batch.rs:1-150](file://engine/ai-engine/src/batch.rs#L1-L150)
- [lib.rs:1-47](file://engine/ai-engine/src/lib.rs#L1-L47)

### 5. 与 outbout 调度的集成

服务端在启动时会：

1. 调用 `opts.max_delta_batch_rows()` 得到实际分片上限。
2. 创建 `OutboundTx::new(OUTBOUND_CAPACITY, shutdown)`。
3. 把 `tx` 交给请求分发器及 handler。
4. 在 P2 路径中，由处理器或通过上下文把 session、模型与 `tx` 传给 `pump::spawn`。

handler 还通过 `HandlerCtx::new(batch::DEFAULT_MAX_BATCH_ROWS)` 暴露协议能力字段。这意味着 API 消费者可以看到引擎支持的 `max_delta_batch_rows` 能力值，从而与引擎实际分片策略对齐。

**章节来源**
- [server.rs:1-200](file://engine/ai-engine/src/server.rs#L1-L200)
- [handlers.rs:1-250](file://engine/ai-engine/src/handlers.rs#L1-L250)

## 依赖关系分析

```mermaid
graph LR
    Main["main.rs"] --> Server["server.rs"]
    Server --> Handlers["handlers.rs"]
    Server --> Outbound["outbound.rs"]
    Server --> Lib["lib.rs"]
    Handlers --> Pump["pump.rs"]
    Pump --> DirModel["ai_dir::DirModel"]
    Pump --> Outbound
    Pump --> Batch["batch.rs"]
    Server --> Outbound
    Outbound --> Tokio["tokio mpsc / watch"]
    Batch --> Protocol["ai_protocol"]
```

**图表来源**
- [main.rs:1-101](file://engine/ai-engine/src/main.rs#L1-L101)
- [server.rs:1-200](file://engine/ai-engine/src/server.rs#L1-L200)
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)
- [outbound.rs:1-200](file://engine/ai-engine/src/outbound.rs#L1-L200)
- [batch.rs:1-150](file://engine/ai-engine/src/batch.rs#L1-L150)
- [lib.rs:1-47](file://engine/ai-engine/src/lib.rs#L1-L47)

模块间耦合特点如下：

- `pump.rs` 对外部领域的唯一依赖是 `ai_dir::DirModel` 和 `crate::outbound`。
- `batch.rs` 是纯函数模块，仅依赖协议数据结构，便于单元测试。
- `outbound.rs` 依赖 `tokio` 的 `mpsc` 和 `watch`，但不了解业务领域，因此可以作为通用背压基础设施被 handler、pump、扫描、写入等多处复用。
- `server.rs` 是唯一把 `ServerOptions`、`OutboundTx`、`Shutdown` 和会话数据装配在一起的地方。

## 性能与背压权衡

### 关键参数

| 参数 | 位置 | 默认值 | 影响 |
|---|---|---|---|
| `batch::DEFAULT_MAX_BATCH_ROWS` | `batch.rs` | `512` | 单个 `dir/delta` 的最大上移行 |
| `ServerOptions.max_delta_batch_rows` | `lib.rs` | `0`，即回退到 `512` | 可覆盖默认值 |
| `outbound::OUTBOUND_CAPACITY` | `outbound.rs` | `128` | 内存中的消息条目上界 |
| `pump::POLL_INTERVAL` | `pump.rs` | `150 ms` | 取消和状态探测粒度 |
| `outbound::BACKPRESSURE_POLL` | `outbound.rs` | `100 ms` | 满载状态下等待读者的轮询间隔 |

### 推论与建议

1. **峰值内存近似上限**  
   活跃 `dir/delta` 驻留量约为 `upsert_per_batch × OUTBOUND_CAPACITY`。若每个上行行约数百字节，128 个批次乘以 512 行会产生较大的中间缓冲；这对超大目录尤其敏感。

2. **增大 `max_delta_batch_rows` 的收益与风险**  
   - 收益：协议帧更少，UI 解码次数减少，吞吐更高。
   - 风险：单条推送更大，可能长时间阻塞 `stdout` 写端；若读者停滞，这条消息仍会占满队列中的一个槽位。

3. **减小 `max_delta_batch_rows` 的收益与风险**  
   - 收益：单次推送更小，UI 更易逐步渲染。
   - 风险：批次更多，`BatchInfo` 头部开销增多，整体协议帧数量上升。

4. **读者完全停止时的行为**  
   队列不会无限增长。达到 `OUTBOUND_CAPACITY` 后，生产者等待；一旦 `send_with_cancel` 检测到取消或进程关闭，就放弃当前消息并退出。`main.rs` 还设置了 `shutdown_timeout(300 ms)`，避免因 `tokio` blocking 池写入永远卡住而导致进程不退出。

5. **适合的场景划分**  
   - 小目录：默认值通常足够。
   - 超大目录且 UI 能快速消费：可适当提高单批大小，降低协议帧数量。
   - 低延迟 UI 或网络/IO 不稳定环境：降低单批大小，避免单次推送卡顿整个界面更新周期。

[本节提供通用性能指导，不直接分析特定代码段，故不列出章节来源]

## 故障诊断指南

### 常见问题定位

| 现象 | 可能原因 | 检查点 |
|---|---|---|
| UI 一直无目录行，随后出现灰色未知行 | 子目录访问权限或 IO 失败 | 检查 `scan_errors` 是否出现在第 0 批 `dir/delta` |
| 推送在某一时刻突然停止，但未看到 `Cancelled` | pump 等待出站队列时被取消或通道关闭 | 观察 `send_with_cancel` 返回值是否为 `false` |
| 引擎“看似结束”但进程残留 | stdout 写操作卡住 | 检查 `main.rs` 的 `shutdown_timeout` 是否生效 |
| 多次推送存在重复行 | UI 未按 `session_id + row.id` 去重 | 检查 UI 合并逻辑是否使用幂等 key |
| 某些批次显示 `hasMore` 为真，但后续不再推送 | 模型已完成，但 `has_more` 仍反映上次切片终点 | 结合 `dir/progress(phase)` 判断终态 |
| 内存随时间增长 | 出站队列长期满载 | 查看背压日志是否持续出现 |

### 通过 NDJSON 观察推送

在 `--stdio` 模式下，引擎的所有 JSON-RPC 帧都是独立一行的 NDJSON。可以用管道加行号命令过滤，例如：

- 观察全量输出：将 `ai-engine --stdio` 的输出重定向到文本文件，逐行解析。
- 筛选推送：以 `dir/delta`、`dir/progress`、`dir/open`、`dir/filter` 等方法名过滤行。
- 验证序列：对每行打印 `sessionId`、`rev`、`batch.index`、`batch.hasMore`。
- 验证终止：会话结束时应当看到 `dir/progress`，其 `phase` 为 `Completed` 或 `Cancelled`。

示例输出形态（仅说明结构，不复制仓库内容）：

```text
{"method":"dir/open","params":{"sessionId":"s1",...},"id":1}
{"jsonrpc":"2.0","result":{...},"id":1}
{"method":"dir/progress","params":{"sessionId":"s1","phase":"Running","scanned":0,"totalEstimate":null}}
{"method":"dir/delta","params":{"sessionId":"s1","rev":1,"batch":{"index":0,"hasMore":true},"upserts":[...],"removals":["a.txt"],"stats":{}}}
{"method":"dir/delta","params":{"sessionId":"s1","rev":1,"batch":{"index":1,"hasMore":false},"upserts":[...],"removals":[],"stats":{}}}
{"method":"dir/progress","params":{"sessionId":"s1","phase":"Completed","scanned":100,"totalEstimate":100}}
```

判断要点：

1. 同一 `sessionId` 的 `dir/delta` 具有相同 `rev`。
2. `batch.index` 从 0 连续递增。
3. 最后一个批次的 `hasMore` 为 `false`。
4. `removals` 只在第一个批次出现，后续批次为空。
5. `scan_errors` 仅在第 0 批填写。
6. 最后应以 `phase: Completed` 或 `phase: Cancelled` 结束。

### 调试辅助

- 使用 `--record <file>` 录制双向 NDJSON，有助于复现真实客户端读取速度下的行为。
- 调整 `--log-level=warn` 可关注出站背压告警；`info` 级别还会记录因取消或关闭而放弃的出站消息。
- 如果 UI 只是暂停而不销毁连接，不要假设推送会丢：队列满时引擎生产者等待，读者恢复后会按序继续。

**章节来源**
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)
- [outbound.rs:1-259](file://engine/ai-engine/src/outbound.rs#L1-L259)
- [batch.rs:1-150](file://engine/ai-engine/src/batch.rs#L1-L150)
- [main.rs:1-101](file://engine/ai-engine/src/main.rs#L1-L101)

## 结论

`engine/ai-engine` 的推送体系由三个互补层次组成：

1. **`batch.rs`** 把大量行切成协议友好的批次，用 `index` 和 `has_more` 表达顺序完整性。
2. **`outbound.rs`** 提供有界 FIFO，把传统无界通道改为“满则等待 + 取消即退”，防止慢读者耗尽引擎内存。
3. **`pump.rs`** 把 `DirModel` 的惰性增量转化为稳定的 `dir/delta` 和 `dir/progress` 通知流，同时保证 `rev` 单调、`upsert` 幂等、退出可见。

对于工程实践，推荐优先通过 `NDJSON --record` 观察真实会话，用 `session_id + rev + row.id` 实现 UI 端幂等合并，把 `max_delta_batch_rows`、`OUTBOUND_CAPACITY` 和读者吞吐一起视为一个整体调优闭环。当推送量过大时，更稳妥的做法是先确认读者是否真的消费过快、是否发生管道阻塞，再谨慎下调批次大小或队列容量，而不是单纯追求极小单批。

[本节为总结性内容，不直接分析具体代码段，故不列出章节来源]