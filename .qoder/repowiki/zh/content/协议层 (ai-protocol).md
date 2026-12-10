# 协议层 (ai-protocol)

<cite>
**本文引用的文件**   
- [lib.rs](file://engine/ai-protocol/src/lib.rs)
- [types.rs](file://engine/ai-protocol/src/types.rs)
- [error.rs](file://engine/ai-protocol/src/error.rs)
- [safe_int.rs](file://engine/ai-protocol/src/safe_int.rs)
- [option_shape.rs](file://engine/ai-protocol/src/option_shape.rs)
- [ts_export.rs](file://engine/ai-protocol/src/ts_export.rs)
- [Cargo.toml](file://engine/ai-protocol/Cargo.toml)
- [handlers.rs](file://engine/ai-engine/src/handlers.rs)
- [server.rs](file://engine/ai-engine/src/server.rs)
- [replay_test.rs](file://tests/protocol_fixtures/replay_test.rs)
- [jsonrpc.ts](file://ui/src/protocol/jsonrpc.ts)
- [CancelParams.ts](file://ui/src/protocol/generated/CancelParams.ts)
- [RpcErrorObject.ts](file://ui/src/protocol/generated/RpcErrorObject.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖分析](#依赖分析)
7. [性能与体积考量](#性能与体积考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录](#附录)

## 引言

`ai-protocol` 是 `ai-compare` 工程中引擎进程与 UI 进程之间的唯一契约层，其定位可概括为：

| 层级 | 责任边界 | 是否随业务升级 |
| --- | --- | --- |
| JSON-RPC 信封与 NDJSON 行帧 | 解析 `jsonrpc`、`id`、`method`、`params`；序列化请求/应答/通知/错误对象 | 不改名、不重写编解码流程 |
| 方法命名空间与常量 | 维护 `dir/*`、`text/*`、`table/*`、`hex/*`、`picture/*`、`formats/*`、`rules/*`、`report/*`、`session/close`、`$/cancel` 等字符串常量 | 只增不改不删 |
| 参数与结果类型 | 所有 `#[derive(Serialize, Deserialize)]` 即线上负载；由 `ts-rs` 生成 TypeScript DTO | 只加字段，不删已发布字段 |
| 安全整数约束 | JS `number` 的 `2^53−1` 上界校验与路径定位 | 扩展时保持语义不变 |
| 可选参数形状锁 | 把 `serde(default)`、`skip_serializing_if` 与 TS `?` 强制对齐 | 新增字段自动走三道锁检查 |
| 类型导出管线 | 逐类型调用 `TS::export`，同步到 `ui/src/protocol/generated/` | 清单只增 |

工程根文档约定（M23）声明该 crate 不得依赖任何业务 crate：它只包含 serde / serde_json 与可选的 ts-rs。这种隔离使得协议可以独立于引擎实现演进，也允许测试夹具回放纯 JSON 序列。

**章节来源**
- [lib.rs:1-30](file://engine/ai-protocol/src/lib.rs#L1-L30)
- [Cargo.toml:1-17](file://engine/ai-protocol/Cargo.toml#L1-L17)

## 项目结构

```mermaid
graph TB
    subgraph "契约层 ai-protocol"
        L["lib.rs<br/>常量、模块与导出"]
        T["types.rs<br/>RPC 信封 + 领域类型"]
        E["error.rs<br/>标准码与领域错误对象"]
        S["safe_int.rs<br/>JS 安全整数上界"]
        O["option_shape.rs<br/>三态形状静态检查"]
        X["ts_export.rs<br/>逐类型 ts-rs 导出"]
    end

    subgraph "消费方"
        H["ai-engine handlers.rs<br/>dispatch 分发 + initialize/shutdown"]
        SR["ai-engine server.rs<br/>stdio 读循环、出站队列、录制"]
        UI["ui jsonrpc.ts<br/>NDJSON 行缓冲 + encodeMessage"]
        GEN["ui/src/protocol/generated/*.ts<br/>ts-rs 生成的 DTO"]
        RF["tests replay_test.rs<br/--record 录制 + 回放比对"]
    end

    L --> T
    L --> E
    L --> X
    T --> GEN
    X --> GEN
    E --> GEN
    H --> L
    H --> T
    SR --> H
    SR --> T
    UI --> GEN
    RF --> SR
    RF --> UI
```

**图源**
- [lib.rs:24-40](file://engine/ai-protocol/src/lib.rs#L24-L40)
- [ts_export.rs:20-40](file://engine/ai-protocol/src/ts_export.rs#L20-L40)
- [handlers.rs:86-120](file://engine/ai-engine/src/handlers.rs#L86-L120)
- [server.rs:650-720](file://engine/ai-engine/src/server.rs#L650-L720)
- [jsonrpc.ts:1-35](file://ui/src/protocol/jsonrpc.ts#L1-L35)
- [replay_test.rs:1-60](file://tests/protocol_fixtures/replay_test.rs#L1-L60)

**章节来源**
- [lib.rs:1-40](file://engine/ai-protocol/src/lib.rs#L1-L40)
- [types.rs:1-15](file://engine/ai-protocol/src/types.rs#L1-L15)

## 核心组件

### NDJSON JSON-RPC 帧格式

引擎侧通过 tokio 的异步 BufReader 逐行读取 `stdin`，UI 侧使用 `LineBuffer.push` 重组可能被任意切分的字符块；两端都以 `\n` 作为消息边界，并用空行跳过。UTF-8 文本被假定在线传输，`encodeMessage` 仅做 `JSON.stringify`，不再附加长度前缀或分隔标记。

信封分四类：

| 方向 | 必需字段 | `params` | `id` | `result` / `error` |
| --- | --- | --- | --- | --- |
| UI → 引擎请求 | `jsonrpc = "2.0"`、`id`、`method` | 有则必须提供符合方法的强类型载荷 | number、string 或 null | 不应出现 |
| UI → 引擎通知 | `jsonrpc = "2.0"`、`method` | 有则提供 | 无 | 不应出现 |
| 引擎 → UI 应答 | `jsonrpc = "2.0"`、`id` | 无 | 与请求 id 精确相同 | `result` 或 `error` 二选一 |
| 引擎 → UI 通知 | `jsonrpc = "2.0"`、`method` | `undefined` 不可用，要求非空 Value | 无 | 无 |

`RequestId` 支持三种形态：`number`、`string`、`null`。`null` 表示“引擎无法确定请求 id”，例如信封 JSON 解析失败；此前版本没有这一分支时，会把无效信封回复为 `id = 0` 的错误，与真实 id 为 0 的请求发生冲突。构造 `RpcResponse` 时统一采用 `success(id, result)` 与 `failure(id, error)` 工厂，避免手工拼出违反 `result`/`error` 互斥的负载。

**章节来源**
- [types.rs:25-140](file://engine/ai-protocol/src/types.rs#L25-L140)
- [jsonrpc.ts:25-80](file://ui/src/protocol/jsonrpc.ts#L25-L80)

### 方法命名空间与常量

`lib.rs` 中的 `method` 模块集中声明全部方法名字符串。注释明确指出这些常量属于「只增不改」范围：旧客户端按名称匹配，修改已有值会同时破坏向前兼容。新方法需要新增 `const`、在 `handlers::dispatch` 增加分支、在 `ts_export` 导出清单增加 DTO，并在必要时补进 `CANCELLABLE_METHODS`。

现有方法可按领域划分如下：

| 命名空间 | 方法 | 语义 |
| --- | --- | --- |
| 握手 | `initialize` | 协商协议主版本、能力位与取消集合；仅首次有效 |
| 会话 | `session/close` | 关闭并释放对应会话模型 |
| 目录 | `dir/open`、`dir/expand`、`dir/filter`、`dir/align`、`dir/operate`、`dir/compareContent`、`dir/progress`、`dir/execute`、`dir/mergeScan`、`dir/mergePlan`、`dir/mergeExecute` | 目录浏览、手动对齐、操作计划与执行、内容比较、三向合并扫描 |
| 文本 | `text/open`、`text/sections`、`text/lines`、`text/inlineDiff`、`text/edit`、`text/save` | 两文件 diff、分页取行、行内差异、编辑增量重 diff、落盘保存 |
| 三向合并 | `text/merge3/open`、`text/merge3/sections`、`text/merge3/decide`、`text/merge3/output`、`text/merge3/save` | 块决策流式交互与输出合并 |
| 表格 | `table/open`、`table/sections` | 表格 diff 与分批行数据 |
| 十六进制 | `hex/open`、`hex/bytes` | 字节级差异与会话视图 |
| 图片 | `picture/open` | 像素级比较 |
| 补丁 | `text/patch/apply` | 输入补丁文本与目标规格到结果报告 |
| 格式 | `formats/list`、`formats/save`、`formats/load` | 会话期内置 + 自定义格式注册表 |
| 规则 | `rules/get`、`rules/set` | global/kind/session 三层规则读写 |
| 报告 | `report/generate` | 从会话快照生成 HTML/Patch/Summary/List 等 |
| 取消 | `$ /cancel` | 取消在途请求或后台会话任务 |

**章节来源**
- [lib.rs:41-120](file://engine/ai-protocol/src/lib.rs#L41-L120)

### 常量与协议版本

| 名称 | 值 | 用途 |
| --- | --- | --- |
| `PROTOCOL_VERSION` | `"1.0"` | `initialize.result.protocolVersion`；仅破坏性变更才升主版本 |
| `JSONRPC_VERSION` | `"2.0"` | 所有信封的 `jsonrpc` 字面量 |
| `method::CANCEL` | `"$/cancel"` | LSP 风格取消通知 |
| `method::CANCELLABLE_METHODS` | `[dir/open, dir/execute, dir/mergeScan, dir/mergeExecute]` | 真正消费 `CancelFlag` 的方法集合 |

`initialize` 的兼容性检查只取协议版本号第一个段作主版本：客户端 `1.0` 与服务器 `1.0` 成功；若客户端报 `0.x`、`2.x` 或不构成数字，返回 `-32602 Invalid params`，拒绝继续握手，避免让不同主版本的类型定义进入同一生命周期。

**章节来源**
- [lib.rs:32-39](file://engine/ai-protocol/src/lib.rs#L32-L39)
- [handlers.rs:121-170](file://engine/ai-engine/src/handlers.rs#L121-L170)

### 能力位与取消白名单

`initialize` 响应附带 `EngineCapabilities`，除 `dir_compare`、`text_compare`、`inline_diff` 等布尔标志外，还包含 `cancelMethods`。关键行为变化是：`capabilities.cancel = true` 不再表示「任何方法都能取消」，而是配合 `cancelMethods` 列表使用。

`method::is_cancellable(method)` 和 `CANCELLABLE_METHODS` 共同构成单向断言：只有这四项在引擎运行循环里真正读取取消旗标。因此 `text/open`、长 diff、`report/generate`、`picture/open` 即使收到 `$ /cancel` 也不再视为已取消，UI 必须根据 `cancelMethods` 门控按钮状态，避免发出永远不会生效的通知。

**章节来源**
- [lib.rs:110-128](file://engine/ai-protocol/src/lib.rs#L110-L128)
- [handlers.rs:170-220](file://engine/ai-engine/src/handlers.rs#L170-L220)

## 架构总览

```mermaid
sequenceDiagram
    participant U as "ui jsonrpc.ts"
    participant TR as "ui Transport"
    participant SD as "stdio server.rs 读循环"
    participant DP as "handlers.dispatch"
    participant HA as "具体 method handler"
    participant OT as "outbound 出站队列"
    participant REC as "--record 录制器"

    U->>TR: encodeMessage(request)
    TR->>SD: "\\n" 分割后的 NDJSON 行
    SD->>SD: 校验 jsonrpc == "2.0"<br/>按 id 建等待句柄
    SD->>DP: dispatch(method, params)
    alt method == "initialize"
        DP->>HA: initialize(params)
        HA->>HA: 对比 protocol_version 主版本
        HA-->>DP: InitializeResult
    else 普通方法
        DP->>HA: handler(params, ctx, cancel, out)
        HA-->>DP: Handled
    end
    DP-->>OT: Response 或 WithNotifications
    OT->>REC: 写 stdout / 录制
    OT->>U: RpcResponse / Notification
    U->>TR: "$/cancel" notification
    TR->>SD: 取消通知
    SD->>DP: 将 CancelFlag 注入可取消方法
```

**图源**
- [handlers.rs:86-120](file://engine/ai-engine/src/handlers.rs#L86-L120)
- [handlers.rs:121-180](file://engine/ai-engine/src/handlers.rs#L121-L180)
- [server.rs:1-30](file://engine/ai-engine/src/server.rs#L1-L30)
- [replay_test.rs:60-120](file://tests/protocol_fixtures/replay_test.rs#L60-L120)
- [jsonrpc.ts:25-80](file://ui/src/protocol/jsonrpc.ts#L25-L80)

## 详细组件分析

### 初始化与关机握手

`initialize` 处理三步：解析 `InitializeParams`、校验 `protocol_version.major`、组装 `InitializeResult`。校验失败统一返回 `-32602 Invalid params`，不会留下中间状态。`shutdown` 在 LSP 语义下表示优雅退出：接收后才终止事件循环，使仍在出站队列的消息有序落地。

```mermaid
flowchart TD
    Start(["收到 method = initialize"]) --> HasParams{"params 是否存在"}
    HasParams -->|否| P1["返回 -32602<br/>缺少 params"]
    HasParams -->|是| Parse["反序列化为 InitializeParams"]
    Parse --> Valid{"major 是有效 u32？"}
    Valid -->|否| P2["返回 -32602<br/>协议版本非法"]
    Valid -->|是| Compare{"与 PROTOCOL_VERSION 主版本相等？"}
    Compare -->|否| P3["返回 -32602<br/>协议版本不兼容"]
    Compare -->|是| Result["构造 InitializeResult<br/>protocolVersion + capabilities<br/>+ cancelMethods"]
    Result --> Done(["握手完成"])
```

**图源**
- [handlers.rs:121-170](file://engine/ai-engine/src/handlers.rs#L121-L170)
- [lib.rs:32-39](file://engine/ai-protocol/src/lib.rs#L32-L39)

**章节来源**
- [handlers.rs:121-180](file://engine/ai-engine/src/handlers.rs#L121-L180)
- [types.rs:25-45](file://engine/ai-protocol/src/types.rs#L25-L45)

### $/cancel 取消机制

取消是一个**通知**而非请求，因此没有 `id`，但携带 `{ id?: RequestId, sessionId?: string }` 形参：

| 字段 | 含义 | 生效时机 |
| --- | --- | --- |
| `id` | 原请求 id | 对应 handler 尚未返回时可打断底层扫描或长运算 |
| `sessionId` | 已建立会话 id | 对 `dir/open` 建立的会话后台 pump 有效，即使原请求已结束 |
| 二者缺省 | 无效取消 | 服务端丢弃，不影响其他请求 |

R3-22 把过去过度承诺的全局 `cancel = true` 收紧为白名单：仅在 `dir/open`、`dir/execute`、`dir/mergeScan`、`dir/mergeExecute` 四个 handler 分支中把 `CancelFlag` 向下传递，并由 `CancelRegistry` 记录 id 或 session。

```mermaid
stateDiagram-v2
    [*] --> 收到取消通知
    收到取消通知 --> 解析参数 : id / sessionId 存在
    收到取消通知 --> 丢弃通知 : 两者均缺失
    解析参数 --> 查找注册表 : 根据 id 或 sessionId
    查找注册表 --> 置位 CancelFlag : 命中
    查找注册表 --> 忽略 : 未命中
    置位 CancelFlag --> 方法继续执行 : 每轮循环检测
    方法继续执行 --> 正常结束 : 未被取消
    方法继续执行 --> 停止计算 : 检测到取消
    停止计算 --> 返回 -32800 : 已注册的可取消方法
```

**图源**
- [CancelParams.ts:1-14](file://ui/src/protocol/generated/CancelParams.ts#L1-L14)
- [lib.rs:110-128](file://engine/ai-protocol/src/lib.rs#L110-L128)
- [handlers.rs:86-115](file://engine/ai-engine/src/handlers.rs#L86-L115)

**章节来源**
- [CancelParams.ts:1-14](file://ui/src/protocol/generated/CancelParams.ts#L1-L14)
- [lib.rs:105-130](file://engine/ai-protocol/src/lib.rs#L105-L130)

### CANCELLABLE_METHODS 与 dispatch 一致性

引擎侧存在两条断言链：

1. `method::CANCELLABLE_METHODS` 声明哪几个方法理论上可取消；
2. `handlers::dispatch` 实际向哪些 handler 传入了 `cancel` 引用。

如果只改其一，长期会形成「UI 发取消但服务端永远不响应」或「API 声称可取消却只是空操作」的隐错。当前 `dispatch` 中显式传入 `cancel` 的方法是 `dir/open`、`dir/execute`、`dir/mergeScan` 与 `dir/mergeExecute`，与白名单严格一致。未来新增长时间运行的方法时，需同时更新常量、dispatch 分支、handler 签名以及 UI 的 `cancelMethods` 展示。

```mermaid
flowchart LR
    ML["method::CANCELLABLE_METHODS"] --> CI["is_cancellable 查询"]
    CI --> UI["UI 按 cancelMethods 门控"]
    DL["handlers::dispatch"] --> WG["向 handler 传入 cancel 引用"]
    WG --> HC["各 handler 消费 CancelFlag"]
    HC --> RC["-32800 已取消应答"]
    LG["回归测试锁定<br/>dispatch_cancel_methods_are_wired"] --> ML
    LG --> DL
```

**图源**
- [lib.rs:105-128](file://engine/ai-protocol/src/lib.rs#L105-L128)
- [handlers.rs:86-120](file://engine/ai-engine/src/handlers.rs#L86-L120)

**章节来源**
- [lib.rs:105-128](file://engine/ai-protocol/src/lib.rs#L105-L128)
- [handlers.rs:86-120](file://engine/ai-engine/src/handlers.rs#L86-L120)

### 错误对象结构与错误码

```mermaid
classDiagram
    class RpcErrorObject {
        +i64 code
        +String message
        +Option~Value~ data
    }

    class codes {
        +PARSE_ERROR = -32700
        +INVALID_REQUEST = -32600
        +METHOD_NOT_FOUND = -32601
        +INVALID_PARAMS = -32602
        +INTERNAL_ERROR = -32603
        +REQUEST_CANCELLED = -32800
        +REV_CONFLICT = 409
        +SESSION_NOT_FOUND = 410
        +SESSION_EXISTS = 411
        +PATH_NOT_FOUND = 412
        +INVALID_ENCODING = 413
    }

    class error_object {
        +make(code, message) RpcErrorObject
    }

    class error_object_with_data {
        +make(code, message, data) RpcErrorObject
    }

    error_object --> RpcErrorObject : "创建"
    error_object_with_data --> RpcErrorObject : "创建"
    RpcErrorObject ..> codes : "引用取值"
```

**图源**
- [error.rs:1-96](file://engine/ai-protocol/src/error.rs#L1-L96)

错误区分为两段：

| 区间 | 归属 | 用途 |
| --- | --- | --- |
| `-32700` 至 `-32603` | JSON-RPC 2.0 保留 | 解析失败、非法请求、未知方法、非法参数、内部错误 |
| `-32800` | LSP 约定 | 已成功投递且确认为 `$ /cancel` 的目标请求 |
| `409` | 领域错误 | 会话模型乐观并发失败，应触发 state/resync |
| `410` | 领域错误 | 会话不存在 |
| `411` | 领域错误 | 同名会话已被占用 |
| `412` | 领域错误 | 路径不可访问 |
| `413` | 领域错误 | 非 UTF-8/UTF-8-BOM 文本 |

`data` 字段使用 `skip_serializing_if = Option::is_none`，因此当无附加信息时，线路上完全不含 `data` 键。UI 侧生成的 `RpcErrorObject` 仍把 `data` 暴露为 optional，方便前端把 `(code, data)` 转成用户本地化消息。CLI 退出码语义不在本模块维护，由 `aic` 层把 RPC 结果映射为 `0 成功 / 1 差异 / 2 错误`。

**章节来源**
- [error.rs:1-96](file://engine/ai-protocol/src/error.rs#L1-L96)
- [RpcErrorObject.ts:1-14](file://ui/src/protocol/generated/RpcErrorObject.ts#L1-L14)

### safe_int.rs 整型安全边界

JSON 的 `number` 在线上传输的是双精度浮点。JavaScript 能无损表示的最大整数是 `MAX_SAFE_INTEGER = 2^53 − 1`。超过该值的 `u64`/`i64` 经 `JSON.parse` 静默舍入，既不抛异常也不提示，因此协议要求：

1. 所有 `types.rs` 字段上的 `#[cfg_attr(ts, ts(type = "number"))]` 都满足上限；
2. 入站 JSON 若含超出范围的值，通过 `find_unsafe_integer` 递归定位完整路径并返回 `-32602`；
3. 未来确实需要传输大整数时，改用字符串类型并递增协议主版本。

检验覆盖三类数值形态：直接 `u64`/`i64`、可能写成 `N.0` 形式的 `f64`，以及数组、对象中的任意嵌套层级。普通小数如相似度百分比不做整数截断判断。

**章节来源**
- [safe_int.rs:1-112](file://engine/ai-protocol/src/safe_int.rs#L1-L112)

### option_shape.rs 可选参数形状

该模块解决一个最容易引发「类型撒谎」的问题：Rust 字段能否省略、TS 字段带不带 `?`、线路上键是否出现，三者并不天然一致。模块定义了三种合法形状：

| Rust 注解 | 线路上 | 生成 TS |
| --- | --- | --- |
| `Option<T>`，默认 `skip_serializing_if = Option::is_none` | 值为 `None` 时键不出现 | `field?: T` |
| `Option<T>`，不带 skip | 键总是存在 | `field: T \| null` |
| 普通字段，`default` + `skip_serializing_if(...)` | 零值时键不出现 | `field?: T` |

ts-rs 从 10 升级到 12 后，可从 `serde` 属性推导可选性，使“省略条件”成为单一事实源。模块还额外禁止「只 skip 不 default」的组合，因为那是序列化可省略、反序列化必填的不对称形状。

三条保护锁分别是：源码级 `Option<Optionality>` 断言、生成物级逐字段对账 `ui/src/protocol/generated/*.ts`，以及运行时三态选项与零值省略往返测试。

**章节来源**
- [option_shape.rs:1-90](file://engine/ai-protocol/src/option_shape.rs#L1-L90)

### ts_export.rs TypeScript 导出管线

导出不是自动扫描整个包，而是显式列举每个实现 `ts_rs::TS` 的类型，逐一调用 `TS::export(&cfg)`。原因有三：

- 避免 ts-rs 隐藏测试的执行顺序影响生成；
- 通过先清空 `bindings/` scratch 目录，发现新增的 `#[ts(export)]` 类型但没有列入清单；
- 保证 TypeScript DTO 的生成顺序稳定，便于人工 review 漂移。

生成的 `.ts` 文件被复制到仓库根 `ui/src/protocol/generated/`，由 UI 消费；测试再比对 clean tree 是否与复制产物一致，防止只改了 Rust 代码却忘了提交生成文件。

```mermaid
flowchart TD
    RUST["types.rs + error.rs<br/>#[derive(ts_rs::TS))]"] --> LIST["ts_export::export_all_to_ui"]
    LIST --> SCRATCH["写入 crates/ai-protocol/bindings/<br/>清理上次残留"]
    SCRATCH --> COPY["拷贝 *.ts 到 ui/src/protocol/generated"]
    COPY --> CHECK["generated_bindings_match_ui"]
    LIST --> REGEN["cargo test --ignored regenerate_ui_bindings"]
    SHAP["option_shape 三类形状锁"] --> LIST
```

**图源**
- [ts_export.rs:1-40](file://engine/ai-protocol/src/ts_export.rs#L1-L40)
- [ts_export.rs:40-200](file://engine/ai-protocol/src/ts_export.rs#L40-L200)
- [lib.rs:130-138](file://engine/ai-protocol/src/lib.rs#L130-L138)

**章节来源**
- [ts_export.rs:1-200](file://engine/ai-protocol/src/ts_export.rs#L1-L200)

## 依赖分析

```mermaid
graph LR
    SERDE["serde + serde_json"] --> T["types.rs"]
    SERDE --> E["error.rs"]
    TS["ts-rs (可选)"] --> TE["ts_export.rs"]
    TS --> T
    L["lib.rs"] --> T
    L --> E
    L --> TE
    E2["engine handlers.rs"] --> L
    S["engine server.rs"] --> L
    U["ui jsonrpc.ts"] --> G["ui .../generated/*.ts"]
    G --> T
    T --> G
```

**图源**
- [Cargo.toml:1-17](file://engine/ai-protocol/Cargo.toml#L1-L17)
- [lib.rs:24-40](file://engine/ai-protocol/src/lib.rs#L24-L40)
- [ts_export.rs:1-40](file://engine/ai-protocol/src/ts_export.rs#L1-L40)

`ai-protocol` 对外只暴露 `error`、`safe_int`、`types` 及可选的 `ts_export`；`option_shape` 标记为 `#[cfg(test)]`，不参与生产二进制。Feature 开关说明：

| Feature | 默认 | 效果 |
| --- | --- | --- |
| `ts` | 是 | 启用 ts-rs 依赖，打开 `ts` feature 后 `lib.rs` 重新导出 `export_all_to_ui` |
| 其他 | 否 | 不产生 TS 生成依赖 |

`Cargo.toml` 的 description 明确标注 M23，与 lib.rs 顶层注释保持一致，便于 cargo doc 或依赖审计快速确认契约版本。

**章节来源**
- [Cargo.toml:1-17](file://engine/ai-protocol/Cargo.toml#L1-L17)
- [lib.rs:24-40](file://engine/ai-protocol/src/lib.rs#L24-L40)

## 性能与体积考量

协议层本身只持有 serde 描述、方法常量与 DTO 定义，不涉及 I/O；真正影响性能的是：

1. **NDJSON 行缓冲**。`LineBuffer` 用 `indexOf('\n')` 线性扫描累积缓冲，单次 `push` 最多遍历一次缓冲区；对于 WebSocket 或未来通道，应在调用处控制 chunk 大小。
2. **`find_unsafe_integer` 全树递归**。它在每次入站参数校验时扫描整个 Value 树，代价与对象深度、子节点数量线性相关；适用于参数载荷，不应随意移植到大规模 diff 结果上。
3. **ts-rs 生成规模**。当前 `ts_export` 列出数百个类型，编译期 `TS::export` 调用会增加 build time。可通过 cargo target 或仅测试启用减少开发体验损耗。
4. **`withNotifications` 与 `WithDeferredPump`** 的 `Handled` 组合体使 handler 返回值变重，但保证了 response 先于同一请求的通知发送；`pump` 的 rev 单调语义放宽了跨请求异步推送的顺序。

**章节来源**
- [jsonrpc.ts:46-80](file://ui/src/protocol/jsonrpc.ts#L46-L80)
- [safe_int.rs:40-95](file://engine/ai-protocol/src/safe_int.rs#L40-L95)
- [handlers.rs:65-100](file://engine/ai-engine/src/handlers.rs#L65-L100)

## 故障排查指南

| 现象 | 可能位置 | 排查方式 |
| --- | --- | --- |
| `jsonrpc` 不是 `"2.0"` 的负载被拒绝 | `server.rs` 读循环 | 打印首个未识别行的原始字节；检查 `jsonrpc.ts` 是否在浏览器环境被压缩或改写 |
| `id` 为 null 时报错或撞号 | `RequestId` 枚举 | 查看 `cancel_key()` 分支，确认 null id 是否被正确登记为 `n:null` |
| 收到 `-32700` | JSON 解析失败 | 检查录制文件首行是否为合法 NDJSON，关注多字节 UTF-8 被截断 |
| 收到 `-32601` | `dispatch` 末兜底 | 对照 `lib.rs` 的 `method::*` 常量，确认 UI 发出的方法名未手写漂移 |
| 收到 `-32602` | `initialize`、参数校验 | 先查 `protocol_version` 主版本，再查 `options` 形状与 `MAX_SAFE_INTEGER` |
| 收到 `-32800` | `$ /cancel` | 核对 `CANCELLABLE_METHODS` 是否包含该方法，以及 `CancelRegistry` 中是否有对应 id |
| 收到 `409` | 会话版本冲突 | 说明客户端缓存的 `rev` 已过期，应先 resync 而不是重试同一参数 |
| 收到 `411` | 重复 `text/open` | 先发送 `session/close` 再重新 open，不允许静默覆盖 |
| `data` 出现在线时为 `null` | `RpcErrorObject` | 检查是否误用了 `error_object` 之外的构造方式 |
| TypeScript 报错与 Rust 不一致 | `ts_export` 清单 | 运行 `cargo test -p ai-protocol --features ts`，查看生成的 `generated_bindings_match_ui` 失败 |
| 取消通知发出后无效果 | `$ /cancel` 白名单 | 确认该方法在 `CANCELLABLE_METHODS` 中，且 handler 传入了 `cancel` |
| 生成 DTO 缺失新类型 | `ts_export.rs` | 对比类型文件上的 `#[ts(export)]` 与导出函数显式列表 |

**章节来源**
- [handlers.rs:86-170](file://engine/ai-engine/src/handlers.rs#L86-L170)
- [error.rs:1-96](file://engine/ai-protocol/src/error.rs#L1-L96)
- [lib.rs:100-138](file://engine/ai-protocol/src/lib.rs#L100-L138)
- [replay_test.rs:1-120](file://tests/protocol_fixtures/replay_test.rs#L1-L120)

## 结论

`ai-protocol` 的价值在于把 JSON-RPC 信封、方法命名、版本协商、错误码、JS 安全整数上界、类型可选性与 TS 生成统一到一份 Rust 契约里。它的演进纪律比 API 设计更重要：

1. **只加、不改、不删**。已有方法名、已发布字段、已发布的错误码取值不能变；
2. **主版本决定兼容性**：`protocol_version.major` 不匹配就拒绝握手；
3. **单事实源**：字段省略规则由 `serde` 注解决定，`option_shape.rs` 与 `ts_export.rs` 强制其与 TS 输出对齐；
4. **最小能力承诺**：`capabilities.cancel` 必须由 `cancelMethods` 精确补充，避免过度承诺；
5. **可回放**：NDJSON 录制 + 去异步进度归一化的回归测试保证跨机器稳定性。

## 附录

### 方法字典速查

| 方法 | 参数类型（示意） | 主要结果类型 | 是否可取消 |
| --- | --- | --- | --- |
| `initialize` | `InitializeParams` | `InitializeResult` | 否 |
| `session/close` | `SessionCloseParams` | 成功或 `410` | 否 |
| `$ /cancel` | `CancelParams` | 无 | 触发者 |
| `dir/open` | `DirOpenParams` | `DirOpenResult` + delta | 是 |
| `dir/expand` | `DirExpandParams` | `DirExpandResult` | 否 |
| `dir/filter` | `DirFilterParams` | `DirFilterResult` | 否 |
| `dir/align` | `DirAlignParams` | `DirAlignResult` | 否 |
| `dir/operate` | `DirOperateParams` | `DirOperateResult` | 否 |
| `dir/compareContent` | `DirCompareContentParams` | `DirCompareContentResult` | 否 |
| `dir/progress` | 通知类型 | 通知 | 不适用 |
| `dir/execute` | `DirExecuteParams` | `DirExecuteResult` | 是 |
| `dir/mergeScan` | `DirMergeScanParams` | `DirMergeScanResult` | 是 |
| `dir/mergePlan` | `DirMergePlanParams` | `DirMergePlanResult` | 否 |
| `dir/mergeExecute` | `DirMergeExecuteParams` | `DirMergeExecuteResult` | 是 |
| `text/open` | `TextOpenParams` | `TextOpenResult` | 否 |
| `text/sections` | `TextSectionsParams` | `TextSectionsResult` | 否 |
| `text/lines` | `TextLinesParams` | `TextLinesResult` | 否 |
| `text/inlineDiff` | `TextInlineDiffParams` | `TextInlineDiffResult` | 否 |
| `text/edit` | `TextEditParams` | `TextEditResult` | 否 |
| `text/save` | `TextSaveParams` | `TextSaveResult` | 否 |
| `text/merge3/*` | `MergeOpenParams` 等 | 对应 `*Result` | 否 |
| `table/open`、`table/sections` | `TableOpenParams` 等 | `TableOpenResult` 等 | 否 |
| `hex/open`、`hex/bytes` | `HexOpenParams` 等 | `HexOpenResult` 等 | 否 |
| `picture/open` | `PictureOpenParams` | `PictureOpenResult` | 否 |
| `text/patch/apply` | `PatchApplyParams` | `PatchApplyResult` | 否 |
| `formats/list/save/load` | `FormatsLoadParams` 等 | `FormatsListResult` 等 | 否 |
| `rules/get/set` | `RulesGetParams`、`RulesSetParams` | `RulesGetResult`、`RulesSetResult` | 否 |
| `report/generate` | `ReportGenerateParams` | `ReportGenerateResult` | 否 |

### 错误处理示例思路

以下示例描述端到端流转，不展开代码正文。

**已知方法为空**

1. UI 发出 `{"jsonrpc":"2.0","id":1,"method":"unknown/foo","params":{}}`；
2. `dispatch` 未命中任一分支；
3. 返回 `{"jsonrpc":"2.0","id":1,"error":{"code":-32601,"message":"..."},"result":null}`；
4. UI 路由抛出方法未注册错误，不尝试反序列化为业务结果。

**协议版本不兼容**

1. UI 发送 `protocolVersion: "0.9"`；
2. `initialize` 解析主版本失败或不相等；
3. 返回 `-32602 Invalid params`，其中 message 包含客户端与服务端版本；
4. UI 降级或显示协议升级提示，中止后续调用。

**会话不存在**

1. 客户端持有 `sessionId = s9`；
2. 发送 `session/close`，服务端会话表已无该句柄；
3. 返回 `-32602 Invalid params` 或 `410 SESSION_NOT_FOUND`；
4. UI 清空会话面板，不再复用该句柄。

**请求被取消**

1. UI 发起 `dir/open`；
2. 启动期间发送 `$ /cancel`，`id` 指向该请求；
3. handler 检测到 `CancelFlag`；
4. 返回 `code = -32800` 的 `RpcErrorObject`；
5. UI 把 in-flight 按钮恢复为空闲，不重试。

**超大整数字段被拦截**

1. 客户端上报 `offset` 等于或大于 `2^53`；
2. `find_unsafe_integer` 递归走到 `$.params.offset`；
3. 返回 `-32602 Invalid params` 并注明具体路径；
4. UI 显示字段越界，把该值转换为字符串或拆分批次。

**章节来源**
- [handlers.rs:86-170](file://engine/ai-engine/src/handlers.rs#L86-L170)
- [error.rs:20-96](file://engine/ai-protocol/src/error.rs#L20-L96)
- [safe_int.rs:20-95](file://engine/ai-protocol/src/safe_int.rs#L20-L95)
- [replay_test.rs:100-200](file://tests/protocol_fixtures/replay_test.rs#L100-L200)

### 协议演进检查清单

新增协议时依次确认：

- [ ] `lib.rs` 的 `method` 模块新增常量；
- [ ] `types.rs` 新增或扩充分类清晰，字段默认值符合向后兼容；
- [ ] `option_shape.rs` 的三类形状注解不引入遗漏键或缺失 `default`；
- [ ] `ts_export.rs` 的 `export_all_to_ui` 显式导出类型；
- [ ] 若有副作用方法，加入 `CANCELLABLE_METHODS` 并在 `dispatch` 传入 `cancel`；
- [ ] 在 `engine/handlers.rs` 完成 `dispatch` 分支；
- [ ] 录制测试覆盖 request 与 notification；
- [ ] `ui/src/protocol/generated` 中 TypeScript 类型由生成流水线补齐；
- [ ] 若修改现有字段语义，评估是否需要把 `protocol_version.major` 提升为 `2`。