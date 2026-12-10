# handlers 路由与参数映射

<cite>
**本文档引用的文件**
- [handlers.rs](file://engine/ai-engine/src/handlers.rs)
- [mapping.rs](file://engine/ai-engine/src/mapping.rs)
- [server.rs](file://engine/ai-engine/src/server.rs)
- [outbound.rs](file://engine/ai-engine/src/outbound.rs)
- [types.rs](file://engine/ai-protocol/src/types.rs)
</cite>

## 目录
1. [引言](#引言)
2. [项目结构定位](#项目结构定位)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录：新增 method 的改动清单](#附录新增-method-的改动清单)

## 引言

本文档聚焦 ai-engine 进程中 **RPC 方法路由层** 与 **协议 DTO 映射层**。引擎作为 stdio 子进程，通过 JSON-RPC 2.0 + NDJSON 通道与 UI（前端 / Tauri shell）通信。`handlers.rs` 中的 `dispatch` 是入口，`mapping.rs` 负责把协议侧 `ai_protocol::*` 类型与核心域模型 `ai_core::*` 之间做双向转换，并实现错误码归一化。

对初学者而言，可以把引擎想象成一个"接线员 + 翻译官"：接线员根据请求的方法名决定交给哪个业务函数，翻译官负责把外部传来的 JSON 名字翻译成内部 Rust 结构体字段。对高级开发者而言，关键契约是**出站消息的顺序约束**（先 response、再依序 notifications，延迟 pump 在全部入队后才 spawn）以及**取消白名单的唯一事实源**（`CANCELLABLE_METHODS`）。

## 项目结构定位

本节关注的代码集中在 `engine/ai-engine/src/` 下四个文件：

| 文件 | 职责 |
| --- | --- |
| `handlers.rs` | RPC 方法分发 `dispatch`、各 handler 实现、会话容器 `HandlerCtx`、产出类型 `Handled` |
| `mapping.rs` | 错误映射 `vfs_error_to_rpc` / `dir_scan_error_to_rpc`、section/side/importance/manual 等 DTO 映射 |
| `server.rs` | stdio 读循环、串行请求链、`process_request`、`writer_task`、录制 |
| `outbound.rs` | 有界出站队列 `OutboundTx`、背压与关闭信号 `Shutdown` |
| `ai-protocol/types.rs` | `EngineCapabilities`、`CANCELLABLE_METHODS` 常量表 |

```mermaid
graph TB
    subgraph "调用方"
        UI["UI / Tauri Shell"]
    end

    subgraph "ai-engine 进程"
        ReadLoop["stdio 读循环<br/>server.rs"]
        Dispatch["dispatch 方法路由<br/>handlers.rs"]
        Handlers["具体 handler 函数组<br/>handlers.rs"]
        Mapping["mapping.rs 映射与错误转换"]
        Core["ai-core / ai-dir / ai-vfs"]
        Outbound["outbound::OutboundTx<br/>有界队列"]
        Writer["writer_task 写出到 stdout"]
    end

    UI --> ReadLoop
    ReadLoop --> Dispatch
    Dispatch --> Handlers
    Handlers --> Mapping
    Handlers --> Core
    Handlers --> Outbound
    Outbound --> Writer
    Writer --> UI
```

**图表来源**
- [server.rs:200-400](file://engine/ai-engine/src/server.rs#L200-L400)
- [handlers.rs:150-180](file://engine/ai-engine/src/handlers.rs#L150-L180)
- [mapping.rs:1-60](file://engine/ai-engine/src/mapping.rs#L1-L60)
- [outbound.rs:1-60](file://engine/ai-engine/src/outbound.rs#L1-L60)

**本节来源**
- [server.rs:1-60](file://engine/ai-engine/src/server.rs#L1-L60)
- [handlers.rs:1-60](file://engine/ai-engine/src/handlers.rs#L1-L60)

## 核心组件

### HandlerCtx —— 会话与共享状态的容器

`HandlerCtx` 是所有 handler 共享的上下文，它被 `Arc` 克隆后传给每个请求任务，因此开销极低。

| 字段 | 类型 | 创建方式 | 说明 |
| --- | --- | --- | --- |
| `sessions` | `SessionMap`（`Arc<Mutex<HashMap>>`） | `Mutex::new(HashMap::new())` | 存放各 sessionId → Session 的映射 |
| `vfs` | `Arc<dyn VfsProvider>` | `ai_vfs::RouteFs::new()` | 路由型 provider，无 scheme 走 LocalFs，zip ftp/ftps/sftp 门控 |
| `max_batch_rows` | `usize` | 由 `opts.max_delta_batch_rows()` 传入 | 目录 delta 分批的最大行数 |
| `formats` | `Arc<Mutex<FormatRegistry>>` | `FormatRegistry::builtin()` | 内置 + formats/save|load 注册的用户自定义格式 |
| `rules` | `Arc<Mutex<RuleSet>>` | `RuleSet::default()` | global/kind/session 三层规则 + 格式绑定 |
| `cancels` | `Arc<CancelRegistry>` | 由 `server.rs` 注入 `CancelRegistry::new()` | 请求级 + 会话级取消注册表，R3-22 |

**本节来源**
- [handlers.rs:36-76](file://engine/ai-engine/src/handlers.rs#L36-L76)
- [server.rs:350-370](file://engine/ai-engine/src/server.rs#L350-L370)

### Handled —— handler 的三种产出形态

`Handled` 是 handler 返回的统一封装，决定了 server 如何向出站通道写入消息：

| 变体 | 含义 | 出站顺序 |
| --- | --- | --- |
| `Value(serde_json::Value)` | 纯应答值 | 直接 `send_outbound(Response)` |
| `WithNotifications { response, notifications }` | 应答 + 后续通知列表 | 先 Response，再按序逐条 Notification |
| `WithDeferredPump { handled, pump }` | 包裹 `WithNotifications`，额外携带一个延迟启动的 pump | 先把应答和首批 delta 全部入队，成功后才调用 `pump.start()` |

`WithDeferredPump` 是 dir/open 模型路径的关键设计：**响应与首批通知必须先稳定落盘**，之后才允许后台 pump 继续推送更多 delta，从而保证 UI 不会收到"没有响应的 delta"。若入队失败（客户端已断开），则绝不启动 pump。

**本节来源**
- [handlers.rs:77-120](file://engine/ai-engine/src/handlers.rs#L77-L120)

## 架构总览

下面的时序图展示了 `dir/open` 从请求到输出的完整链路，重点刻画了 `WithDeferredPump` 的顺序语义。

```mermaid
sequenceDiagram
    participant UI as "UI"
    participant Srv as "server.read_loop"
    participant Proc as "process_request"
    participant Dis as "dispatch"
    participant Hdl as "dir_open_model"
    participant Core as "ai_dir::DirModel"
    participant Out as "outbound.OutboundTx"
    participant Pump as "pump::spawn"
    participant Wrt as "writer_task"

    UI->>Srv: jsonrpc 文本行
    Srv->>Proc: process_request(req, ctx, cancels, tx)
    Proc->>Dis: dispatch(method, params, ctx, cancel_flag, out)
    Dis->>Hdl: dir_open_model(params, ctx, cancel, out)
    Hdl->>Core: DirModel::open(...)
    Core-->>Hdl: model + first upserts
    Hdl->>Hdl: batch::batch_rows(max_batch_rows)
    Hdl->>Hdl: bind_session_flag(sessionId -> cancelFlag)
    Hdl-->>Dis: WithDeferredPump(handled=WithNotif, pump=PumpStart)
    Dis-->>Proc: Ok(WithDeferredPump)
    Proc->>Out: send_outbound(Response)   // 第一条：response
    Proc->>Out: send_outbound(Notification...) // 随后：首批 delta
    Note over Out,Wrt: 全部入队后才执行下一步
    Proc->>Pump: pump.start()                // 最后：后台推进
    Pump->>Out: send_outbound(Notification)  // 后续增量
    Out-->>Wrt: mpsc 消息流
    Wrt-->>UI: NDJSON 行
```

**图表来源**
- [server.rs:380-460](file://engine/ai-engine/src/server.rs#L380-L460)
- [handlers.rs:381-490](file://engine/ai-engine/src/handlers.rs#L381-L490)
- [outbound.rs:1-60](file://engine/ai-engine/src/outbound.rs#L1-L60)

## 详细组件分析

### dispatch 方法路由——match 分支接线关系

`dispatch` 是一个巨大的 `match`，把协议常量字符串转发到具体异步 handler。所有 method 常量来自 `ai_protocol::method::*`，统一由该模块集中维护。

下表给出 method 常量到函数的接线关系（节选覆盖目标要求）：

| Method 常量 | 所属领域 | 调用的 handler | 是否消费 `cancel` |
| --- | --- | --- | --- |
| `DIR_OPEN` | dir/* | `dir_open` | 是（同步扫描路径） |
| `DIR_EXPAND` | dir/* | `dir_expand` | 否 |
| `DIR_FILTER` | dir/* | `dir_filter` | 否 |
| `DIR_ALIGN` | dir/* | `dir_align` | 否 |
| `DIR_OPERATE` | dir/* | `dir_operate` | 否 |
| `DIR_COMPARE_CONTENT` | dir/* | `dir_compare_content` | 否 |
| `DIR_EXECUTE` | dir/* | `dir_execute` | 是 |
| `DIR_MERGE_SCAN` | dir/* | `dir_merge_scan` | 是 |
| `DIR_MERGE_PLAN` | dir/* | `dir_merge_plan` | 否 |
| `DIR_MERGE_EXECUTE` | dir/* | `dir_merge_execute` | 是 |
| `TEXT_OPEN` | text/* | `text_open` | 否 |
| `TEXT_SECTIONS` | text/* | `text_sections` | 否 |
| `TEXT_LINES` | text/* | `text_lines` | 否 |
| `TEXT_INLINE_DIFF` | text/* | `text_inline_diff` | 否 |
| `TEXT_EDIT` | text/* | `text_edit` | 否 |
| `TEXT_SAVE` | text/* | `text_save` | 否 |
| `TEXT_MERGE3_*` | 合并 | `merge3_open/sections/decide/output/save` | 否 |
| `TABLE_OPEN` | table/* | `table_open` | 否 |
| `TABLE_SECTIONS` | table/* | `table_sections` | 否 |
| `HEX_OPEN` | hex/* | `hex_open` | 否 |
| `HEX_BYTES` | hex/* | `hex_bytes` | 否 |
| `PICTURE_OPEN` | picture/* | `picture_open` | 否 |
| `FORMATS_LIST/SAVE/LOAD` | formats/* | `formats_list/save/load` | 否 |
| `RULES_GET/SET` | rules/* | `rules_get/set` | 否 |
| `REPORT_GENERATE` | report/* | `report_generate` | 否 |
| `TEXT_PATCH_APPLY` | patch | `patch_apply` | 否 |
| `SESSION_CLOSE` | session | `session_close` | 否 |
| `INITIALIZE` | init | `initialize` | 否 |

**unhandled other 分支**：任何未列出的 method 会返回 `RpcErrorObject { code: METHOD_NOT_FOUND(-32601), message: "未知方法: {other}" }`，而不是 panic 或静默丢弃。

此外还有一个仅测试构建存在的 `"test/panic"` 分支，用于验证"handler panic 必须回 -32603 而非让请求永不应答"这一回归约束。

```mermaid
flowchart TD
    Start(["dispatch(method, params, ctx, cancel, out)"]) --> Match{"匹配 method"}
    Match -->|"DIR_OPEN"| Do["dir_open(...)"]
    Match -->|"TEXT_OPEN"| DoT["text_open(...)"]
    Match -->|"DIR_EXECUTE"| DoE["dir_execute(...)"]
    Match -->|"DIR_MERGE_SCAN"| DoM["dir_merge_scan(...)"]
    Match -->|"DIR_MERGE_EXECUTE"| DoME["dir_merge_execute(...)"]
    Match -->|"其他已知 method"| DoOther["对应 handler"]
    Match -->|"未匹配 other"| Err["ERR METHOD_NOT_FOUND(-32601)"]
    Do --> Done(["返回 Handled"])
    DoT --> Done
    DoE --> Done
    DoM --> Done
    DoME --> Done
    DoOther --> Done
    Err --> Done
```

**图表来源**
- [handlers.rs:121-165](file://engine/ai-engine/src/handlers.rs#L121-L165)

**本节来源**
- [handlers.rs:121-165](file://engine/ai-engine/src/handlers.rs#L121-L165)

### CANCELLABLE_METHODS 白名单——唯一事实源

为什么只有 `DIR_OPEN`、`DIR_EXECUTE`、`DIR_MERGE_SCAN`、`DIR_MERGE_EXECUTE` 这四种方法能消费 `CancelFlag`？因为它们是**可能长时间运行且可中断的工作**，其余方法要么瞬时返回，要么其计算逻辑根本不会读取取消旗标。

这套机制由三层构成：

1. **事实源**：`ai_protocol::method::CANCELLABLE_METHODS` 常量数组，长度固定为 4，是"真正消费 `CancelFlag` 的方法名清单"。
2. **初始化上报**：`initialize` 中构造 `EngineCapabilities`，把 `cancel_methods` 设为 `CANCELLABLE_METHODS.iter().map(|m| (*m).to_string()).collect()`，同时置位 `cancel: true` 与 `session_cancel: Some(true)`、`delta_batching: true`。
3. **UI 门控**：UI 拿到 capabilities 后，只对出现在 `cancel_methods` 列表中的方法显示取消按钮；对于未声明的方法（如 `TEXT_OPEN`、`TEXT_INLINE_DIFF`、`REPORT_GENERATE`、`DIR_FILTER`），即使全局 `cancel: true` 也不暴露取消入口。

**测试保证一致性**：`handlers.rs` 中的 `dispatch_cancel_methods_are_wired` 断言两点——（a）capabilities 里报出的 `cancel_methods` 必须严格等于 `CANCELLABLE_METHODS` 转成的字符串向量；（b）`TEXT_OPEN`、`TEXT_INLINE_DIFF`、`REPORT_GENERATE`、`DIR_FILTER` 这四个方法**不得**出现在列表中，因为它们不接入 `CancelFlag`。`ai-protocol` 一侧的 `CANCELLABLE_METHODS_TEST_CONSTRAINT` 也断言长度为 4。

这意味着**新增一个可取消方法时，必须同时改三处**：添加常量、在 `initialize` 中自动透出（无需手写）、在 `dispatch` 分支里把 `cancel` 参数传递下去。

**本节来源**
- [handlers.rs:195-208](file://engine/ai-engine/src/handlers.rs#L195-L208)
- [handlers.rs:10490-10530](file://engine/ai-engine/src/handlers.rs#L10490-L10530)
- [types.rs:400-430](file://engine/ai-protocol/src/types.rs#L400-L430)

### mapping.rs——核心映射函数

mapping 层承担三类工作：**错误码归一化**、**section/summary 输出 DTO 化**、**输入 DTO 解析为核心选项**。

#### section_to_dto

把 `ai_core::sections::Section` 转为协议 `Section`。字段一一映射：`id`、`kind`（Equal/Insert/Delete/Change 四态枚举映射）、`left`/`right`（可选的 `LineRange`）、`important`（Important/Unimportant/Ignored 三态）、`inline`（NotComputed/Partial/Full 三态）。注意文档注释指出 `importance P0 恒 Important`，即核心侧 P0 重要性模型默认全重要。

#### summary_to_dto

把 `ai_core::DiffSummary` 转为协议 `DiffSummary`，包含 `section_count`、`equal_sections`、`insert_sections`、`delete_sections`、`change_sections`、`equal_lines`、`inserted_lines`、`deleted_lines`。这是 UI 统计栏的数据源。

#### text_options_from_dto

把 `TextDiffOptions` 转成 `ai_core::TextDiffOptions`。`algo` 走四路映射（Standard/Myers/Patience/Histogram），`whitespace` 走三路映射（Significant/IgnoreAmount/IgnoreAll），`ignore_case` 与 `ignore_eol_style` 透传。**缺省策略**：`inline` 与 `rules` 取 `ai_core` 的 `Default::default()`，即由核心域提供默认值，而不需要 UI 显式补全。

#### side_from_dto / side_to_dto

左右两侧的 Double-Direction 转换器，配合 `char_range_to_dto`、`line_keys_entry` 使用。

#### inline_span_to_dto / inline_line_diff_to_dto

P3 行内差异的传输结构。`InlineSpanDto` 包含可选的 `left`/`right` `CharRange` 与 `InlineSpanKind`（Equal/Replace/Insert/Delete）；`InlineLineDiffDto` 包含两侧行号、`spans` 序列、`truncated` 标志。

#### importance_from_dto

`ImportanceOptionsSpec` → `ImportanceOptions`，六字段（leading/embedded/trailing ws、case、eol style、encoding）**全部一一对应且无缺省覆盖**，注释明确"缺省值与 core 默认一致"。

#### manual_from_dto

把 `TextManualAlignSpec` 转成 `ManualAlignOptions`。其中 `align_anchors`、`isolate`、`ignore` 都是 side+range 三元组集合，内部用闭包 `side_range` 复用 `side_from_dto` 与 `LineRange::new`。`skew_tolerance`、`proximity_match`、`never_align_important` 原样透传。注释指出"偏斜容差 0 由 core effective_skew 取默认"，即 0 表示"使用核心默认"，不做特殊处理。

#### 其他辅助映射

- `line_keys_entry`：生成 `LineKeysEntry`（side + 行号 + raw key + importance key），双键计算的数据源。
- `syntax_item_to_spec` / `syntax_item_from_spec`：语法项 Text/Delimited/List/Column/RowTitle 五种变体的双向映射。
- `format_to_spec` / `format_from_spec`：文件格式到 `FileFormatSpec` 的双向映射，注意 `format_from_spec` 中 `weights` 硬编码为 `Vec::new()`、`encoding` 为 `None`。
- `rule_layer_to_spec` / `rule_layer_from_spec`：规则层 `compare` + `unimportant_elements`。
- `compare_rules_to_spec` / `compare_rules_from_spec`：对比规则的 Optional 双向映射，缺失字段回落 `CompareRules::default()`。
- `effective_rules_to_spec`：会话期生效规则导出。
- `rules_spec_to_core`：text/open params.rules → `(ImportanceOptions, Option<Vec<String>>)`, None = 不启用语法折叠。

**本节来源**
- [mapping.rs:1-130](file://engine/ai-engine/src/mapping.rs#L1-L130)
- [mapping.rs:130-210](file://engine/ai-engine/src/mapping.rs#L130-L210)
- [mapping.rs:200-450](file://engine/ai-engine/src/mapping.rs#L200-L450)

### 错误映射链

两条主干错误转换函数把底层错误统一收口为带领域码的 `RpcErrorObject`：

| 函数 | 输入 | 关键错误码 |
| --- | --- | --- |
| `vfs_error_to_rpc` | `&VfsError` | `PATH_NOT_FOUND`、`INVALID_PARAMS`、`INVALID_ENCODING`、`REQUEST_CANCELLED`、`INTERNAL_ERROR`、`SESSION_EXISTS` |
| `dir_scan_error_to_rpc` | `&ai_dir::DirScanError` | 委托 `vfs_error_to_rpc`，另有 `ROOT_NOT_FOUND`、`CONTENT` |

`vfs_error_to_rpc` 的映射策略是"按语义分组"：不存在/非目录/非文件都统一回到 `PATH_NOT_FOUND`，便于 UI 用单一弹窗处理路径问题；编码类错误（InvalidEncoding / Encoding）统一回 `INVALID_ENCODING`；`AlreadyExists` 映射到 `SESSION_EXISTS` 以表达"会话/目标冲突语义族"；`Cancelled` 精确回 `REQUEST_CANCELLED`，这是取消通路的最终出口。

`dir_scan_error_to_rpc` 对外暴露 `RootNotFound(side, path)`，保留 `side` 信息以便 UI 标注左右根；`Content(m)` 回 `INTERNAL_ERROR`，表示内容比较阶段失败。

**本节来源**
- [mapping.rs:12-60](file://engine/ai-engine/src/mapping.rs#L12-L60)

### 调用关系总图

下图把完整的请求生命周期串联起来：

```mermaid
flowchart LR
    A["请求 JSON 文本<br/>stdin"] --> B["read_loop 解析<br/>server.rs"]
    B --> C["process_request 串行链<br/>server.rs"]
    C --> D["dispatch match 路由<br/>handlers.rs"]
    D --> E["具体 handler 函数<br/>handlers.rs"]
    E --> F["mapping 参数解析 / DTO 转换<br/>mapping.rs"]
    F --> G["core/vfs/dir 调用<br/>ai_core / ai_dir / ai_vfs"]
    G --> H["Handled 封装结果"]
    H --> I["send_outbound<br/>Outbound::Response / Notification"]
    I --> J["outbound.OutboundTx 有界队列<br/>outbound.rs"]
    J --> K["writer_task 写出到 stdout NDJSON"]
    K --> L["UI 消费"]
```

**图表来源**
- [server.rs:200-460](file://engine/ai-engine/src/server.rs#L200-L460)
- [handlers.rs:121-165](file://engine/ai-engine/src/handlers.rs#L121-L165)
- [outbound.rs:1-120](file://engine/ai-engine/src/outbound.rs#L1-L120)

**本节来源**
- [server.rs:380-460](file://engine/ai-engine/src/server.rs#L380-L460)
- [handlers.rs:121-165](file://engine/ai-engine/src/handlers.rs#L121-L165)

## 依赖关系分析

`dispatch` 路由与 mapping 层的依赖方向是单向的：**handlers → mapping → ai_core / ai_protocol**，不允许反向引用。

```mermaid
graph TB
    subgraph "ai-protocol"
        Types["types.rs<br/>CANCELLABLE_METHODS"]
        Error["error.rs<br/>codes::*"]
        Rpc["RpcErrorObject"]
    end

    subgraph "ai-engine"
        Handlers["handlers.rs<br/>dispatch / HandlerCtx"]
        Mapping["mapping.rs<br/>error + DTO maps"]
        Server["server.rs<br/>process_request"]
        Outbound["outbound.rs<br/>OutboundTx"]
        Batch["batch.rs"]
        PumpMod["pump.rs"]
    end

    subgraph "ai-core / ai-dir / ai-vfs"
        Core["ai_core::*"]
        Dir["ai_dir::*"]
        Vfs["ai_vfs::*"]
    end

    Handlers --> Mapping
    Handlers --> Types
    Handlers --> Batch
    Handlers --> PumpMod
    Handlers --> Core
    Handlers --> Dir
    Handlers --> Vfs
    Mapping --> Error
    Mapping --> Rpc
    Mapping --> Core
    Mapping --> Vfs
    Server --> Handlers
    Server --> Outbound
    Outbound --> Server
```

**图表来源**
- [handlers.rs:1-30](file://engine/ai-engine/src/handlers.rs#L1-L30)
- [mapping.rs:1-12](file://engine/ai-engine/src/mapping.rs#L1-L12)
- [types.rs:400-430](file://engine/ai-protocol/src/types.rs#L400-L430)

**本节来源**
- [handlers.rs:1-30](file://engine/ai-engine/src/handlers.rs#L1-L30)
- [mapping.rs:1-12](file://engine/ai-engine/src/mapping.rs#L1-L12)

## 性能考量

出站队列的容量设计是这段代码最重要的性能特性：

- `OUTBOUND_CAPACITY = 128` 条消息，单条最大行数由 `max_batch_rows` 控制，两者相乘即内存上界。
- 满载时生产者**阻塞等待**（不丢消息、不合并、不重排），并通过 `BACKPRESSURE_POLL = 100ms` 周期检查取消/关闭信号。
- `send_with_cancel` 对 pump 场景提供了会话级取消旗标，避免慢读者导致后台扫描永远阻塞。
- `Shutdown` 是进程级广播：请求链或 stdout 写入卡死超过有界时限时触发，解除所有阻塞的生产者。

因此，扩展点在于**批量大小**与**队列深度**两个维度：增大 `max_batch_rows` 可减少批次数量但推高单次内存峰值；增大 `OUTBOUND_CAPACITY` 可提高吞吐但提高峰值内存。

[本节为通用指导，不涉及具体文件分析]

## 故障排查指南

常见异常及其处理位置：

| 现象 | 根因线索 | 处理位置 |
| --- | --- | --- |
| `METHOD_NOT_FOUND(-32601)` | 请求方法不在 `dispatch` 的 match 分支中 | `handlers.rs` dispatch |
| `REQUEST_CANCELLED` | `CancelFlag` 已被置位，出现在 `vfs` 与 `dir_scan` 的错误映射 | `mapping.rs` → `codes::REQUEST_CANCELLED` |
| `SESSION_EXISTS` | 同一 sessionId 重复 open，或 vfs `AlreadyExists` | `handlers.rs` dir_open 前检查 / `mapping.rs` |
| `INTERNAL_ERROR` 含"handler panic" | handler 内抛异常未被兜底 | `server.rs` process_request 的 join 结果判断 |
| 引擎进程挂死、无法退出 | pump 持 `OutboundTx` 但未取消，writer 永久阻塞 | `server.rs` `cancel_all_dir_sessions` |
| 录制文件空白 | `--record` 目标创建失败，`Recorder::open` 返回错误供上层告警 | `server.rs` Recorder |

**本节来源**
- [server.rs:380-460](file://engine/ai-engine/src/server.rs#L380-L460)
- [mapping.rs:12-60](file://engine/ai-engine/src/mapping.rs#L12-L60)

## 结论

`dispatch` 与 `mapping` 构成了 ai-engine 协议层的双轴：**路由轴**负责把字符串方法名安全地分派到具体 handler，未匹配时返回明确的 `-32601`；**映射轴**负责把协议侧 DTO 与核心域模型互转，并统一把 VFS/dir 错误收敛为带领域码的 `RpcErrorObject`。二者共同遵循的两条硬契约是：

1. **出站顺序契约**：`Handled` 的三种形态决定了 response 必须在 notifications 之前入队；`WithDeferredPump` 保证后台 pump 只在本次应答与首批 delta 全部落盘后才启动。
2. **取消白名单契约**：`CANCELLABLE_METHODS` 是唯一事实源，`initialize` 自动生成 `cancel_methods`，`dispatch_cancel_methods_are_wired` 断言清单与 dispatch 分支一致，UI 据此门控取消 UI。

[本节为总结，不涉及具体文件分析]

## 附录：新增 method 的改动清单

面向高级开发者的扩展检查表。新增一个 RPC method 时，通常需要改动以下位置：

| # | 文件 | 改动内容 | 理由 |
| --- | --- | --- | --- |
| 1 | `ai-protocol/src/types.rs` | 在 `method` 模块追加常量（如 `MY_METHOD`） | 路由与能力表都从该常量表引用 |
| 2 | `engine/ai-engine/src/handlers.rs` | 在 `dispatch` 的 match 增加分支，转发到新 handler | 完成接线 |
| 3 | `engine/ai-engine/src/handlers.rs` | 编写 handler 函数（`parse_params` + 业务 + `Handled`） | 业务实现 |
| 4 | `engine/ai-engine/src/handlers.rs` | 若方法需取消，加入 `CANCELLABLE_METHODS` 并在 `initialize` 透出 | 白名单 + 能力上报 |
| 5 | `engine/ai-engine/src/handlers.rs` | 若有新的 `Session` 类型，扩展 `SessionMapInner` 与 `with_*_session` 辅助 | 会话存取 |
| 6 | `engine/ai-engine/src/mapping.rs` | 新增 DTO↔core 映射函数 | 参数与结果转换 |
| 7 | `engine/ai-engine/src/mapping.rs` | 如引入新错误码路径，补充 `vfs_error_to_rpc` / `dir_scan_error_to_rpc` | 错误收敛 |
| 8 | `ui/src/protocol/generated/` | 新增 TS DTO 类型（协议导出） | UI 侧可用 |
| 9 | 测试 | 在 `dispatch_cancel_methods_are_wired` 与 `CANCELLABLE_METHODS` 长度断言中校验 | 一致性回归 |

其中第 4 点是**最容易遗漏**的一处：只加 match 分支而不加白名单，会导致 `$/cancel` 发出去无效、UI 却可能展示取消按钮，形成"假能力"。

**本节来源**
- [handlers.rs:121-165](file://engine/ai-engine/src/handlers.rs#L121-L165)
- [handlers.rs:10490-10530](file://engine/ai-engine/src/handlers.rs#L10490-L10530)
- [types.rs:400-430](file://engine/ai-protocol/src/types.rs#L400-L430)
- [mapping.rs:12-60](file://engine/ai-engine/src/mapping.rs#L12-L60)