# $/cancel 取消机制与会话生命周期

<cite>
**本文档引用的文件**
- [lib.rs](file://engine/ai-engine/src/lib.rs)
- [server.rs](file://engine/ai-engine/src/server.rs)
- [handlers.rs](file://engine/ai-engine/src/handlers.rs)
- [pump.rs](file://engine/ai-engine/src/pump.rs)
- [outbound.rs](file://engine/ai-engine/src/outbound.rs)
- [cancel.rs](file://engine/ai-engine/src/cancel.rs)
- [lib.rs（ai-dir）](file://engine/ai-dir/src/lib.rs)
- [execute.rs（ai-dir）](file://engine/ai-dir/src/execute.rs)
- [client.ts](file://ui/src/protocol/client.ts)
- [CancelParams.ts](file://ui/src/protocol/generated/CancelParams.ts)
- [EngineCapabilities.ts](file://ui/src/protocol/generated/EngineCapabilities.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [关键组件深度分析](#关键组件深度分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 引言

本文面向 `engine/ai-engine` 的“取消”与“会话生命周期”两部分能力，目标是让即使不熟悉本仓库的读者也能理解：

- 引擎如何接收 `$/cancel` 通知、把它匹配到正在执行的请求 id；
- 为什么只有白名单内的方法真正消耗取消信号；
- 会话从 Idle 到 Closed 的状态转换在引擎侧如何体现；
- `session/close` 如何实现幂等并清理资源；
- 长耗时操作下，客户端怎样发出取消以及取消后可能的残留副作用。

本文所有结论均来自对源代码的分析，不涉及外部假设。

## 项目结构

取消能力由四个 Rust 模块协同实现：

| 文件 | 角色 |
|---:|---|
| `engine/ai-engine/src/lib.rs` | 说明串行链、后台 pump 与 `$ / cancel` 的整体并发模型 |
| `engine/ai-engine/src/server.rs` | stdio 服务端主循环、请求解析、通知分发、串行链、记录器、会话关闭收尾 |
| `engine/ai-engine/src/cancel.rs` | 请求级 + 会话级双层取消注册表 |
| `engine/ai-engine/src/handlers.rs` | 请求分发入口及各 handler，持有共用 `HandlerCtx`（含 `cancels`） |
| `engine/ai-engine/src/pump.rs` | `dir/open` 惰性扫描的常驻 delta 泵，负责向 UI 推送进度与增量 |
| `engine/ai-engine/src/outbound.rs` | 有界出站队列与进程级 shutdown 广播 |

取消语义还与客户端协议层耦合：

| 文件 | 角色 |
|---:|---|
| `ui/src/protocol/client.ts` | 能力协商、请求级与会话级 `$ / cancel` 的发送时机 |
| `ui/src/protocol/generated/CancelParams.ts` | `$ / cancel` 载荷类型 |
| `ui/src/protocol/generated/EngineCapabilities.ts` | `cancelMethods`、`sessionCancel` 等能力位定义 |

引擎侧的数据模型（`DirSessionData`、`DirMergeSessionData`、`TextSessionData` 等）集中在 `server.rs` 中，用于表示每个已打开会话的持久状态。

```mermaid
graph TB
    Client["客户端<br/>ui/src/protocol/client.ts"] --> Stdio["stdio 主循环<br/>server.rs"]
    Stdio --> Registry["CancelRegistry<br/>cancel.rs"]
    Stdio --> Dispatcher["dispatch 分发器<br/>handlers.rs"]
    Dispatcher --> DirOpen["dir/open<br/>handlers.rs"]
    DirOpen --> Pump["Delta Pump<br/>pump.rs"]
    Stdio --> Outbound["OutboundTx 有界队列<br/>outbound.rs"]
    DirOpen --> SessionTable["会话表<br/>server.rs"]
    Pump --> Outbound
```

**图表来源**
- [server.rs:200-450](file://engine/ai-engine/src/server.rs#L200-L450)
- [cancel.rs:1-120](file://engine/ai-engine/src/cancel.rs#L1-L120)
- [handlers.rs:100-190](file://engine/ai-engine/src/handlers.rs#L100-L190)
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)
- [outbound.rs:1-120](file://engine/ai-engine/src/outbound.rs#L1-L120)

**章节来源**
- [lib.rs:1-47](file://engine/ai-engine/src/lib.rs#L1-L47)
- [server.rs:1-100](file://engine/ai-engine/src/server.rs#L1-L100)

## 核心组件

### 双层取消注册表

`CancelRegistry` 维护两张表：

| 索引 | 键 | 用途 | 注销时机 |
|---:|---|---|---|
| `requests` | `RequestId::cancel_key()` | 请求仍在执行时立即置位的旗标 | 请求处理结束时 `unregister_request` |
| `sessions` | `sessionId` | `dir/open` 应答后继续驻留的后台扫描旗标 | `session/close` 或 EOF 时 `unregister_session` |

两个索引共享同一个 `Arc<AtomicBool>`。这一设计使 `dir/open` 能够把“请求取消旗标”提升为“会话取消旗标”，因此：

- 请求在途时，`$/cancel {id}` 置位该 flag，handler 中的 `CancelFlag` 立即可见；
- 请求应答后请求索引被删除，但会话索引仍指向同一 flag，`$/cancel {sessionId}` 仍可停止后台扫描；
- `session/close` 移除会话条目并置位，相关后台任务退出。

测试覆盖了三类行为：请求取消后被注销且不可再次取消、应答后会话取消仍生效、EOF 时统一停止全部会话级后台任务。

**章节来源**
- [cancel.rs:1-120](file://engine/ai-engine/src/cancel.rs#L1-L120)
- [cancel.rs:120-193](file://engine/ai-engine/src/cancel.rs#L120-L193)

### 出站有界队列与背压解除

`OutboundTx` 使用容量固定为 `OUTBOUND_CAPACITY` 的 `mpsc` 通道。满载时生产者等待，而不是无界缓存消息。两种信号可解除阻塞：

1. 进程级 `Shutdown`（watch channel），`fire()` 后订阅者收到变更；
2. 会话级取消 flag。`send_with_cancel` 在每次 `BACKPRESSURE_POLL` 轮询中检查 flag，若已取消则放弃当前待发消息并返回 `false`。

`writer_task` 同样监听 `Shutdown`，避免 stdout 写入卡死导致引擎进程无法退出。这一机制是 EOF 后引擎能正常退出的必要条件：若不取消目录会话，pump 持有的出站发送端永远不会被关闭，`rx.recv()` 永不返回，writer 永久阻塞。

**章节来源**
- [outbound.rs:1-120](file://engine/ai-engine/src/outbound.rs#L1-L120)
- [server.rs:560-640](file://engine/ai-engine/src/server.rs#L560-L640)

### 序列化输出与录制点

`Recorder` 以 NDJSON 形式把入站和出站消息写成 `{ "dir": "in" | "out", "msg": {...} }`。其 `record` 方法在写入失败时只告警一次，避免刷屏，同时把原因暴露给调用方判断是否禁用录制。

`writer_task` 先把消息序列化为值再序列化为字符串，因此录制顺序与 stdout 写出顺序一致，便于回放定位。

**章节来源**
- [server.rs:180-250](file://engine/ai-engine/src/server.rs#L180-L250)
- [server.rs:560-620](file://engine/ai-engine/src/server.rs#L560-L620)

### 会话数据模型

`server.rs` 定义了多类会话数据，其中与取消最相关的是：

| 数据结构 | 与取消的关系 |
|---|---|
| `DirSessionData` | 保存 `DirModel` 可选引用，EOF 时对其调用 `model.cancel()` 作为兜底 |
| `DirMergeSessionData` | 复用 `ai-dir` 执行层的取消语义，scan 阶段支持部分成功与取消 |
| `TextSessionData` | `open_fingerprint` 支持同 handle 幂等 reopen，关闭后新 open 会创建新的取消旗标 |

**章节来源**
- [server.rs:1-180](file://engine/ai-engine/src/server.rs#L1-L180)

## 架构总览

请求到达后经过“解析 → 去重校验 → 注册请求取消旗标 → 串行链排队 → dispatch → handler → 出站出队”的完整路径。取消通知则在同一读循环中以“通知分支”单独处理，不进入请求队列。

```mermaid
flowchart TD
    Read["读取一行 NDJSON"] --> Empty{"是否为空行"}
    Empty -->|"是"| Read
    Empty -->|"否"| Parse["serde_json 解析"]
    Parse --> ParseOk{"是否成功"}
    ParseOk -->|"否"| ParseError["以 id=null 发 PARSE_ERROR 响应"]
    ParseOk -->|"是"| HasId{"是否存在 id"}
    HasId -->|"是"| ReqBranch["请求分支"]
    HasId -->|"否"| NotifBranch["通知分支"]

    ReqBranch --> ValidReq{"jsonrpc=2.0 且信封合法"}
    ValidReq -->|"否"| InvalidReq["发送 INVALID_REQUEST"]
    ValidReq -->|"是"| ShutdownCheck{"是否 SHUTDOWN"}
    ShutdownCheck -->|"是"| ChainWait["等待前序任务后应答并结束读取"]
    ShutdownCheck -->|"否"| RegisterFlag["注册请求取消旗标"]
    RegisterFlag --> Enqueue["放入串行链 JoinHandle"]
    Enqueue --> Dispatch["dispatch 按 method 分发"]
    Dispatch --> Handler["对应 handler 执行"]
    Handler --> Unregister["处理结束注销请求索引"]
    Unregister --> SendResponse["发送 response 或 failure"]

    NotifBranch --> CancelCheck{"是否为 $/cancel"}
    CancelCheck -->|"是"| MatchTarget["按 id 或 sessionId 匹配取消目标"]
    CancelCheck -->|"否"| Ignore["忽略其他通知"]
    MatchTarget --> LogHit["记录命中结果"]
```

**图表来源**
- [server.rs:200-450](file://engine/ai-engine/src/server.rs#L200-L450)
- [handlers.rs:100-190](file://engine/ai-engine/src/handlers.rs#L100-L190)

## 关键组件深度分析

### 一、$/cancel 通知的即时受理路径

#### 1.1 解析位置

所有没有 `id` 的 JSON 对象都走通知分支。只有在 `notif.method == ai_protocol::method::CANCEL` 时才进入取消处理；其他通知方法会被静默忽略。这一过滤保证了非标准的取消形状不会改变请求执行顺序。

#### 1.2 载荷解析与目标匹配

取消载荷用 `CancelParams` 解析。`has_target()` 要求至少提供 `id` 或 `sessionId`。两者可同时出现，分别作用于不同层面的取消旗标：

| 参数 | 作用域 | 命中判定 | 未命中时的表现 |
|---:|---|---|---|
| `id` | 正在执行的请求 | 查找 `requests[key]` | `unregister_request` 之后查询返回 `false` |
| `sessionId` | `dir/open` 应答后的后台扫描 | 查找 `sessions[sessionId]` | 会话不存在或未绑定返回 `false` |

`cancel_request` 与 `cancel_session` 都返回 `bool`，表示本次调用是否找到了目标。日志中保留该值，便于排查“取消没生效却报了命中的情况”。

```mermaid
sequenceDiagram
    participant UI as "ui/protocol/client.ts"
    participant Stdio as "server.rs 通知分支"
    participant Reg as "CancelRegistry"
    participant Task as "串行链中的请求任务"

    UI->>Stdio: "$/cancel {id}"
    Stdio->>Reg: cancel_request(id.cancel_key())
    alt 请求仍在 requests 表中
        Reg-->>Stdio: true
        Stdio->>Task: 原子 flag 置位
        Note over Task: 下一处 is_cancelled() 检查点读到 true
    else 请求已结束或被注销
        Reg-->>Stdio: false
        Note over Stdio: 只记录 log，不报错
    end
    UI->>Stdio: "$/cancel {sessionId}"
    Stdio->>Reg: cancel_session(sessionId)
    alt 会话已绑定 DirModel 的 worker flag
        Reg-->>Stdio: true
        Note over Task: DirModel worker 与 pump 感知取消
    else 未找到会话
        Reg-->>Stdio: false
    end
```

**图表来源**
- [server.rs:300-380](file://engine/ai-engine/src/server.rs#L300-L380)
- [cancel.rs:40-95](file://engine/ai-engine/src/cancel.rs#L40-L95)

#### 1.3 请求结束后的注销

`process_request` 在完成 handler 后统一调用 `unregister_request(&key)`。此时即便后续仍有 `$/cancel {id}` 到达，也只会被视为 no-op。这是“请求级取消仅在 in-flight 窗口有效”的关键约束。

**章节来源**
- [server.rs:200-390](file://engine/ai-engine/src/server.rs#L200-L390)
- [server.rs:500-560](file://engine/ai-engine/src/server.rs#L500-L560)
- [cancel.rs:60-95](file://engine/ai-engine/src/cancel.rs#L60-L95)

### 二、与可取消方法白名单的联动

#### 2.1 为什么存在白名单

R3-22 之前的做法是把全局 `cancel: true` 当作“所有长耗时方法都可取消”。这会导致 UI 报告某些并未真正实现取消的方法已被取消，形成契约不一致。因此协议增加了 `cancelMethods` 字段，精确声明哪些 RPC 方法会消费传入的 `CancelFlag`。

#### 2.2 引擎侧的能力位

`handlers.rs` 的 `initialize` 中构造 `EngineCapabilities`：

- `cancel: true`：引擎确实实现了 `$/cancel`；
- `cancelMethods`：实际消费 `CancelFlag` 的方法名数组；
- `sessionCancel`：额外声明支持 `$/cancel {sessionId}` 停止 `dir/open` 的后台扫描；
- `dirBackgroundScan`、`deltaBatching`、`maxDeltaRows` 等同步能力位；
- 不再把全局 `cancel` 误读为 `text/open`、长 diff、`report/generate` 等方法可用取消。

客户端 `canCancelRequest` 的优先级是：存在 `cancelMethods` 数组时只看数组成员资格；否则回退到 `capabilities.cancel === true`。`canCancelSession` 则要求 `cancel` 与 `sessionCancel` 同时为真。

```mermaid
flowchart TD
    Caps["initialize 返回 capabilities"] --> ListHas{"cancelMethods 是否为数组"}
    ListHas -->|"是"| InList{"method 是否在列表内"}
    ListHas -->|"否"| Legacy{"cancel 是否为 true"}
    InList -->|"是"| RequestCancelable["该方法接受 CancelFlag"]
    InList -->|"否"| Ignored["忽略请求级取消"]
    Legacy -->|"true"| Fallback["旧引擎降级语义"]
    Legacy -->|"false"| NotCanceled["不认为支持取消"]
    Fallback --> DependsOnMethod["仍由各 handler 决定是否消费"]
```

**图表来源**
- [handlers.rs:140-190](file://engine/ai-engine/src/handlers.rs#L140-L190)
- [client.ts:185-198](file://ui/src/protocol/client.ts#L185-L198)
- [EngineCapabilities.ts:10-27](file://ui/src/protocol/generated/EngineCapabilities.ts#L10-L27)

#### 2.3 受支持方法清单

根据当前 `dispatch` 的实现，向 handler 传入 `CancelFlag` 的方法包括：

| 方法 | 是否消费 `CancelFlag` | 说明 |
|---:|---:|---|
| `dir/open` | 是 | 通过 `DirModel::cancel_token()` 把请求 flag 提升为会话 flag |
| `dir/execute` | 是 | 文件批量执行层在批次间检查 `CancelFlag` |
| `dir/merge/scan` | 是 | 合并扫描可取消 |
| `dir/merge/execute` | 是 | 复用 `ai-dir` execute 的取消语义 |
| `dir/expand`、`dir/filter`、`dir/align`、`dir/operate`、`dir/compare/content` | 否 | 不消费 `CancelFlag`，仅建立或操作现有会话 |
| `text/*`、`table/*`、`hex/*`、`report/generate` | 否 | 由 `cancelMethods` 精确描述，不应被默认视为可取消 |
| `formats/*`、`rules/*` | 否 | 配置读写，不涉及长耗时可取消计算 |

未被列入白名单的方法不是“拒绝取消”，而是“忽略请求级取消”。这与文档要求的语义一致：只有白名单内的方法才具备请求级取消能力，其余方法的行为不受 `$ / cancel {id}` 影响。

**章节来源**
- [handlers.rs:100-190](file://engine/ai-engine/src/handlers.rs#L100-L190)
- [handlers.rs:140-190](file://engine/ai-engine/src/handlers.rs#L140-L190)
- [client.ts:185-198](file://ui/src/protocol/client.ts#L185-L198)

### 三、会话生命周期状态转换

#### 3.1 逻辑状态与引擎侧体现

客户端会话的典型状态为 `Idle → Opening → Opened → Processing → Paused → Closing → Closed/Error`。引擎侧并不显式维护同一套有限状态机，而是通过三类资源来表达同一语义：

| 客户端状态 | 引擎侧体现 |
|---:|---|
| `Idle` | 无对应 `Session` 或会话表项不存在 |
| `Opening` | 请求已在串行链中执行，`register_request` 已插入 `requests` 表；对 `dir/open` 来说 `PumpStart` 尚未 `start()` |
| `Opened` | `dir/open` 已把 `Handled::WithDeferredPump` 中的 response 与首批通知全部入队，且 pump 尚未启动 |
| `Processing` | pump 已启动并在循环中推送 `dir/delta` 与 `dir/progress` |
| `Paused` | UI 暂停消费出站消息；`OutboundTx.send` 在有界队列满时会等待，pump 在 `BACKPRESSURE_POLL` 粒度检查取消 flag |
| `Closing` | `session/close` 已移除 `DirSessionData.model` 并注销会话索引，但引擎主循环尚未关闭 |
| `Closed/Error` | `run_stdio` 的 EOF 收尾阶段：`cancel_all_dir_sessions` 置位所有后台 flag，pump 退出，writer 自然结束 |

`dir/open` 的 `WithDeferredPump` 保证时序：只有 response 和首批通知完成入队后才调用 `pump.start()`。若在 response 尚未入队前尝试向泵写入，UI 可能先看到 delta 后看到响应，从而破坏响应优先于通知的全局约束。

#### 3.2 状态转换图

```mermaid
stateDiagram-v2
    [*] --> Idle : "尚未建立会话"
    Idle --> Opening : "收到 dir/open 请求"
    Opening --> Opened : "response 与首批通知入队"
    Opened --> Processing : "pump.start() 后开始推送 delta"
    Processing --> Paused : "出站队列满载 / UI 停止消费"
    Paused --> Processing : "读者恢复消费"
    Processing --> Closing : "session/close 或 EOF"
    Paused --> Closing : "session/close 或 EOF"
    Opening --> Error : "initialize 版本不兼容、参数非法"
    Opened --> Error : "pump 或 writer 异常"
    Processing --> Closed : "pump 因取消退出"
    Closing --> Closed : "所有后台任务终止"
    Error --> Closed : "出站失败后进程退出"
```

**图表来源**
- [server.rs:1-180](file://engine/ai-engine/src/server.rs#L1-L180)
- [handlers.rs:60-100](file://engine/ai-engine/src/handlers.rs#L60-L100)
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)

**章节来源**
- [handlers.rs:60-100](file://engine/ai-engine/src/handlers.rs#L60-L100)
- [server.rs:500-560](file://engine/ai-engine/src/server.rs#L500-L560)
- [server.rs:560-700](file://engine/ai-engine/src/server.rs#L560-L700)

### 四、关闭流程的幂等性与资源清理

#### 4.1 session/close 的职责

`SESSION_CLOSE` 在 `dispatch` 中被转发到 `session_close` handler。它的清理职责包括：

1. 从 `HandlerCtx.sessions` 中取出 `DirSessionData.model` 并释放；
2. 调用 `cancels.unregister_session(session_id)`，移除会话级取消索引；
3. 对于不在 sessions 表但仍存在的会话，由 EOF 阶段的 `cancel_all_dir_sessions` 兜底遍历 `ctx.sessions` 并对每个 `DirSessionData.model` 调用 `cancel()`。

#### 4.2 幂等性依据

- `CancelRegistry::cancel_session` 在未命中时返回 `false`，重复关闭不会抛出或产生副作用；
- `cancel_all_sessions` 会克隆已有 flag 向量后再依次置位，第二次调用同样只克隆空向量，返回 0；
- `bind_session_flag` 直接 `insert` 覆盖同名 `sessionId`，因此关闭后重建同名会话不会继承旧 flag 的已取消状态——`reopening_session_replaces_cancelled_flag` 测试覆盖了这一场景；
- `cancel_all_dir_sessions` 先改 register，再遍历 sessions。虽然遍历发生在锁外，但由于它只做 `load(true)` 形式的标志写，对已经退出的 pump 而言不会产生新的竞态资源分配。

#### 4.3 EOF 收尾

`run_stdio` 在解析出 `SHUTDOWN` 或 stdin 读到 EOF 后：

1. 等待最后一个串行任务完成，但给它 `2s` 超时；
2. 调用 `cancel_all_dir_sessions`；
3. 若上述等待超时（通常意味着出站被背压卡住），触发 `Shutdown::fire()`；
4. `drop(tx)` 使 `writer_task` 的 `rx.recv()` 返回 `None`；
5. 最后以 `5s` 超时等待 writer，保护“pump 异常卡死”这类回归。

**章节来源**
- [server.rs:620-720](file://engine/ai-engine/src/server.rs#L620-L720)
- [cancel.rs:100-120](file://engine/ai-engine/src/cancel.rs#L100-L120)
- [cancel.rs:160-193](file://engine/ai-engine/src/cancel.rs#L160-L193)

### 五、长耗时操作的取消用户体验优化

#### 5.1 客户端视角的优化点

| 优化点 | 具体实现 |
|---:|---|
| 按能力门控取消按钮 | `canCancelRequest(method)` 只在 `cancelMethods` 包含当前方法或旧引擎 `cancel=true` 时允许发出取消 |
| 会话级取消与请求级取消分离 | `cancelInFlight` 只遍历 `pending` 中相同 method 的 id；`cancelSession` 走另一条路径 |
| 连接关闭后不再重试取消 | `closed` 标记为真时直接返回 `false` |
| 超时自动发取消 | `request` 的 `defaultTimeoutMs` 到期后按能力位决定是否需要先发 `$/cancel` 再 reject |
| 能力缺失时不假定支持 | `sessionCancel` 缺省为 `undefined` 时 `canCancelSession` 返回 false |

#### 5.2 引擎侧的用户体验保障

- **请求在途时立即生效**：`CancelFlag` 是 `Arc<AtomicBool>`，无需持锁即读，扫描与执行循环在异步等待点之间即可读到；
- **pump 轮询周期上限 150 ms**：`POLL_INTERVAL` 同时充当取消/关闭的感知粒度；
- **backpressure 轮询周期 100 ms**：慢读者不会无限阻塞后台任务；
- **背压告警只记一次**：`logged` 去重位避免在长时间停滞中刷屏；
- **pump 在 `Cancelled` phase 后主动退出**：不再反复推送已废弃的进度；
- **错误不丢失**：`drain` 中把扫描错误转换成 `scan_errors` 通知，避免 UI 只显示灰色的 Unknown 行；
- **panic 隔离**：handler 内 panic 被捕获为 `-32603 InternalError`，而不是让请求永不应答。

**章节来源**
- [client.ts:95-150](file://ui/src/protocol/client.ts#L95-L150)
- [client.ts:185-198](file://ui/src/protocol/client.ts#L185-L198)
- [pump.rs:1-60](file://engine/ai-engine/src/pump.rs#L1-L60)
- [outbound.rs:1-100](file://engine/ai-engine/src/outbound.rs#L1-L100)
- [server.rs:500-560](file://engine/ai-engine/src/server.rs#L500-L560)

### 六、取消 dir/open 的完整 NDJSON 交互序列示例

下面给出客户端发起一个长耗时 `dir/open`，中途取消，最终收到取消响应的典型序列。注意以下行为来自代码事实：

1. `initialize` 握手后 UI 获得 `capabilities.cancelMethods` 与 `sessionCancel`；
2. `dir/open` 请求携带 `lazyScan=true`，因此引擎走 P2 模型路径；
3. `$/cancel {id}` 必须在 `dir/open` 应答之前到达才属于“请求级取消”；
4. 若 `$/cancel {id}` 晚于 response，应改用 `$/cancel {sessionId}`。

| 方向 | 消息形态 | 关键要点 |
|---:|---|---|
| 上 | `initialize` | UI 取得 `cancelMethods` 与 `sessionCancel` |
| 下 | `InitializeResult.capabilities.cancelMethods = [..., "dir/open", ...]` | 客户端据此认为 `dir/open` 可取消 |
| 上 | `{"jsonrpc":"2.0","id":1,"method":"dir/open","params":{"sessionId":"d1",...}}` | 注册 `requests["n:1"]` 并排队 |
| 下 | `dir/progress {"phase":"running"}` | pump 首轮推送 Running |
| 上 | `{"jsonrpc":"2.0","method":"$/cancel","params":{"id":1}}` | 匹配 `requests["n:1"]`，flag 置位 |
| 下 | `{"jsonrpc":"2.0","id":1,"result":{...},"error":null}` | response 在通知队列之后；由于已入队请求，cancel 已置位 |
| 下 | `dir/progress {"phase":"cancelled"}` | pump 检测到取消并推送终态 |
| 下 | 后续 `dir/delta` | 取决于 cancel 是否发生在 model worker 读取点之前；已排队的 delta 可能仍然发出 |
| 上 | `{"jsonrpc":"2.0","method":"$/cancel","params":{"sessionId":"d1"}}` | 若响应尚未到达，此条作为会话级取消备用路径 |

如果 `dir/open` 已返回 response 而 `$/cancel {id}` 到达，`cancel_request` 会查不到 `requests` 项并返回 `false`。正确做法是使用 `$/cancel {sessionId}`，因为此时 `bind_session_flag` 已经把同一 flag 挂到了 `sessions["d1"]`。

```mermaid
sequenceDiagram
    participant UI as "客户端"
    participant Engine as "engine/ai-engine"
    participant Registry as "CancelRegistry"
    participant Pump as "Delta Pump"

    UI->>Engine: initialize
    Engine-->>UI: InitializeResult.capabilities
    UI->>Engine: dir/open {id:1, sessionId:d1}
    Engine->>Registry: register_request("n:1")
    Engine->>Engine: 入队串行链并执行 handler
    Engine->>Registry: bind_session_flag("d1", same flag)
    Engine-->>UI: dir/open response
    Engine-->>UI: dir/progress running
    UI->>Engine: $/cancel {id:1}
    Engine->>Registry: cancel_request("n:1")
    Registry-->>Engine: true
    Note over Pump: 下一轮 model.notified()/take_delta() 检查取消
    Engine-->>UI: dir/progress cancelled
    Pump-->>Engine: drain 退出
    UI->>Engine: $/cancel {sessionId:d1}
    Engine->>Registry: cancel_session("d1")
    Registry-->>Engine: true
    Engine->>Registry: unregister_session("d1")
```

**图表来源**
- [server.rs:200-390](file://engine/ai-engine/src/server.rs#L200-L390)
- [cancel.rs:60-120](file://engine/ai-engine/src/cancel.rs#L60-L120)
- [handlers.rs:100-190](file://engine/ai-engine/src/handlers.rs#L100-L190)
- [pump.rs:30-80](file://engine/ai-engine/src/pump.rs#L30-L80)

**章节来源**
- [server.rs:200-450](file://engine/ai-engine/src/server.rs#L200-L450)
- [cancel.rs:60-120](file://engine/ai-engine/src/cancel.rs#L60-L120)
- [client.ts:111-149](file://ui/src/protocol/client.ts#L111-L149)

### 七、取消后的残留副作用及排查方法

#### 7.1 可能的残留

| 现象 | 原因 | 预期 |
|---:|---|---|
| response 仍先于后续通知到达 | JSON-RPC response 与通知共用同一 FIFO 且按入队顺序写出 | 符合 `Handled` 契约 |
| 一条或几条 `dir/delta` 出现在 `Cancelled` 之后 | pump 在最后一次 `take_delta()` 后读到取消，但队列中的 batch 已准备就绪 | 由 `send_with_cancel` 判定是否放弃当前发送 |
| 少量出站消息未送达 | `shutdown.fire()` 在背压超过 2s 时触发 | 日志提示放弃该条出站消息 |
| 引擎进程未立即退出 | pump 需等到下一次 150 ms 轮询才发现取消 | 属正常延迟 |
| 旧 `$/cancel {id}` 到达后返回无效命中 | `requests` 已被 `unregister_request` 清理 | 属于预期 no-op |
| 文件名显示 Unknown 但未提示原因 | 子目录读取失败 | `drain` 会把 `scan_errors` 转换为 `scan_issues` |
| handler panic 未导致进程崩溃 | 由 `AssertUnwindSafe` 捕获为 `-32603` | 保证有应答而非永不响应 |

#### 7.2 推荐排查步骤

1. 检查 `--record <path>` 是否可用。启用后可获得双向 NDJSON；若目标不可写，引擎会返回原因并告警。
2. 确认 `initialize` 返回的 `cancelMethods` 是否包含当前方法；若 `cancel` 为真而 `cancelMethods` 为空数组，说明当前实现采用更精确的清单语义。
3. 核对 `$ / cancel` 的 id 是否与 `dir/open` 请求的 id 一致。id 必须位于 JS 安全整数范围内，否则服务端会在入站端拒绝。
4. 若 response 已到达，改用 `{sessionId}` 取消会话；查看 `cancel_session` 日志中的命中值。
5. 若后端 UI 长时间停留在进度条，检查是否有大量 `dir/delta` 堆积在出站队列，造成 `OUTBOUND_CAPACITY` 被占满。
6. 若进程无法退出，查看是否出现 `出站等待被关闭信号解除，放弃该条出站消息`、`stdout 写入被关闭信号中断` 或 `出站背压导致在途请求未及时收尾` 等日志。
7. 若出现 `handler 任务被取消`，检查 handler 中是否出现了未捕获的 panic；生产构建中该错误码为 `INTERNAL_ERROR`。

**章节来源**
- [server.rs:200-450](file://engine/ai-engine/src/server.rs#L200-L450)
- [server.rs:560-700](file://engine/ai-engine/src/server.rs#L560-L700)
- [outbound.rs:60-120](file://engine/ai-engine/src/outbound.rs#L60-L120)
- [pump.rs:60-120](file://engine/ai-engine/src/pump.rs#L60-L120)

## 依赖关系分析

```mermaid
graph LR
    Lib["ai-engine lib<br/>并发模型约定"] --> Server["server<br/>stdio 主循环"]
    Lib --> Handlers["handlers<br/>dispatch 分发"]
    Lib --> Cancel["cancel<br/>CancelRegistry"]
    Lib --> Pump["pump<br/>delta pump"]
    Lib --> Outbound["outbound<br/>OutboundTx"]
    Handlers --> Server
    Handlers --> Cancel
    Handlers --> AiDir["ai-dir CancelFlag"]
    Server --> Cancel
    Server --> Outbound
    Pump --> Outbound
    Pump --> AiDir
    AiProtocol["ai-protocol<br/>method/error/RequestId"] --> Server
    AiProtocol --> Handlers
    UiClient["ui client.ts<br/>能力协商与取消发送"] --> ProtocolGen["生成的类型<br/>CancelParams / EngineCapabilities"]
    ProtocolGen --> UiClient
```

**图表来源**
- [lib.rs:1-47](file://engine/ai-engine/src/lib.rs#L1-L47)
- [server.rs:1-30](file://engine/ai-engine/src/server.rs#L1-L30)
- [handlers.rs:1-40](file://engine/ai-engine/src/handlers.rs#L1-L40)
- [cancel.rs:1-30](file://engine/ai-engine/src/cancel.rs#L1-L30)
- [client.ts:58-75](file://ui/src/protocol/client.ts#L58-L75)

**章节来源**
- [lib.rs:1-47](file://engine/ai-engine/src/lib.rs#L1-L47)
- [handlers.rs:1-40](file://engine/ai-engine/src/handlers.rs#L1-L40)

## 性能考量

| 方面 | 实现方式 | 权衡 |
|---:|---|---|
| 出站队列上限 | `OUTBOUND_CAPACITY = 128` 条消息 | 内存上界可控；单条大小由 `max_delta_batch_rows` 控制 |
| 背压粒度 | `BACKPRESSURE_POLL = 100 ms` | 取消响应更快，代价是每个轮询一次 watch 检查 |
| pump 轮询粒度 | `POLL_INTERVAL = 150 ms` | 在无通知时避免 busy loop，同时限制取消发现延迟 |
| 背压告警去重 | `logged` AtomicBool | 减少长时间停滞下的日志噪音 |
| 串行链 | 后一项 await 前一项的 `JoinHandle` | 保证 golden/回放测试所需的确定性输出顺序 |
| 取消开销 | `AtomicBool` 的 SeqCst 存储与加载 | 比带锁结构更轻量，满足高频检查需求 |
| panic 隔离 | `std::panic::AssertUnwindSafe` | 防止单个 handler panic 阻断后续请求链 |
| 进程退出保护 | 2s 等待请求链，5s 等待 writer | 不掩盖 pump 未退出的回归用例 |

需要特别注意的是：**串行链是输出确定性的基础，也是 `$/cancel` 能被快速反映到 UI 的前提**。如果未来引入多线程 handler，需要同步放宽 `cancel_flag` 的消费契约，并在 `cancelMethods` 中同步更新。

[本节为通用指导，不直接分析具体源码行]

## 故障排查指南

### 常见现象对照表

| 现象 | 优先检查位置 |
|---:|---|
| `$ / cancel {id}` 无命中 | `CancelRegistry::cancel_request` 返回值及 `server.rs` 中 `log::info` 行 |
| `$ / cancel {sessionId}` 无命中 | `CancelRegistry::cancel_session` 返回值；确认 `dir/open` 是否真的调用了 `bind_session_flag` |
| 引擎进程卡在 EOF 后 | `shutdown.fire()` 是否被触发；`writer_task` 是否收到关闭信号 |
| 用户看不到 scan 错误 | 检查 `drain` 中 `scan_issues` 的填充；观察 `dir/delta.scan_errors` |
| 界面显示 Unknown 但没有原因 | 检查 VFS 读取路径与权限，结合 `--record` 中 out 侧消息 |
| 长耗时请求超时后仍未取消 | 检查 `client.ts` 的 `canCancelRequest` 与 `cancelMethods` 数组 |
| 请求永不回复 | 检查 `process_request` 的 join error 分支是否转成了 `-32603` |

### 最小复现建议

1. 使用 `--record rec.ndjson` 启动引擎，确保录制开启。
2. 先用 `initialize` 打印 `cancelMethods`。
3. 发送一个带 `lazyScan=true` 的 `dir/open`。
4. 在 response 到达前发送 `$ / cancel {id}`，随后验证 `Cancelled` 阶段通知。
5. 在 response 到达后发送 `$ / cancel {sessionId}`，验证后台 pump 退出。
6. 发送 `session/close`，检查 `sessions` 注册表变为空。
7. 关闭 stdin，观察 `cancel_all_dir_sessions` 日志与进程是否按期退出。

**章节来源**
- [server.rs:200-450](file://engine/ai-engine/src/server.rs#L200-L450)
- [server.rs:620-720](file://engine/ai-engine/src/server.rs#L620-L720)
- [cancel.rs:150-193](file://engine/ai-engine/src/cancel.rs#L150-L193)
- [pump.rs:60-133](file://engine/ai-engine/src/pump.rs#L60-L133)
- [outbound.rs:1-120](file://engine/ai-engine/src/outbound.rs#L1-L120)

## 结论

`$ / cancel` 在 `engine/ai-engine` 中是一套分层协作的取消体系：

- **入站层面**，通知分支在 JSON 解析后立即处理，只放行格式合法的 `$ / cancel`，并按 `id` 或 `sessionId` 匹配目标；
- **注册层面**，`CancelRegistry` 的请求级与会话级两层索引共享同一个 `Arc<AtomicBool>`，使 `dir/open` 应答前后的取消语义连贯；
- **执行层面**，只有 `dir/open`、`dir/execute`、`dir/merge/scan`、`dir/merge/execute` 等白名单方法才消费请求级 `CancelFlag`，其余方法被显式忽略；
- **生命周期层面**，会话状态由 `DirSessionData`、`DirMergeSessionData`、`cancel_key()` 注册表以及 pump 的运行状态共同表达；
- **关闭层面**，`session/close` 与 EOF 收尾均做了幂等处理，并通过 `BACKPRESSURE_POLL` 与 `POLL_INTERVAL` 保证长期运行的稳定性；
- **体验层面**，客户端按 `cancelMethods` 与 `sessionCancel` 门控取消行为，引擎则以 100–150 ms 粒度反馈取消状态，配合有界出站队列避免内存无界增长。

如需验证某个具体分支行为，最直接的方式是结合 `--record <path>` 与对应的单元测试路径进行比对。