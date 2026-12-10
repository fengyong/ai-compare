# 附录 A：协议方法字典与 API 参考

<cite>
**本文档引用的文件**
- [lib.rs](file://engine/ai-protocol/src/lib.rs)
- [types.rs](file://engine/ai-protocol/src/types.rs)
- [error.rs](file://engine/ai-protocol/src/error.rs)
- [safe_int.rs](file://engine/ai-protocol/src/safe_int.rs)
- [option_shape.rs](file://engine/ai-protocol/src/option_shape.rs)
- [handlers.rs](file://engine/ai-engine/src/handlers.rs)
- [server.rs](file://engine/ai-engine/src/server.rs)
- [cancel.rs](file://engine/ai-engine/src/cancel.rs)
- [jsonrpc.ts](file://ui/src/protocol/jsonrpc.ts)
- [RequestId.ts](file://ui/src/protocol/generated/RequestId.ts)
- [RpcErrorObject.ts](file://ui/src/protocol/generated/RpcErrorObject.ts)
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
10. [附录](#附录)

## 简介
本附录是 AI Compare 引擎（`ai-engine`）与前端 UI / 外部集成方之间的 **JSON-RPC 2.0 + NDJSON** 契约的权威参考。内容涵盖：

- 全部 JSON-RPC 方法名、所属命名空间、参数类型（DTO）、返回值类型、是否可取消、主要错误码与语义说明；
- `error.rs` 全部错误码含义；
- `safe_int.rs` 整型边界与安全整数约定；
- `option_shape.rs` 可选参数形状规则；
- 协议版本演进规则（只加不改不删 + semver）与向后兼容性要求；
- 典型调用序列示例（`initialize` → `text/open` → `sections` → `inlineDiff/lineDiff` → `text/save`）。

所有 DTO 类型定义位于 `ui/src/protocol/generated/`，由 Rust 侧 `ai_protocol` crate 通过 `ts-rs` 导出。方法名常量集中定义在 `engine/ai-protocol/src/lib.rs::method` 模块中，不可修改只可追加。

## 项目结构
协议层处于整个系统的**最底层耦合面**，被 `ai-engine`（后端服务）与 `ui/src/protocol/*`（前端客户端）双向消费。

```mermaid
graph TB
    subgraph "外部集成方"
        Client["集成客户端"]
    end

    subgraph "UI 前端 (src/protocol)"
        Transport["transport.ts<br/>LineBuffer + 消息编解码"]
        JsonRPC["jsonrpc.ts<br/>JsonRpcRequest/Notification/Response"]
        Types["generated/*.ts<br/>DTO 类型声明"]
    end

    subgraph "Rust 协议层 (engine/ai-protocol)"
        ProtoLib["lib.rs<br/>方法名常量 + PROTOCOL_VERSION"]
        TypesRust["types.rs<br/>请求/响应信封 + DTO"]
        Error["error.rs<br/>错误码 + RpcErrorObject"]
        SafeInt["safe_int.rs<br/>安全整数校验"]
        OptShape["option_shape.rs<br/>可选形状契约"]
    end

    subgraph "引擎后端 (engine/ai-engine)"
        Server["server.rs<br/>stdio 循环 + process_request"]
        Handlers["handlers.rs<br/>dispatch 分发表"]
        Cancel["cancel.rs<br/>CancelRegistry"]
    end

    Client --> Transport
    Transport --> JsonRPC
    JsonRPC --> Types
    Types --> ProtoLib
    ProtoLib --> Server
    Server --> Handlers
    Server --> Cancel
    TypesRust --> Handlers
    Error --> Server
    SafeInt --> TypesRust
    OptShape --> TypesRust
    TypesRust --> JsonRPC
    Server -->|NDJSON| Client
```

**图表来源**
- [lib.rs:1-138](file://engine/ai-protocol/src/lib.rs#L1-L138)
- [types.rs:1-80](file://engine/ai-protocol/src/types.rs#L1-L80)
- [error.rs:1-96](file://engine/ai-protocol/src/error.rs#L1-L96)
- [handlers.rs:1-200](file://engine/ai-engine/src/handlers.rs#L1-L200)
- [server.rs:1-200](file://engine/ai-engine/src/server.rs#L1-L200)

**分节来源**
- [lib.rs:1-138](file://engine/ai-protocol/src/lib.rs#L1-L138)
- [jsonrpc.ts:1-80](file://ui/src/protocol/jsonrpc.ts#L1-L80)

## 核心组件

### 传输帧与消息模型
- 传输格式：**NDJSON**，每行一条 JSON-RPC 2.0 消息，UTF-8，`\n` 分隔。
- 消息体字段：`jsonrpc = "2.0"`、`id`（number / string / null）、`method`、`params`（可省略）。
- `RequestId` 三态（number / string / null），用于注册表键值与“无法确定 id”的兜底应答。
- 服务端通知使用 `RpcServerNotification`，无需应答。

**分节来源**
- [types.rs:20-130](file://engine/ai-protocol/src/types.rs#L20-L130)
- [jsonrpc.ts:1-80](file://ui/src/protocol/jsonrpc.ts#L1-L80)

### 协议版本与能力协商
- 协议版本常量 `PROTOCOL_VERSION = "1.0"`，由 `initialize` 握手协商。
- 破坏性变更递增主版本；major 不兼容直接拒绝并返回 `INVALID_PARAMS`。
- 响应中的 `EngineCapabilities` 携带各子功能开关（如 `dir_compare`、`text_compare`、`inline_diff`、`cancel`）。

**分节来源**
- [lib.rs:36-40](file://engine/ai-protocol/src/lib.rs#L36-L40)
- [handlers.rs:200-270](file://engine/ai-engine/src/handlers.rs#L200-L270)

### 取消机制
- `$/cancel {id}` 通知用于取消**单个请求**；`{sessionId}` 用于取消**会话后台任务**。
- 真正可取消的方法仅集中在 `method::CANCELLABLE_METHODS`：`dir/open`、`dir/execute`、`dir/mergeScan`、`dir/mergeExecute`。
- UI 侧依据 `initialize` 返回的 `cancelMethods` 门控取消通知。
- `CancelRegistry` 维护请求级与会话级的原子旗标，请求结束后自动注销 request 索引，会话生命周期结束时注销会话索引。

**分节来源**
- [lib.rs:112-132](file://engine/ai-protocol/src/lib.rs#L112-L132)
- [cancel.rs:1-180](file://engine/ai-engine/src/cancel.rs#L1-L180)
- [server.rs:390-420](file://engine/ai-engine/src/server.rs#L390-L420)

## 架构总览

```mermaid
sequenceDiagram
    participant C as "集成客户端"
    participant S as "引擎服务器(server.rs)"
    participant D as "分发器(handlers.rs::dispatch)"
    participant H as "具体 handler"
    participant REG as "CancelRegistry"

    C->>S: "initialize" {clientVersion}
    S->>D: dispatch("initialize", ...)
    D-->>S: InitializeResult(协议版本 + capabilities.cancelMethods)
    S-->>C: RpcResponse(result)

    C->>REG: "$/cancel {id}"
    REG->>REG: cancel_request(key)

    C->>S: "text/open" {params}
    S->>REG: register_request(key) -> flag
    S->>D: dispatch("text/open", params, cancel=flag)
    D->>H: text_open(...)
    H-->>D: Handled(value / WithNotifications)
    D-->>S: Handled
    S->>REG: unregister_request(key)
    S-->>C: RpcResponse(result)
    Note over S,C: 后续 delta 以 RpcServerNotification 推送
```

**图表来源**
- [server.rs:484-560](file://engine/ai-engine/src/server.rs#L484-L560)
- [handlers.rs:88-175](file://engine/ai-engine/src/handlers.rs#L88-L175)
- [cancel.rs:44-75](file://engine/ai-engine/src/cancel.rs#L44-L75)

## 详细组件分析

### 方法总览表
以下表格列出**全部已注册**的 JSON-RPC 方法。DTO 类型均位于 `ui/src/protocol/generated/`；方法名严格取自 `ai_protocol::method::*`。

| 方法名 | 命名空间 | 参数 DTO | 返回值 DTO | 是否可取消 | 主要错误码 | 一句话语义说明 |
|---|---|---|---|---|---|---|
| `initialize` | app | `InitializeParams` | `InitializeResult` | 否 | `INVALID_PARAMS`(当缺少 params / 协议版本不兼容) | 握手：能力协商 + 协议版本回传，并下发 `cancelMethods` 白名单。 |
| `shutdown` | app | 无 | 无 | 否 | `METHOD_NOT_FOUND` | 退出前关闭会话（LSP 语义：收到后引擎退出）。 |
| `dir/open` | dir | `DirOpenParams` | `DirOpenResult` | 是 | `PATH_NOT_FOUND`、`SESSION_EXISTS`、`INVALID_ENCODING` | 打开目录比较会话，按批返回初始 delta 并启动后台扫描 pump。 |
| `dir/delta` | dir | —（通知） | —（通知） | 不适用 | — | 目录增量事件推送（引擎→UI 通知）。 |
| `dir/expand` | dir | `DirExpandParams` | `DirExpandResult` | 否 | `SESSION_NOT_FOUND` | 展开目录子树节点（P2）。 |
| `dir/filter` | dir | `DirFilterParams` | `DirFilterResult` | 否 | `SESSION_NOT_FOUND` | 设置/更新三类过滤器（匹配名、显示筛选、其他筛选）。 |
| `dir/align` | dir | `ManualAlignPair`（对齐相关） | — | 否 | `SESSION_NOT_FOUND` | 手动对齐 / 解除对齐条目。 |
| `dir/operate` | dir | `DirOperateParams` | `DirOperateResult` | 否 | `SESSION_NOT_FOUND` | 生成同步操作计划（P2 数据层，不执行）。 |
| `dir/compareContent` | dir | `DirCompareContentParams` | `DirCompareContentResult` | 否 | `PATH_NOT_FOUND` | 手动内容比较（CRC / 二进制 / 基于规则）。 |
| `dir/progress` | dir | `DirProgressEvent`（通知） | — | 不适用 | — | 后台扫描进度通知（引擎→UI）。 |
| `text/open` | text | `TextOpenParams` | `TextOpenResult` | 否 | `PATH_NOT_FOUND`、`SESSION_EXISTS`、`INVALID_ENCODING` | 打开文本比较会话，构建 diff sections 与摘要。 |
| `text/sections` | text | `TextSectionsParams` | `TextSectionsResult` | 否 | `SESSION_NOT_FOUND` | 窗口化取 diff section（分页）。 |
| `text/inlineDiff` | text | `TextInlineDiffParams` | `TextInlineDiffResult` | 否 | `SESSION_NOT_FOUND` | 行内差异懒计算（超长/超时降级）。 |
| `text/lines` | text | `TextLinesParams` | `TextLinesResult` | 否 | `SESSION_NOT_FOUND` | 行内容按需分页（大内容约定）。 |
| `text/edit` | text | `TextEditParams` | `TextEditResult` | 否 | `SESSION_NOT_FOUND` | 编辑增量重 diff，引擎权威 sections 与重要性。 |
| `text/save` | text | `TextSaveParams` | `TextSaveResult` | 否 | `SESSION_NOT_FOUND`、`PATH_NOT_FOUND` | 编辑内容落盘（保存 / 另存为 / 自动备份）。 |
| `text/patch/apply` | text | `PatchApplyParams` | `PatchApplyResult` | 否 | `INVALID_ENCODING` | 输入补丁文本 + 目标规格 → 结果报告。 |
| `text/merge3/open` | text | `MergeOpenParams` | `MergeOpenResult` | 否 | `PATH_NOT_FOUND` | 三向合并：打开会话（祖先 base + left + right）。 |
| `text/merge3/sections` | text | `MergeSectionsParams` | `MergeSectionsResult` | 否 | `SESSION_NOT_FOUND` | 三向合并：块清单分批取回。 |
| `text/merge3/decide` | text | `MergeDecideParams` | `MergeDecideResult` | 否 | `SESSION_NOT_FOUND` | 三向合并：提交块决策（幂等）。 |
| `text/merge3/output` | text | `MergeOutputParams` | `MergeOutputResult` | 否 | `SESSION_NOT_FOUND` | 三向合并：合成输出（含未决冲突清单）。 |
| `text/merge3/save` | text | `MergeSaveParams` | `MergeSaveResult` | 否 | `SESSION_NOT_FOUND`、`PATH_NOT_FOUND` | 三向合并：输出落盘到“合并到”目标。 |
| `table/open` | table | `TableOpenParams` | `TableOpenResult` | 否 | `PATH_NOT_FOUND` | 表格比较：打开会话。 |
| `table/sections` | table | `TableSectionsParams` | `TableSectionsResult` | 否 | `SESSION_NOT_FOUND` | 表格比较：diff 行清单分批取回。 |
| `hex/open` | hex | `HexOpenParams` | `HexOpenResult` | 否 | `PATH_NOT_FOUND` | 十六进制比较：打开会话。 |
| `hex/bytes` | hex | `HexBytesParams` | `HexBytesResult` | 否 | `SESSION_NOT_FOUND` | 十六进制比较：十六进制行分页取数。 |
| `picture/open` | picture | `PictureOpenParams` | `PictureOpenResult` | 否 | `PATH_NOT_FOUND` | 图片比较：打开会话（块数上限保护）。 |
| `dir/execute` | dir | `DirExecuteParams` | `DirExecuteResult` | 是 | `PATH_NOT_FOUND` | 文件夹文件操作执行（dryRun + 执行 + rescan delta）。 |
| `dir/mergeScan` | dir | `DirMergeScanParams` | `DirMergeScanResult` | 是 | `SESSION_NOT_FOUND` | 文件夹三向合并：扫描三树 + diff3 分类。 |
| `dir/mergePlan` | dir | `DirMergePlanParams` | `DirMergePlanResult` | 否 | `SESSION_NOT_FOUND` | 文件夹三向合并：决策 → 计划预览。 |
| `dir/mergeExecute` | dir | `DirMergeExecuteParams` | `DirMergeExecuteResult` | 是 | `SESSION_NOT_FOUND` | 文件夹三向合并：执行计划 → 部分成功报告。 |
| `formats/list` | formats | `FormatsLoadParams` | `FormatsListResult` | 否 | — | 文件格式全量列表（内置 + 会话期自定义）。 |
| `formats/save` | formats | `FormatsSaveParams` | `FormatsSaveResult` | 否 | — | 文件格式覆盖/追加（引擎会话期态，持久化由 UI 负责）。 |
| `formats/load` | formats | `FormatsLoadParams` | `FormatsLoadResult` | 否 | `PATH_NOT_FOUND` | 从 `.bcpack` / JSON 加载格式集。 |
| `rules/get` | rules | `RulesGetParams` | `RulesGetResult` | 否 | `SESSION_NOT_FOUND` | 读取三层规则 + 生效解析。 |
| `rules/set` | rules | `RulesSetParams` | `RulesSetResult` | 否 | `SESSION_NOT_FOUND` | 写入规则一层（global/kind/session 三目标）。 |
| `report/generate` | report | `ReportGenerateParams` | `ReportGenerateResult` | 否 | `SESSION_NOT_FOUND` | 会话快照 + 布局参数 → 报告字符串或分块流。 |
| `session/close` | session | `SessionCloseParams` | —（无 result 字段） | 否 | — | 关闭会话，释放引擎侧模型并注销取消标记。 |
| `$/cancel` | app | `CancelParams` | —（通知，无应答） | 不适用 | `INVALID_PARAMS` | 取消请求（UI→引擎通知，LSP 风格）。 |

> 备注：`dir/expand`、`dir/filter`、`dir/align`、`dir/operate`、`dir/compareContent`、`dir/progress` 等方法属于 P2 及以后阶段，尚未出现在 `CANCELLABLE_METHODS` 白名单中。

**分节来源**
- [lib.rs:42-112](file://engine/ai-protocol/src/lib.rs#L42-L112)
- [handlers.rs:88-175](file://engine/ai-engine/src/handlers.rs#L88-L175)

### 错误码速查表

| 常量名 | 数值 | 类别 | 含义 |
|---|---|---|---|
| `PARSE_ERROR` | -32700 | JSON-RPC 标准 | JSON 解析失败。 |
| `INVALID_REQUEST` | -32600 | JSON-RPC 标准 | 请求非法（字段缺失/类型不符）。 |
| `METHOD_NOT_FOUND` | -32601 | JSON-RPC 标准 | 未知方法名。 |
| `INVALID_PARAMS` | -32602 | JSON-RPC 标准 | 参数非法（包括 initialize 版本不兼容、协议安全整数越界）。 |
| `INTERNAL_ERROR` | -32603 | JSON-RPC 标准 | handler panic 或任务被取消时的兜底错误。 |
| `REQUEST_CANCELLED` | -32800 | LSP 约定 | 请求已被 `$/cancel` 取消。 |
| `REV_CONFLICT` | 409 | 领域错误 | 会话模型版本冲突（乐观并发失败，需 state/resync）。 |
| `SESSION_NOT_FOUND` | 410 | 领域错误 | 会话句柄不存在。 |
| `SESSION_EXISTS` | 411 | 领域错误 | 会话 id 已被占用（重复 open 指纹不同）。 |
| `PATH_NOT_FOUND` | 412 | 领域错误 | 路径不存在 / 不可访问。 |
| `INVALID_ENCODING` | 413 | 领域错误 | 文件不是合法 UTF-8 文本（P0 仅支持 UTF-8/UTF-8-BOM）。 |

CLI 退出码独立于 RPC 错误码：0 成功、1 差异、2 错误（P0 简化表，更细分见 P3）。

**分节来源**
- [error.rs:1-96](file://engine/ai-protocol/src/error.rs#L1-L96)

### 安全整数约束（safe_int.rs）
- 常量 `MAX_SAFE_INTEGER = 2^53 - 1 = 9_007_199_254_740_991`。
- `is_safe_integer(u64)` / `is_safe_signed(i64)` 判断能否由 JS `Number` 无损表示。
- `find_unsafe_integer(Value)` 递归遍历 JSON，定位首个超出安全范围的数字，返回其 JSON 路径（形如 `$.params.ops[0].offset`），用于精准报错。
- 入站请求整数越界统一回 `-32602 Invalid params`。
- 未来若确需传输 > 2^53 的值，必须改用字符串等无损表示并递增协议主版本，**不得静截断**。

**分节来源**
- [safe_int.rs:1-112](file://engine/ai-protocol/src/safe_int.rs#L1-L112)

### 可选参数形状规则（option_shape.rs）
在线上有三种合法形状，必须严格区分：

| 形状 | serde 侧 | 线上表现 | 生成的 TS |
|---|---|---|---|
| **键可省略** | `#[serde(default, skip_serializing_if = "...")]` | 零值/空值时**键不出现** | `field?: T` |
| **键恒定、值可空** | `Option<T>` 无 skip | 键总在，可能是 `null` | `field: T \| null` |
| **键恒定、值非空** | 普通类型、无 skip | 键总在 | `field: T` |

三道锁机制：
1. 源码级检查 `Option<T>` 的 `skip_serializing_if` ⇔ `ts(optional)`（双向）。
2. 生成物级核对 `types.rs` / `error.rs` 每个字段与 `ui/src/protocol/generated/*.ts` 逐一对账。
3. 运行时 `three_state_option_protocol`（Option 三态）与 `zero_value_omitted_fields_round_trip`（非 Option 零值/非零值/显式零值）校验。

注意：`HashMap<K,V>` 在 ts-rs 12 渲染为 `{ [key in string]: V }`，唯一受影响的是 `DirMergePlanParams.decisions`，读取侧用 `??` 兜底，无运行时差异。

**分节来源**
- [option_shape.rs:1-200](file://engine/ai-protocol/src/option_shape.rs#L1-L200)

### 协议版本演进规则与向后兼容性
- **只加不改不删**：新增字段、新枚举项、新方法允许；已有字段的序列化/反序列化行为不可变。
- `initialize` 进行 **semver** 版本协商，major 不兼容则直接拒绝。
- `ERROR` 对象与 `code` 取值保持远小于 2^53，确保在 JS `number` 上无损。
- DTO 生成链路：`cargo test -p ai-protocol --features ts` 触发 `ts_export::export_all_to_ui`，把 TypeScript 声明同步到 `ui/src/protocol/generated/`。

```mermaid
flowchart TD
    Start(["代码变更"]) --> NewField{"是否新增字段/方法?"}
    NewField -->|"是"| AddAllowed["允许：字段默认值+skip 保证 BC"]
    NewField -->|"否"| ModCheck{"是否修改现有字段?"}
    ModCheck -->|"改 type/rename"| Forbidden["禁止：破坏向前兼容性"]
    ModCheck -->|"添加 skip/default"| AllowedBC["允许：保持旧载荷可反序列化"]
    AddAllowed --> SemVer["协议 main 版本不变"]
    AllowedBC --> SemVer
    SemVer --> GenerateTS["重新生成 ui/src/protocol/generated/*.ts"]
    GenerateTS --> Test["运行 option_shape 三道锁测试"]
    Test --> Pass{"全部通过?"}
    Pass -->|"是"| Commit["提交"]
    Pass -->|"否"| Fix["修正注解"]
```

**分节来源**
- [lib.rs:1-138](file://engine/ai-protocol/src/lib.rs#L1-L138)
- [option_shape.rs:1-200](file://engine/ai-protocol/src/option_shape.rs#L1-L200)

### 典型调用序列示例
以下为典型的文本对比交互流程（`initialize` → `text/open` → `sections` → `inlineDiff/lineDiff` → `text/save`）：

```mermaid
sequenceDiagram
    participant UI as "集成客户端"
    participant ENGINESERVER as "ai-engine 服务器"
    participant DISPATCH as "dispatch()"
    participant HANDLER as "text_open / text_sections ..."

    UI->>ENGINESERVER: "initialize"{protocolVersion, clientInfo}
    ENGINESERVER->>DISPATCH: dispatch("initialize", ...)
    DISPATCH-->>ENGINESERVER: InitializeResult(protocol_version, engine, capabilities)
    ENGINESERVER-->>UI: RpcResponse(result)
    Note over ENGINESERVER:UI: 读取 capabilities.cancelMethods 决定可否 $/cancel

    UI->>ENGINESERVER: "text/open"{leftPath, rightPath, options}
    ENGINESERVER->>DISPATCH: dispatch("text/open", ...)
    DISPATCH-->>ENGINESERVER: TextOpenResult(sections, summary, sessionId)
    ENGINESERVER-->>UI: RpcResponse(result)

    UI->>ENGINESERVER: "text/lines"{sectionId, side, offset, limit}
    ENGINESERVER-->>UI: TextLinesResult(lines)

    UI->>ENGINESERVER: "text/inlineDiff"{sectionId, span, options}
    ENGINESERVER-->>UI: TextInlineDiffResult(spans)

    UI->>ENGINESERVER: "text/save"{entries, mode}
    ENGINESERVER-->>UI: TextSaveResult(status)
    Note over UI,ENGINESERVER: modified 位点由 text/save 清除此外仍置位
```

**图表来源**
- [handlers.rs:200-270](file://engine/ai-engine/src/handlers.rs#L200-L270)
- [server.rs:484-560](file://engine/ai-engine/src/server.rs#L484-L560)

## 依赖关系分析

```mermaid
graph LR
    Lib["ai-protocol/lib.rs<br/>方法常量 + PROTOCOL_VERSION"] --> Handlers["handlers.rs<br/>dispatch 分发表"]
    Lib --> Server["server.rs<br/>process_request"]
    Types["ai-protocol/types.rs<br/>DTO + 信封"] --> Handlers
    Types --> Server
    Error["ai-protocol/error.rs<br/>RpcErrorObject + codes"] --> Server
    SafeInt["ai-protocol/safe_int.rs<br/>MAX_SAFE_INTEGER"] --> Types
    OptShape["ai-protocol/option_shape.rs<br/>字段形状契约"] --> Types
    Cancel["ai-engine/cancel.rs<br/>CancelRegistry"] --> Server
    Handlers --> Cancel
    Server -->|NDJSON| GenTypes["ui/src/protocol/generated/*.ts"]
    Types -. 生成 .-> GenTypes
```

**图表来源**
- [lib.rs:1-138](file://engine/ai-protocol/src/lib.rs#L1-L138)
- [types.rs:1-80](file://engine/ai-protocol/src/types.rs#L1-L80)
- [handlers.rs:1-200](file://engine/ai-engine/src/handlers.rs#L1-L200)
- [server.rs:1-200](file://engine/ai-engine/src/server.rs#L1-L200)
- [cancel.rs:1-180](file://engine/ai-engine/src/cancel.rs#L1-L180)

**分节来源**
- [lib.rs:1-138](file://engine/ai-protocol/src/lib.rs#L1-L138)

## 性能考量
- **会话内模型**：`TextSessionData` 驻内存存储左右两侧 `LineTable`、diff sections、summary、options；`MergeSessionData`、`TableSessionData`、`HexSessionData`、`PictureSessionData` 均为各自视图的数据源。
- **惰性会话**：目录比对采用 lazyScan，后台 scan 由常驻 pump 任务经出站通道推送，顺序约束放宽为 rev 单调；upsert 幂等，UI 无需依赖严格先后。
- **出站缓冲与容量**：`OUTBOUND_CAPACITY` 控制出站队列，满载时逐条等待读者消费；录制器写入失败只告警一次，避免刷屏。
- **大内容约定**：`text/lines`、`hex/bytes` 按视窗分页拉取，避免一次性载入超大文件。
- **取消粒度**：`$/cancel` 仅对 `dir/open`、`dir/execute`、`dir/mergeScan`、`dir/mergeExecute` 生效；其余长耗时方法（`text/open`、`report/generate`）不被门控，避免过度承诺。
- **panic 隔离**：handler 在 `tokio::spawn(AssertUnwindSafe(...))` 内运行，panic 被捕获并转为 `-32603 InternalError`，不会让请求永不应答。

## 故障排查指南
- **`-32601 METHOD_NOT_FOUND`**：方法名未在 `dispatch` 分支登记，或拼写与 `ai_protocol::method::*` 不一致。
- **`-32602 INVALID_PARAMS`**：常见于 `initialize` 缺少 params 或 `protocol_version` major 不兼容，也可来自 `safe_int` 安全整数越界。
- **`410 SESSION_NOT_FOUND`**：先调用了会话相关方法但尚未 `open`，或已通过 `session/close` 关闭。
- **`411 SESSION_EXISTS`**：重复 `open` 且指纹不同（`open_fingerprint` 不同）——绝不静默覆盖，需先 close 再 reopen。
- **`412 PATH_NOT_FOUND`**：VFS 路径不存在或不可访问（含 ftp/ftps/sftp 门控为 Unsupported）。
- **`413 INVALID_ENCODING`**：文件非合法 UTF-8（P0 仅支持 UTF-8 / UTF-8-BOM）。
- **`$/.cancel` 无效**：确认该方法在 `CANCELLABLE_METHODS` 中；否则只能靠 `session/close` 终止后台泵任务。

**分节来源**
- [error.rs:1-96](file://engine/ai-protocol/src/error.rs#L1-L96)
- [handlers.rs:88-175](file://engine/ai-engine/src/handlers.rs#L88-L175)
- [server.rs:390-560](file://engine/ai-engine/src/server.rs#L390-L560)
- [safe_int.rs:1-112](file://engine/ai-protocol/src/safe_int.rs#L1-L112)

## 结论
本协议层以 `ai-protocol` crate 为核心契约：方法名常量集中管理、DTO 统一由 `ts-rs` 生成、错误码与可取消范围明确收敛、安全整数有硬性边界、可选形状有三道锁静态检查、版本协商遵循 semver 并坚持「只加不改不删」。对接外部集成时，只需依据本附录的方法表、错误码表与安全整数约定实现 `initialize` → `open` → 分页拉取 → `save` 的主干流程即可，无需深入内部实现细节。

## 附录

### A.1 传输帧规范
- 编码：UTF-8，`\\n` 分隔，单行一条消息。
- `encodeMessage` 只做 `JSON.stringify`；`LineBuffer.push` 负责处理任意字符块切割/粘包。
- `jsonrpc` 恒为 `"2.0"`；`params` 可省略（通知/不需要参数的调用）。

**分节来源**
- [jsonrpc.ts:1-80](file://ui/src/protocol/jsonrpc.ts#L1-L80)

### A.2 取消流程图

```mermaid
flowchart TD
    Start(["客户端发送请求"]) --> Reg["CancelRegistry.register_request(key)"]
    Reg --> Exec["dispatch(handler) 执行"]
    Exec --> Done{"执行完成?"}
    Done -->|"未取消"| Unreg["unregister_request(key)"]
    Done -->|"$/cancel{id}"| Hit{"命中 CANCELLABLE_METHODS?"}
    Hit -->|"是"| SetFlag["set cancel_flag=true"]
    Hit -->|"否"| Ignore["忽略，继续执行"]
    SetFlag --> HandlerCheck["handler 轮询 CancelFlag"]
    HandlerCheck --> Canceled{"检测到取消?"}
    Canceled -->|"是"| ReturnCancel["返回 -32800 REQUEST_CANCELLED"]
    Canceled -->|"否"| NormalReturn["正常返回值"]
    Unreg --> End(["结束"])
    ReturnCancel --> End
    NormalReturn --> End
    Ignore --> End
```

**图表来源**
- [cancel.rs:44-75](file://engine/ai-engine/src/cancel.rs#L44-L75)
- [server.rs:390-420](file://engine/ai-engine/src/server.rs#L390-L420)
- [lib.rs:112-132](file://engine/ai-protocol/src/lib.rs#L112-L132)

### A.3 关键 DTO 对照一览
| DTO 文件 | 用途 |
|---|---|
| `RequestId.ts` | JSON-RPC `id` 三态（number/string/null） |
| `RpcErrorObject.ts` | `code:message:data?` |
| `InitializeParams.ts` / `InitializeResult.ts` | 握手参数与回传能力 |
| `TextOpenParams.ts` / `TextOpenResult.ts` | 文本打开 |
| `TextSectionsParams.ts` / `TextSectionsResult.ts` | sections 分页 |
| `TextLinesParams.ts` / `TextLinesResult.ts` | 行分页 |
| `TextInlineDiffParams.ts` / `TextInlineDiffResult.ts` | 行内差异 |
| `TextEditParams.ts` / `TextEditResult.ts` | 编辑重 diff |
| `TextSaveParams.ts` / `TextSaveResult.ts` | 落盘 |
| `DirOpenParams.ts` / `DirOpenResult.ts` | 目录打开 |
| `DirMergeScanParams.ts` / `DirMergeScanResult.ts` | 目录三向扫描 |
| `DirMergePlanParams.ts` / `DirMergePlanResult.ts` | 目录三向计划 |
| `DirMergeExecuteParams.ts` / `DirMergeExecuteResult.ts` | 目录三向执行 |
| `FormatsListResult.ts` / `FormatsSaveParams.ts` / `FormatsLoadParams.ts` | 文件格式管理 |
| `RulesGetParams.ts` / `RulesGetResult.ts` / `RulesSetParams.ts` / `RulesSetResult.ts` | 规则读写 |
| `ReportGenerateParams.ts` / `ReportGenerateResult.ts` | 报告生成 |
| `SessionCloseParams.ts` | 会话关闭 |
| `CancelParams.ts` | 取消通知参数 |

> 以上类型均在 `ui/src/protocol/generated/` 下自动生成，请勿手工修改。

**分节来源**
- [types.rs:1-200](file://engine/ai-protocol/src/types.rs#L1-L200)
- [lib.rs:36-138](file://engine/ai-protocol/src/lib.rs#L36-L138)