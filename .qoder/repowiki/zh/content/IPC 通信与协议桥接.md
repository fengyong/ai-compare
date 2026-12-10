# IPC 通信与协议桥接

<cite>
**本文档引用的文件**
- [jsonrpc.ts](file://ui/src/protocol/jsonrpc.ts)
- [transport.ts](file://ui/src/protocol/transport.ts)
- [client.ts](file://ui/src/protocol/client.ts)
- [editParams.ts](file://ui/src/protocol/editParams.ts)
- [types.ts](file://ui/src/protocol/types.ts)
- [engineProcess.ts](file://ui/src/ipc/engineProcess.ts)
- [reconnect.ts](file://ui/src/ipc/reconnect.ts)
- [sessionResync.ts](file://ui/src/ipc/sessionResync.ts)
- [mockTransport.ts](file://ui/src/ipc/mockTransport.ts)
- [tauriTransport.ts](file://ui/src/ipc/tauriTransport.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [组件详细分析](#组件详细分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 简介
本仓库的 UI 层通过一条自研的 JSON-RPC over NDJSON 协议与独立的 Rust 引擎进程通信。`ui/src/protocol` 实现传输抽象、消息编解码、请求/应答关联以及客户端封装；`ui/src/ipc` 则把具体传输（Tauri stdio 管道或内置 Mock）接入 `RpcClient`，并对外暴露统一的引擎连接入口、会话跟踪、断线重连与会话恢复能力。本文档系统说明这些模块的职责边界、数据流、典型调用序列与常见问题排查方式。

## 项目结构
UI 侧与引擎相关代码按"协议语义"与"宿主适配"两层组织：

```mermaid
graph TB
    subgraph "协议语义层 ui/src/protocol"
        TRANSPORT["transport.ts<br/>Transport 接口"]
        JSONRPC["jsonrpc.ts<br/>NDJSON 编解码 / LineBuffer"]
        CLIENT["client.ts<br/>RpcClient 协议语义层"]
        EDITS["editParams.ts<br/>编辑参数构造"]
        TYPES["types.ts<br/>全局类型出口"]
    end

    subgraph "宿主适配层 ui/src/ipc"
        TAURI["tauriTransport.ts<br/>TauriEngineTransport"]
        MOCK["mockTransport.ts<br/>MockTransport"]
        PROC["engineProcess.ts<br/>engine 单例 / P0 方法封装"]
        RECON["reconnect.ts<br/>ReconnectPolicy"]
        RESYNC["sessionResync.ts<br/>resyncSessions"]
    end

    subgraph "外部"
        ENGINE["ai-engine 进程（Rust）"]
        TAURI_RUST["src-tauri/lib.rs<br/>spawn / invoke / event"]
    end

    TYPES --> CLIENT
    EDITS --> PROC
    TRANSPORT --> CLIENT
    TRANSPORT --> TAURI
    TRANSPORT --> MOCK
    JSONRPC --> CLIENT
    TAURI --> PROC
    MOCK --> PROC
    PROC --> RECON
    PROC --> RESYNC
    TAURI --- TAURI_RUST
    TAURI --- ENGINE
    PROC --- ENGINE
```

**图示来源**
- [transport.ts:1-21](file://ui/src/protocol/transport.ts#L1-L21)
- [jsonrpc.ts:1-80](file://ui/src/protocol/jsonrpc.ts#L1-L80)
- [client.ts:1-200](file://ui/src/protocol/client.ts#L1-L200)
- [tauriTransport.ts:1-94](file://ui/src/ipc/tauriTransport.ts#L1-L94)
- [mockTransport.ts:1-51](file://ui/src/ipc/mockTransport.ts#L1-L51)
- [engineProcess.ts:1-200](file://ui/src/ipc/engineProcess.ts#L1-L200)
- [reconnect.ts:1-119](file://ui/src/ipc/reconnect.ts#L1-L119)
- [sessionResync.ts:1-48](file://ui/src/ipc/sessionResync.ts#L1-L48)
- [editParams.ts:1-21](file://ui/src/protocol/editParams.ts#L1-L21)
- [types.ts:1-200](file://ui/src/protocol/types.ts#L1-L200)

## 核心组件
- **Transport 抽象**：统一定义 `start` / `send` / `onMessage` / `onClose` / `stop` 五法，屏蔽 stdio 与 Tauri invoke 的差异。
- **TauriEngineTransport**：基于 `@tauri-apps/api/core` 的 `invoke` 与事件通道，实现 stdio 透传。
- **JsonRpc 编解码**：提供 JSON-RPC 消息模型、`encodeMessage` 行序列化、以及可抵抗任意字符切分的 `LineBuffer`。
- **RpcClient**：负责 initialize 握手、请求 ID 自增、超时与 $/cancel 取消、通知分发与写队列串行化。
- **editParams.ts**：集中构造 `textEdit` 的参数对象，显式处理两侧 EOF 标记。
- **engineProcess.ts**：引擎连接单例、能力协商、会话 ID 生成、按会话订阅 delta，并串联重连与重同步。
- **reconnect.ts**：以状态机形式管理断线自动重启与横幅阶段切换。
- **sessionResync.ts**：遍历已跟踪会话逐一尝试 session/resync，失败则降级为全量重放并登记新句柄。
- **mockTransport.ts**：与 `MockEngine` 组成进程内伪 stdio，用于浏览器 dev 与缺失引擎时的降级。
- **types.ts**：集中 re-export 由 `cargo test -p ai-protocol` 生成的所有协议类型，作为引擎与 UI 的唯一权威口径。

**本节来源**
- [transport.ts:1-21](file://ui/src/protocol/transport.ts#L1-L21)
- [jsonrpc.ts:1-80](file://ui/src/protocol/jsonrpc.ts#L1-L80)
- [client.ts:1-200](file://ui/src/protocol/client.ts#L1-L200)
- [types.ts:1-200](file://ui/src/protocol/types.ts#L1-L200)

## 架构总览
下图展示从视图到引擎的一次典型交互路径，覆盖建立连接、发送 dir/text 请求、接收 progress 推送与错误处理。

```mermaid
sequenceDiagram
    participant V as "视图层"
    participant EP as "engineProcess.ts"
    participant RC as "RpcClient"
    participant TR as "Transport (Tauri/Mock)"
    participant ENG as "ai-engine 进程"

    V->>EP: getEngineClient()
    EP->>TR: start()
    TR-->>RC: onMessage handler
    TR-->>RC: onClose handler
    EP->>RC: request("initialize", params, timeout)
    RC->>TR: write(JSON-RPC 请求)
    TR->>ENG: 写入 stdin
    ENG-->>TR: engine-stdout 事件
    TR-->>RC: handleLine(响应行)
    RC-->>EP: InitializeResult（握手完成）
    EP-->>V: 连接就绪（能力位已知）

    V->>EP: dir/open(text/delta)
    EP->>RC: request(method, sessionId 参数)
    RC->>TR: send(NDJSON 行)
    TR->>ENG: stdin 写入
    ENG-->>TR: engine-stdout (progress/row/delta)
    TR-->>RC: 分发通知
    RC-->>EP: 回调派发 (delta/progress)

    Note over ENG: 崩溃退出
    ENG-->>TR: engine-exit
    TR-->>RC: handleTransportClose(reason)
    RC-->>EP: transport close -> ReconnectPolicy.onDisconnect()
```

**图示来源**
- [engineProcess.ts:1-200](file://ui/src/ipc/engineProcess.ts#L1-L200)
- [client.ts:1-200](file://ui/src/protocol/client.ts#L1-L200)
- [tauriTransport.ts:1-94](file://ui/src/ipc/tauriTransport.ts#L1-L94)
- [reconnect.ts:1-119](file://ui/src/ipc/reconnect.ts#L1-L119)

## 组件详细分析

### Transport 抽象与 TauriEngineTransport 具体实现
- `Transport` 接口只暴露五个成员：`start`（建立连接）、`send`（按序发送整行 NDJSON）、`onMessage`（注册完整行到达回调）、`onClose`（注册连接关闭回调）、`stop`（幂等关闭）。注释明确写出两种实现——`TauriEngineTransport` 与 `MockTransport`——以及测试中的脚本化 Mock。
- `TauriEngineTransport` 在 `start` 中先注册 `engine-stdout`、`engine-stderr`、`engine-exit` 三个事件监听，再调用 `invoke('engine_start')`，确保首条输出不会被遗漏。`send` 通过链式 Promise 串行执行所有 `invoke('engine_send', { line })`，保证写入顺序与调用顺序严格一致。`stop` 依次反注册监听并调用 `invoke('engine_stop')`；捕获异常以避免进程已死时抛出。

```mermaid
classDiagram
    class Transport {
        <<interface>>
        +start() Promise~void~
        +send(line) void | Promise~void~
        +onMessage(handler) void
        +onClose(handler) void
        +stop() Promise~void~
    }

    class TauriEngineTransport {
        -lineHandler
        -closeHandler
        -unlisteners
        -stopped
        -sendChain
        +start() Promise~void~
        +send(line) void
        +onMessage(handler) void
        +onClose(handler) void
        +stop() Promise~void~
    }

    class MockTransport {
        -lineHandler
        -closeHandler
        -stopped
        +start() Promise~void~
        +send(line) void
        +onMessage(handler) void
        +onClose(handler) void
        +stop() Promise~void~
    }

    Transport <|.. TauriEngineTransport
    Transport <|.. MockTransport
```

**图示来源**
- [transport.ts:1-21](file://ui/src/protocol/transport.ts#L1-L21)
- [tauriTransport.ts:1-94](file://ui/src/ipc/tauriTransport.ts#L1-L94)
- [mockTransport.ts:1-51](file://ui/src/ipc/mockTransport.ts#L1-L51)

**本节来源**
- [transport.ts:1-21](file://ui/src/protocol/transport.ts#L1-L21)
- [tauriTransport.ts:1-94](file://ui/src/ipc/tauriTransport.ts#L1-L94)

### jsonrpc.ts：NDJSON 消息编解码与行缓冲
- 协议帧是 NDJSON：`JSON.stringify` 后每行一条消息，UTF-8 并以 `\n` 分隔。由于 `JSON.stringify` 会转义字符串内的换行，因此序列化结果天然单行、无歧义。
- 消息模型包含 `JsonRpcRequest`（含 id/method/params）、`JsonRpcNotification`（无 id）、`JsonRpcErrorObject`（code/message/data）以及 `JsonRpcResponse`（id/result/error）。
- `encodeMessage` 统一序列化任意消息类型。
- `LineBuffer` 负责把任意切割/粘包的字符块重组为完整行：内部维护一段 `buf`，反复查找 `\n` 切片，剔除末尾 `\r`，跳过空行，返回完整行列表。还提供 `hasPending` 与 `reset` 两个辅助方法。注释强调任何以"字节流/字符块"形态到达的通道都必须经此缓冲，使上层只面对完整行。

```mermaid
flowchart TD
    Start(["push(chunk)"]) --> Append["buf += chunk"]
    Append --> FindNewline{"indexOf('\\n') >= 0 ?"}
    FindNewline -->|否| ReturnEmpty["返回 []"]
    FindNewline -->|是| Slice["line = buf.slice(0, idx)"]
    Slice --> DropCR{"line 以 '\\r' 结尾 ?"}
    DropCR -->|是| StripCR["去掉尾部的 '\\r'"]
    DropCR -->|否| Keep["保留原行"]
    StripCR --> Emit["推进 buf = slice(idx+1) 并收集行"]
    Keep --> Emit
    Emit --> Loop["继续查找下一个 '\\n'"]
    Loop --> FindNewline
```

**图示来源**
- [jsonrpc.ts:1-80](file://ui/src/protocol/jsonrpc.ts#L1-L80)

**本节来源**
- [jsonrpc.ts:1-80](file://ui/src/protocol/jsonrpc.ts#L1-L80)

### editParams.ts：编辑操作参数构造
- 导出 `textEditParams(sessionId, edits, opts)`，构造 `TextEditParams`。
- 关键设计点：左右两侧末行行尾符字段即使"不变"也必须显式传入（默认值为 `null`），这样"不改"和"改成 false"在类型层面无法混淆——调用方漏写即编译失败而非凭默认值猜出意图。
- 该函数被 `engineProcess.ts` 中的 `text/edit` 调用处使用，是 UI 到引擎的协议参数唯一入口之一。

**本节来源**
- [editParams.ts:1-21](file://ui/src/protocol/editParams.ts#L1-L21)

### client.ts：RpcClient 封装后的客户端 API
- `RpcClient` 封装了 JSON-RPC 2.0 的语义，职责包括：initialize 握手、请求/应答关联（自增 id）、超时与基于能力位的 $/cancel、引擎通知分发、串行写队列、对非法行不中断会话。
- 构造函数创建 `ready` Promise 并在内部 `bootstrap` 中依次调用 `transport.start()` → 绑定 `onMessage` / `onClose` → 发起 `request("initialize", ...)`。握手成功后保存 `cancelCapabilities`。
- `request(method, params?, timeoutMs)` 分配自增 id，注册 `setTimeout` 定时 reject，并进入 `pending` Map。超时后会按 `canCancelRequest(method)` 门控决定是否发 `$/cancel` 通知，然后拒绝 Promise。
- `notify` 发送无 id 的通知（如 $/cancel）；`cancelInFlight(method)` 找出 pending 中同名方法的所有 id 并发出取消通知，返回是否真的发出了通知。
- `cancelSession(sessionId)` 用于会话级后台扫描取消，需 `cancel === true` 且 `sessionCancel === true`。
- `on(method, handler)` 支持多订阅者；`close()` 幂等关闭，拒绝全部 pending、清空 handlers 并停止传输层。
- `LOCAL_ERROR.TIMEOUT` 与 `LOCAL_ERROR.CLOSED` 为合成非协议错误码，位于负值区间以避开引擎领域码段。

```mermaid
classDiagram
    class RpcClient {
        -nextId
        -pending Map
        -handlers Map
        -writeQueue Promise
        -closed boolean
        -cancelCapabilities
        +ready Promise
        +request(method, params, timeoutMs) Promise
        +notify(method, params) void
        +cancelInFlight(method) boolean
        +cancelSession(sessionId) boolean
        +on(method, handler) ()
        +close() Promise~void~
        +isClosed() boolean
        -bootstrap() Promise~InitializeResult~
        -canCancelRequest(method) boolean
        -canCancelSession() boolean
        -write(line) void
    }

    class RpcError {
        +code number
        +data unknown
    }

    RpcClient --> RpcError : "抛出"
```

**图示来源**
- [client.ts:1-200](file://ui/src/protocol/client.ts#L1-L200)

**本节来源**
- [client.ts:1-200](file://ui/src/protocol/client.ts#L1-L200)

### engineProcess.ts：引擎子进程的启动、PID 管理与生命周期
- 文件头部 JSDoc 明确模块职责：引擎连接选择（真实引擎 / 演示引擎）、状态广播、按会话的 delta 订阅、以及 P0 方法集的类型化封装。它同时承担优雅降级策略：浏览器 dev 走 mock；Tauri 内 engine_start 失败进入 degraded 并提供构建指引。
- 对外导出状态类型 `EngineStatus`、快照结构 `EngineStateSnapshot`，以及订阅与获取状态的函数 `subscribeEngineState`、`getEngineState`。
- 会话管理：`trackSession` / `untrackSession` / `isSessionTracked` 配合全局 `trackedSessions` Map（sessionId → TrackedSession），供崩溃后重放使用。
- 能力协商：`getEngineCapabilities` 直接读取缓存；`getEngineCapabilitiesReady` 惰性触发连接与 initialize 握手，返回 `EngineCapabilities | null`。JSDoc 特别警告：凡要依据能力位决定协议形状的调用必须先 await 本函数，否则同一句柄的两次打开形状可能不一致导致 411。
- 取消能力：`cancelEngineRequest` 与 `cancelEngineSession` 转发到 `RpcClient`，前者按 `capabilities.cancelMethods` 门控 $/cancel，后者关闭 dir/open 后台扫描。
- 会话寻址：`newSessionId` 统一生成前缀为引擎种类 + 序号 + 随机串的唯一句柄。
- 全局单例 `client` 与 `connectPromise` 保证整个应用生命周期内仅存在一个引擎连接；`setSnapshot` 触发所有订阅者更新。

**本节来源**
- [engineProcess.ts:1-200](file://ui/src/ipc/engineProcess.ts#L1-L200)

### reconnect.ts：断线重连与指数退避策略
- `ReconnectPhase` 描述横幅阶段：`ok` / `reconnecting` / `resyncing` / `degraded` / `failed`。`MAX_AUTO_RESTARTS` 限制崩溃后自动重启次数（等于 1）。
- `ReconnectPolicy` 是一个纯状态机：
  - `onDisconnect`：在 `reconnecting`/`resyncing` 下抖动去重，其他状态重置计数并进入 `reconnecting`。
  - `canAutoRestart` / `beginRestart` 控制每次重启尝试计数。
  - `onConnected`：当处于 `reconnecting`/`degraded`/`failed` 时进入 `resyncing`。
  - `onResynced` 回到 `ok` 并清零计数。
  - `onFailed` 置 `failed` 供用户手动重试。
  - `manualRetry` 清计数重新 `reconnecting`；`settled` 用于演示引擎等终态。
- `isMethodNotFound(err)` 判断恢复请求是否为"引擎未实现"（RPC 错误码 -32601），从而走全量重放降级路径。
- `EngineSessionKind` 枚举 dir/text/merge/merge3/picture/table/hex 六种引擎端会话种类；`TrackedSession` 携带 kind 与 open 参数；`ResyncOutcome` 表示恢复结果（新旧 sessionId、kind、mode）。

```mermaid
stateDiagram-v2
    [*] --> ok
    ok --> reconnecting : "进程退出 / 写入失败"
    reconnecting --> resyncing : "重启 + 握手成功"
    reconnecting --> failed : "重启失败"
    failed --> reconnecting : "手动重试"
    resyncing --> ok : "恢复完成"
    resyncing --> failed : "恢复失败"
    degraded --> resyncing : "握手成功"
    failed --> degraded : "再次失败"
    ok --> degraded : "用户切演示引擎"
    degraded --> ok : "恢复完成"
```

**图示来源**
- [reconnect.ts:1-119](file://ui/src/ipc/reconnect.ts#L1-L119)

**本节来源**
- [reconnect.ts:1-119](file://ui/src/ipc/reconnect.ts#L1-L119)

### sessionResync.ts：会话重新同步流程
- `ResyncIO` 接口抽象了恢复所需的能力：`resync(sessionId)` 抛错视为引擎不支持或会话不存在，进入降级路径；`newSessionId(kind)` 为新句柄；`emit(outcome)` 向上广播恢复结果以便视图 rebindSession。
- `resyncSessions(tracked, io)` 遍历已跟踪会话逐个调用 `io.resync(sessionId)`：成功则 emit 旧/新句柄相同、模式 `resync` 的结果；失败则分配新句柄、注销旧句柄并登记新句柄、emit 模式 `replay` 且新旧句柄不同。
- 该模块被设计为必须覆盖全部 `EngineSessionKind`，否则会残留失效句柄（后续请求全返回 410/411）。

**本节来源**
- [sessionResync.ts:1-48](file://ui/src/ipc/sessionResync.ts#L1-L48)

### mockTransport.ts：测试用假传输
- 与 `MockEngine` 组合构成进程内"伪 stdio"：构造函数通过 `engine.attach` 注册回调，引擎同步处理后经 `sink` 产出应答/通知，再由 `queueMicrotask` 异步投递给客户端，保持与真实 stdio 相同的异步时序假设（请求先入队、应答后到达）。
- `start` 为空实现（无真实建链成本）；`send` 若未停止则排队异步调用 `engine.receive`；`deliver` 同样用 `queueMicrotask` 投递行；`stop` 释放引擎并关闭（携带原因文本 `'演示引擎已关闭'`）。

**本节来源**
- [mockTransport.ts:1-51](file://ui/src/ipc/mockTransport.ts#L1-L51)

### types.ts：全局类型定义
- 作为 ai-compare 协议类型的统一出口：集中 re-export `generated/` 下的全部类型（由 `cargo test -p ai-protocol` 刷新）。文件注释强调这是"引擎 ⇄ UI 的唯一权威口径"。
- 同时承载少量 UI 本地辅助类型，并对每个新增的本地类型给出协议位置引用（docs/03 §2.3 / §4.1 / §4.2）。
- 顶层注释总结了协议要点：所有请求携带 sessionId（客户端分配）、会话带单调递增 rev、取消通过 `$/cancel` + CancellationToken、大内容分页 text/lines。

**本节来源**
- [types.ts:1-200](file://ui/src/protocol/types.ts#L1-L200)

## 依赖关系分析

```mermaid
graph LR
    ENGINE_PROCESS["engineProcess.ts"] --> RECONNECT["reconnect.ts"]
    ENGINE_PROCESS --> SESSION_RESYNC["sessionResync.ts"]
    ENGINE_PROCESS --> TTAURI["tauriTransport.ts"]
    ENGINE_PROCESS --> MOCK_T["mockTransport.ts"]
    TTAURI --> TRANSPORT["transport.ts"]
    MOCK_T --> TRANSPORT
    CLIENT["client.ts"] --> TRANSPORT
    CLIENT --> TYPES["types.ts"]
    EDIT_PARAMS["editParams.ts"] --> TYPES
    JSONRPC["jsonrpc.ts"] --> CLIENT
```

**图示来源**
- [engineProcess.ts:1-200](file://ui/src/ipc/engineProcess.ts#L1-L200)
- [reconnect.ts:1-119](file://ui/src/ipc/reconnect.ts#L1-L119)
- [sessionResync.ts:1-48](file://ui/src/ipc/sessionResync.ts#L1-L48)
- [tauriTransport.ts:1-94](file://ui/src/ipc/tauriTransport.ts#L1-L94)
- [mockTransport.ts:1-51](file://ui/src/ipc/mockTransport.ts#L1-L51)
- [client.ts:1-200](file://ui/src/protocol/client.ts#L1-L200)
- [transport.ts:1-21](file://ui/src/protocol/transport.ts#L1-L21)
- [editParams.ts:1-21](file://ui/src/protocol/editParams.ts#L1-L21)
- [jsonrpc.ts:1-80](file://ui/src/protocol/jsonrpc.ts#L1-L80)
- [types.ts:1-200](file://ui/src/protocol/types.ts#L1-L200)

**本节来源**
- [engineProcess.ts:1-200](file://ui/src/ipc/engineProcess.ts#L1-L200)
- [client.ts:1-200](file://ui/src/protocol/client.ts#L1-L200)

## 性能考量
- **串行写队列**：`TauriEngineTransport.send` 使用链式 Promise 串行调用 `invoke`，避免多写竞争；`RpcClient` 也维护 `writeQueue` 保证序列化。两者结合保证了 NDJSON 行的收发顺序一致性。
- **超时与取消**：`RpcClient.request` 默认 30 秒超时（可配置 `defaultTimeoutMs`），超时后只对引擎声明可取消的方法发 `$/cancel`，避免对无关方法产生副作用。
- **能力位门控**：$ / cancel 的行为受 initialize 返回的 `capabilities.cancelMethods` 精确控制，旧引擎回退到 `cancel` 布尔，不会盲目向任意方法发送取消通知。
- **惰性连接**：引擎连接只在首次 RPC 时惰性建立（`getEngineClient`），避免冷启动开销；能力位在握手完成后才可用，调用方应通过 `getEngineCapabilitiesReady` 等待就绪。
- **行缓冲 O(n)**：`LineBuffer.push` 单次 `indexOf('\n')` 循环逐行切分，整体复杂度与输入长度线性，适合高频心跳/进度流场景。

[本节为通用指导，不涉及具体源码片段分析]

## 故障排查指南

### 连接失败
常见症状与应用表现：
- Tauri 环境启动后引擎二进制缺失（未构建 target/debug/ai-engine），`engine_start` invoke 失败，状态进入 `degraded`，顶部横幅显示构建指引。
- 浏览器 dev 环境无 Tauri，直接降级到 `mock` 模式，状态栏明确标识演示模式。

排查步骤：
1. 确认引擎二进制存在且可读（dev 指向 `../../engine/target/debug/ai-engine`）。
2. 查看 `engine-stderr` 事件是否持续输出诊断日志——`TauriEngineTransport` 会把 stderr 打至控制台，便于定位。
3. 若 `engine-exit` 频繁触发，检查 `ReconnectPolicy` 是否被重复触发进入 `reconnecting` 风暴（其已在 `reconnecting`/`resyncing` 下抖动去重）。
4. 切换到演示引擎验证 UI 逻辑本身是否正确——`MockTransport` 能提供与真实 stdio 一致的异步时序。

**本节来源**
- [engineProcess.ts:1-200](file://ui/src/ipc/engineProcess.ts#L1-L200)
- [reconnect.ts:1-119](file://ui/src/ipc/reconnect.ts#L1-L119)
- [tauriTransport.ts:1-94](file://ui/src/ipc/tauriTransport.ts#L1-L94)
- [mockTransport.ts:1-51](file://ui/src/ipc/mockTransport.ts#L1-L51)

### 消息乱序
NDJSON 行乱序的典型成因与对策：
- **行粘包/拆包**：任何"字节流/字符块"形态的通道可能把一条消息多次送达或把多条粘在一起。所有通道都应统一经过 `LineBuffer` 重组，上层只面对完整行。
- **Tauri 行缓冲冗余**：`TauriEngineTransport` 注释明确指出，Rust 壳侧 BufReader::lines() 已按整行推送并剥掉换行符，此时不应再做额外行缓冲，否则永远凑不出整行导致所有应答被吞（initialize 超时）。
- **写顺序未串行化**：若自定义 Transport 未串行化 `send`，可能出现跨 `invoke` 调用的顺序漂移。请参照 `TauriEngineTransport` 的 `sendChain` 写法。
- **请求 ID 泄漏**：`RpcClient.pending` 以自增 id 为键。若某次请求超时未被清理，下次分配到的 id 仍合法但无人认领，表现为"应答被丢弃"。检查超时定时器是否在 resolve/reject 中被清理。

```mermaid
flowchart TD
    A["收到字符块"] --> B["LineBuffer.push(chunk)"]
    B --> C{"是否有 '\\n' ?"}
    C -->|否| D["累积到 buf，稍后再处理"]
    C -->|是| E["切出完整行并推入结果"]
    E --> F["RpcClient.handleLine 解析"]
    F --> G{"是否有匹配 id ?"}
    G -->|是| H["resolve/reject pending"]
    G -->|否| I["忽略或 onProtocolError 上报"]
```

**图示来源**
- [jsonrpc.ts:1-80](file://ui/src/protocol/jsonrpc.ts#L1-L80)
- [tauriTransport.ts:1-94](file://ui/src/ipc/tauriTransport.ts#L1-L94)
- [client.ts:1-200](file://ui/src/protocol/client.ts#L1-L200)

### 进度推送未生效
- 通知分发依赖 `RpcClient.on(method, handler)` 与引擎侧的通知机制（如 text sections、dir progress）。检查视图是否在启动时正确订阅了对应 method。
- 注意 `TauriEngineTransport` 中对 `engine-stderr` 的处理仅是日志打印，真正的业务数据在 `engine-stdout` 上。
- 若引擎尚未完成 initialize，`RpcClient` 的 `ready` 尚未 resolve，业务请求会被拒绝，需确保在 ready 之后再发送请求。

**本节来源**
- [client.ts:1-200](file://ui/src/protocol/client.ts#L1-L200)
- [tauriTransport.ts:1-94](file://ui/src/ipc/tauriTransport.ts#L1-L94)

## 结论
本项目以 `Transport` 抽象为界，将底层进程/事件细节完全隔离在 `ui/src/ipc` 之下；`ui/src/protocol` 则聚焦于 JSON-RPC over NDJSON 的协议语义（编解码、行缓冲、请求关联、超时与取消、通知分发）。`engineProcess.ts` 作为统一入口串联初始化、会话寻址、能力协商、重连状态机与会话恢复，使视图层无需感知传输细节。针对"连接失败"与"消息乱序"两类常见问题，文档给出了从进程存活、事件链路、行缓冲、写队列串行化到请求 ID 生命周期的一整套排查思路。未来如需迁移到其他宿主框架（如 Electron），只需替换 `Transport` 的具体实现，协议层保持不变。