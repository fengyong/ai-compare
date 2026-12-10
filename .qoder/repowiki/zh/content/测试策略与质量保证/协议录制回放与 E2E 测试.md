# 协议录制回放与 E2E 测试

<cite>
**本文档引用的文件**   
- [main.rs](file://engine/ai-engine/src/main.rs)
- [pump.rs](file://engine/ai-engine/src/pump.rs)
- [replay_test.rs](file://tests/protocol_fixtures/replay_test.rs)
- [p9_rpc_test.rs](file://tests/p9_e2e/p9_rpc_test.rs)
- [Cargo.toml（测试）](file://tests/Cargo.toml)
- [mockTransport.ts](file://ui/src/ipc/mockTransport.ts)
- [mockEngine.ts](file://ui/src/ipc/mockEngine.ts)
- [mockDirContentCompare.test.ts](file://ui/src/ipc/mockDirContentCompare.test.ts)
- [mockEngine.test.ts](file://ui/src/ipc/mockEngine.test.ts)
- [mockMerge.test.ts](file://ui/src/ipc/mockMerge.test.ts)
- [mockMerge3.test.ts](file://ui/src/ipc/mockMerge3.test.ts)
- [mockTextEdit.test.ts](file://ui/src/ipc/mockTextEdit.test.ts)
- [mockDirOps.test.ts](file://ui/src/ipc/mockDirOps.test.ts)
- [reconnect.test.ts](file://ui/src/ipc/reconnect.test.ts)
- [sessionResync.test.ts](file://ui/src/ipc/sessionResync.test.ts)
- [reconnect.ts](file://ui/src/ipc/reconnect.ts)
- [sessionResync.ts](file://ui/src/ipc/sessionResync.ts)
- [engineProcess.ts](file://ui/src/ipc/engineProcess.ts)
- [package.json（UI）](file://ui/package.json)
- [e2e-engine.mjs](file://ui/scripts/e2e-engine.mjs)
- [build-app.sh](file://scripts/build-app.sh)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能与稳定性考虑](#性能与稳定性考虑)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)
10. [附录：录制回放命令写法](#附录录制回放命令写法)

## 引言

本仓库把「协议正确性」分成了三层保障：

- **第一层是确定性回放**：`ai-engine` 用 `--record <file>` 把 stdin/stdout 的 NDJSON 帧双向记录，`tests/protocol_fixtures/replay_test.rs` 先跑一次引擎得到录制文件，再拿其中 `in` 行重放第二个引擎实例，断言两次出站序列逐字一致。它同时承担回归基线职责——`UPDATE_GOLDEN=1 cargo test ... protocol_replay` 可重新固化 fixture。
- **第二层是真实二进制端到端**：`tests/p9_e2e/p9_rpc_test.rs` 启动真实 `ai-engine --stdio` 进程，走 `initialize → table/open → hex/open → text/patch/apply → dir/execute → shutdown` 全链路，验证能力位、响应结构与落盘效果。
- **第三层是 UI 侧 mock 传输基座与恢复语义**：`MockTransport` + `MockEngine` 组成进程内伪 stdio，覆盖 dir、text、merge、merge3、edit、compareContent 等方法的同形契约；`reconnect.ts` / `sessionResync.ts` 则用状态机守护「崩溃 → 自动重启一次 → resync 或降级重放」。

对非专业读者而言，可以这样理解：**录制回放是把「引擎如何对话」拍成视频然后重播验真，E2E 是拉上真实引擎跑一遍完整剧本，mock 则是保证开发流程不依赖外部程序也能持续验证逻辑。**

## 项目结构

围绕目标的主题，涉及的关键文件可分为四类：

| 类别 | 关键文件 | 职责 |
| --- | --- | --- |
| 引擎录制入口 | `engine/ai-engine/src/main.rs` | 解析 `--stdio/--record/--log-level`，构建 tokio 运行时并进入 `server::run_stdio` |
| 异步推送泵 | `engine/ai-engine/src/pump.rs` | 目录模型增量推送到出站通道，带取消与退避控制 |
| 协议回放夹具 | `tests/protocol_fixtures/replay_test.rs` | 录制 + 回放 + 归一化 + golden 比对 |
| 真实引擎 E2E | `tests/p9_e2e/p9_rpc_test.rs`、`ui/scripts/e2e-engine.mjs` | 按 id 取应答，断言 P9 能力位与协议形状 |
| UI mock 基座 | `ui/src/ipc/mockTransport.ts`、`ui/src/ipc/mockEngine.ts` | 进程内双向桥接演示引擎 |
| UI mock 用例集 | `ui/src/ipc/mock*.test.ts` | 按方法族划分契约回归 |
| 网络恢复 | `ui/src/ipc/reconnect.ts`、`ui/src/ipc/sessionResync.ts` 及对应测试 | 状态机 + 会话恢复策略 |

```mermaid
graph TB
    subgraph "Rust 集成测试"
        Replay["协议回放<br/>replay_test.rs"]
        E2E["P9 RPC 端到端<br/>p9_rpc_test.rs"]
    end

    subgraph "ai-engine 进程"
        Main["主入口<br/>main.rs"]
        Pump["目录增量泵<br/>pump.rs"]
        Stdio["NDJSON JSON-RPC"]
    end

    subgraph "UI 演示栈"
        Transport["演示传输<br/>mockTransport.ts"]
        Engine["演示引擎<br/>mockEngine.ts"]
        Tests["演示用例集合"]
    end

    subgraph "恢复机制"
        Policy["重连策略<br/>reconnect.ts"]
        Resync["会话恢复<br/>sessionResync.ts"]
    end

    Replay --> Main
    E2E --> Main
    Transport --> Engine
    Transport --> Stdio
    Engine --> Test["mock*.test.ts"]
    Policy --> Resync
    Resync --> Engine
```

**图表来源** 
- [main.rs:1-101](file://engine/ai-engine/src/main.rs#L1-L101)
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)
- [replay_test.rs:1-262](file://tests/protocol_fixtures/replay_test.rs#L1-L262)
- [mockTransport.ts:1-51](file://ui/src/ipc/mockTransport.ts#L1-L51)

**章节来源**
- [main.rs:1-101](file://engine/ai-engine/src/main.rs#L1-L101)
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)
- [replay_test.rs:1-50](file://tests/protocol_fixtures/replay_test.rs#L1-L50)

## 核心组件

### ai-engine 的 `--record` 录制链路

`main.rs` 通过 `parse_args()` 把 `--record <file>` 转成 `ServerOptions.record_path`；若缺失路径则打印错误并以退出码 2 结束。随后用 multi-thread tokio 运行时调用 `server::run_stdio(opts)`，并在异常时记录日志。

值得注意的行为是运行时的关闭策略：如果 reader 不再消费 stdout，最后一次 `write` 会停在管道缓冲区上，而默认 drop 会无限等待 blocking 线程池，表现为「逻辑已退出但进程挂住」。为此代码设置 300ms `shutdown_timeout`，使残留写线程在超时被系统终止。

录制本身由服务器层消费 `ServerOptions.record_path`，并把入站与出站 NDJSON 行追加到同一文件，每行形如 `{ dir, msg }`，`dir` 为 `in` / `out`。`pump.rs` 的注释还明确了输出消息的顺序约定：`rev` 单调递增，`upsert` 幂等；`dir/delta` 与进度通知可能交错出现，客户端不能只靠数组下标找应答。

**章节来源**
- [main.rs:14-101](file://engine/ai-engine/src/main.rs#L14-L101)
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)

### 录制回放用例的结构

`replay_test.rs` 的文件头注释已经把整个流程写成四条步骤：驱动一次引擎会话并用 `--record` 记录双向 NDJSON；用其中的 inbound 行重放第二个引擎实例；断言两次出站序列一致；与固化的录制 fixture 做归一化后比对。

`session_inputs()` 构造的语料依次覆盖：

| 序号 | 请求 | 覆盖点 |
| --- | --- | --- |
| 1 | `initialize` | 能力协商 |
| 2 | `dir/open` | 目录模型会话（`depth=1`、`mtimeToleranceSec=2`、`contentCompare=always`） |
| — | `$/cancel` | 无在途请求时的 no-op |
| 3–5 | `text/open`、`text/sections`、`session/close` | 文本会话生命周期 |
| 6 | `text/open` | 一侧文件不存在路径 |
| 7–9 | `dir/open`（含 `displayFilter`）+ `dir/expand` + close | P2 模型路径与树展开 |
| 10–13 | `text/open` + 三次 `text/lines` | 分页回退 |
| 14–15 | `text/sections` + `text/inlineDiff(sectionId=1)` | P3 懒计算 |
| 16 | `text/inlineDiff(sectionId=99)` | 未知 section → INVALID_PARAMS |
| 17–18 | 带 `withKeys=true` 与 `importance.caseUnimportant=true` 的 `text/sections` | ImportanceUpdate 通知路径 |
| 19 | `session/close` | 会话清理 |
| 20–24 | `text/merge3/open`、`sections`、`decide`、`output`、close | P7 三路合并录制面 |
| 25 | `shutdown` | 优雅关闭 |

回放时，`strip_async_progress()` 会过滤掉异步推送的 `dir/progress` 通知，因为 ADR-004 放宽了顺序约束、相对位置跨运行不一定一致；测试另行断言两轮 `dir/progress` 计数相同。之后对全部出站消息做左右路径 token 化，并与 `harness::fixtures_dir().join("session1.record.ndjson")` 比较。

**章节来源**
- [replay_test.rs:1-120](file://tests/protocol_fixtures/replay_test.rs#L1-L120)
- [replay_test.rs:120-262](file://tests/protocol_fixtures/replay_test.rs#L120-L262)

### 真实引擎 P9 RPC 端到端

`p9_rpc_test.rs` 的顶层注释说明它针对的是真实 `ai-engine` 二进制，并且特别指出 `dir/execute` 是 P6 提案接线验收：执行落盘后引擎应 rescan 目录会话并推送 `dir/delta`（removals 与 upserts 都需幂等追平）。

由于应答和通知混在 stdout 中，测试提供 `resp_by_id(outputs, id)`，通过 `id` 字段查找应答而不是靠数组位置。测试场景包括：

- 用临时目录创建 CSV 与二进制对比语料、以及 `t.txt` 补丁；
- 发送 `table/open → table/sections`、`hex/open → hex/bytes`；
- 以 `dryRun=true` 与 `dryRun=false` 两种模式发 `text/patch/apply`，并重放一次应返回 `alreadyApplied`；
- `dir/open(lazyScan=true)` → `dir/execute(dryRun=false)` → `dir/execute` 执行后的 delta 推送；
- `session/close` 与 `shutdown`。

断言重点集中在 initialize 能力位（`tableCompare`、`hexCompare`、`patchApply`、`dirExecute`）、table 行分类、hex 字节块统计、hex 列与 ASCII 侧栏、以及 patch 的 apply 语义。

**章节来源**
- [p9_rpc_test.rs:1-200](file://tests/p9_e2e/p9_rpc_test.rs#L1-L200)

### UI mock 传输层与演示引擎

`mockTransport.ts` 实现 `Transport`，构造函数里把自身 `deliver` 挂到 `MockEngine.attach`；每次收到 `line` 都用 `queueMicrotask` 投递给监听器，以保持和真实 stdio 「请求先进队、应答后到达」一致的异步时序假设，同时避免请求—应答在同一栈重入。`send(line)` 也经 `queueMicrotask` 投递，模拟跨进程边界。`stop()` 调用 `engine.dispose()` 并触发 `closeHandler('演示引擎已关闭')`。

`mockEngine.ts` 是整个演示协议子集的实现主体，其文档注释声明了三件事：

1. 用途是浏览器 `pnpm dev` 体验和 Tauri 中引擎缺失时的优雅降级；
2. 明确这是演示实现，不参与测试断言与 golden 口径，协议正确性以真实引擎 + 录制回放为准；
3. 方法与 `handlers.rs` 的 P0 子集严格对齐，错误码与 `error.rs` 一致，并向外扩展了 P3/P8/P9/P6 的同形模拟面。

它的内部数据结构分为 `MockDirSession`（树行、名称过滤、显示状态、内容比较方法、手动比较覆盖）、`MockTextSession`（两侧行、sections、summary、版本号、标签、编码、末尾换行标记）和 `MockMergeSession`（扫描行快照 + 计划/执行落盘对象），错误码常量与引擎完全对齐。

**章节来源**
- [mockTransport.ts:1-51](file://ui/src/ipc/mockTransport.ts#L1-L51)
- [mockEngine.ts:1-140](file://ui/src/ipc/mockEngine.ts#L1-L140)

## 架构总览

录制回放与 E2E 的关系可以用如下流程图表示：

```mermaid
flowchart TD
    Fixtures["协议回放输入<br/>session_inputs()"] --> RunA["第一次运行：--record<br/>生成 session1.record.ndjson"]
    RunA --> Record["NDJSON 记录文件<br/>in/out 双向帧"]
    Record --> Parse["解析 in 与 out 两路"]
    Parse --> RunB["第二次运行：<br/>in 行逐字重放"]
    RunB --> Compare["剥离 dir/progress 后逐字比对"]
    Compare --> Golden["与固化 fixture 归一化比对"]

    Inputs["P9 RPC 输入"] --> Spawn["spawn ai-engine --stdio"]
    Spawn --> P9["真实引擎：initialize → table/hex/patch/dir"]
    P9 --> Assert["按 id 断言能力位与响应"]

    Dev["开发者与浏览环境"] --> Transport["MockTransport"]
    Transport --> Demo["MockEngine 同形实现"]
    Demo --> MockTests["各 mock*.test.ts 回归"]
```

**图表来源**
- [replay_test.rs:1-120](file://tests/protocol_fixtures/replay_test.rs#L1-L120)
- [p9_rpc_test.rs:1-200](file://tests/p9_e2e/p9_rpc_test.rs#L1-L200)
- [mockTransport.ts:1-51](file://ui/src/ipc/mockTransport.ts#L1-L51)
- [e2e-engine.mjs:1-110](file://ui/scripts/e2e-engine.mjs#L1-L110)

### 端到端调用时序

```mermaid
sequenceDiagram
    participant Client as "Rust 测试"
    participant Stdio as "ai-engine --stdio"
    participant Pump as "目录泵 pump.rs"
    participant Disk as "工作目录"

    Client->>Stdio: NDJSON initialize
    Stdio-->>Client: {result: capabilities}
    Client->>Stdio: dir/open(left, right, depth)
    Stdio-->>Client: {sessionId, rowCount, scanState}
    Pump->>Stdio: dir/delta(批次 + hasMore)
    Pump->>Stdio: dir/progress(phase)
    Stdio-->>Client: 通知流
    Client->>Stdio: dir/execute(dryRun=false)
    Note over Disk: 实际执行 copy/delete
    Pump->>Stdio: dir/delta(rescan 后追平)
    Client->>Stdio: session/close
    Client->>Stdio: shutdown
    Stdio-->>Client: 关闭
```

**图表来源**
- [main.rs:63-101](file://engine/ai-engine/src/main.rs#L63-L101)
- [pump.rs:18-133](file://engine/ai-engine/src/pump.rs#L18-L133)
- [p9_rpc_test.rs:120-200](file://tests/p9_e2e/p9_rpc_test.rs#L120-L200)

## 详细组件分析

### 回放算法的判定流程

回放不是简单 diff，而是做了三重归一化：过滤异步 `dir/progress`、token 化路径、再与固化快照比对。

```mermaid
flowchart TD
    Start(["开始 record_then_replay_is_identical"]) --> Build["harness::build_corpus()"]
    Build --> RecordPath["写入临时 --record 路径"]
    RecordPath --> RunA["harness::run_engine(inputs, Some(record))"]
    RunA --> Exists{"记录文件是否存在？"}
    Exists -->|否| Fail["panic：--record 未产生文件"]
    Exists -->|是| ParseLines["按空行拆分，读取 dir/msg"]
    ParseLines --> Split["按 dir=in/out 分成 in_lines 与 out_lines"]
    Split --> AssertLen{"in_lines.length == inputs.length ?"}
    AssertLen -->|否| LenFail["断言失败：录制遗漏请求"]
    AssertLen -->|是 --> RunB["harness::run_engine(in_lines, None)"]
    RunB --> Strip["strip_async_progress(out_a / out_b)"]
    Strip --> Equal{"两段出站相等？"}
    Equal -->|否| ProgressDiff["输出协议漂移，逐消息定位"]
    Equal -->|是 --> Count["分别计数 dir/progress"]
    Count --> Tokenize["normalize 替换左右路径"]
    Tokenize --> Snapshot["assert_matches_snapshot(fixture)"]
    Snapshot --> Done(["用例通过"])
```

**图表来源**
- [replay_test.rs:60-160](file://tests/protocol_fixtures/replay_test.rs#L60-L160)

**章节来源**
- [replay_test.rs:50-160](file://tests/protocol_fixtures/replay_test.rs#L50-L160)

### 目录泵的状态与背压

`pump.rs` 的 `spawn` 负责把 `DirModel` 的增量推出去，它是回放确定性的主要不确定性来源，因此被专门用于“仅比计数”而非逐条比较。

它的要点包括：

- 虚拟初值设为 `Running`，保证即使首轮已完成也推送一次终态进度事件；
- 循环中首先检查模型的 `cancel_token`；置位后会排空剩余增量，再发出 `Cancelled` 通知并退出；
- 使用 150ms 轮询周期等待 `model.notified()`，这样关闭/取消不需要恰好收到通知也能生效；
- 只有 phase 变化时才推送 `dir/progress`；
- `drain()` 通过 `batch_rows(max_batch_rows)` 分批，首包携带 removals 与 `scan_errors`，后续包不带；
- 所有出站发送都是 `send_with_cancel(..., &cancel)`，因此慢读者导致队列满载也不会卡死进程。

这意味着：回放断言必须跳过 `dir/progress`，因为它只在“阶段发生变化”时推送，取决于后台调度时机。

**章节来源**
- [pump.rs:1-133](file://engine/ai-engine/src/pump.rs#L1-L133)

### UI mock 类型与实现类图

```mermaid
classDiagram
    class MockTransport {
        -stopped : boolean
        -lineHandler
        -closeHandler
        +constructor(engine)
        +start() Promise
        +send(line) void
        +onMessage(handler) void
        +onClose(handler) void
        +stop() Promise
        -deliver(line) void
    }

    class MockEngine {
        +constructor()
        +attach(fn) void
        +dispose() void
        +receive(line) void
    }

    class MockDirSession {
        +id string
        +treeRows DirRow[]
        +nameFilter
        +displayFilter
        +suppress boolean
        +flat boolean
        +contentMethod ContentCompareMethod
        +contentOverrides Map
    }

    class MockTextSession {
        +id string
        +leftLines string[]
        +rightLines string[]
        +sections Section[]
        +summary DiffSummary
        +rev number
        +leftPath string
        +rightPath string
        +modified object
        +openParams string
        +encoding string
        +trailingEol object
    }

    class MockMergeSession {
        +id string
        +rows DirMergeRow[]
        +outputPath string
    }

    MockTransport --> MockEngine : "构造函数 attach"
    MockEngine --> MockDirSession : "持有多个"
    MockEngine --> MockTextSession : "持有多个"
    MockEngine --> MockMergeSession : "持有多个"
```

**图表来源**
- [mockTransport.ts:1-51](file://ui/src/ipc/mockTransport.ts#L1-L51)
- [mockEngine.ts:1-140](file://ui/src/ipc/mockEngine.ts#L1-L140)

**章节来源**
- [mockTransport.ts:1-51](file://ui/src/ipc/mockTransport.ts#L1-L51)
- [mockEngine.ts:1-140](file://ui/src/ipc/mockEngine.ts#L1-L140)

### mock 测试套件的作用与复用方式

| 文件 | 验证面 | 复用模式 |
| --- | --- | --- |
| `mockDirContentCompare.test.ts` | R3-16 三方式与手动比较五态结果；行为与 `ai-dir::verdict` 对齐 | 通过 `dir/open` 收集 `dir/delta` 后调 `dir/compareContent`，再校验 upsert 回推 |
| `mockEngine.test.ts` | P0 基础方法族：`dir/open`、`text/open`、`text/lines` 分页、`text/inlineDiff`、session/close 幂等与 410 | 每个 describe 用 `newClient()` 构造引擎和客户端，最后统一 `client.close()` |
| `mockMerge.test.ts` | P8 `dir/mergeScan`/`dir/mergePlan`/`dir/mergeExecute`；目录决策继承、部分成功、日志详情 | 先用 `openMerge` 建立会话，再用 `find(rows, relPath)` 查行 |
| `mockMerge3.test.ts` | P7 `text/merge3/open`/`sections`/`decide`/`output`；六种动作族、批量提交、`manual` 编辑 | 封装 `openMerge3`/`sections`/`output` 三步助手 |
| `mockTextEdit.test.ts` | R3-18 `text/edit` 增量重 diff；重复 open 幂等、单文件会话、越界原子批 | 用 clipboardStore.registerText 生成文本句柄 |
| `mockDirOps.test.ts` | P6 `dir/expand`、`dir/filter`、`dir/operate`、`dir/execute`；平铺/抑制/强制重扫语义 | `openSession()` 统一打开并收集全部 upsert |

这些用例的共同模式是：`newClient()` → 发起请求 → 用 onMessage/on 订阅通知 → 断言结果 → `client.close()`。这保证了每个测试隔离自己的引擎实例，也避免了跨测污染会话表。

**章节来源**
- [mockDirContentCompare.test.ts:1-141](file://ui/src/ipc/mockDirContentCompare.test.ts#L1-L141)
- [mockEngine.test.ts:1-200](file://ui/src/ipc/mockEngine.test.ts#L1-L200)
- [mockMerge.test.ts:1-200](file://ui/src/ipc/mockMerge.test.ts#L1-L200)
- [mockMerge3.test.ts:1-200](file://ui/src/ipc/mockMerge3.test.ts#L1-L200)
- [mockTextEdit.test.ts:1-200](file://ui/src/ipc/mockTextEdit.test.ts#L1-L200)
- [mockDirOps.test.ts:1-200](file://ui/src/ipc/mockDirOps.test.ts#L1-L200)

### 重连横幅状态机

`reconnect.ts` 暴露的 `ReconnectPolicy` 是一个纯状态机，对外可见状态为 `ok` / `reconnecting` / `resyncing` / `degraded` / `failed`，最大自动重启次数由 `MAX_AUTO_RESTARTS = 1` 给出。

```mermaid
stateDiagram-v2
    [*] --> Ok
    Ok --> Reconnecting : "onDisconnect"
    Reconnecting --> Resyncing : "beginRestart + onConnected"
    Reconnecting --> Failed : "onFailed"
    Resyncing --> Ok : "onResynced"
    Failed --> Reconnecting : "manualRetry"
    degraded --> Ok : "settled('ok')"
    degraded --> Failed : "settled('failed')"
    Reconnecting --> Reconnecting : "onDisconnect 去重"
```

**图表来源**
- [reconnect.ts:1-119](file://ui/src/ipc/reconnect.ts#L1-L119)

关键规则包括：

- 在 `reconnecting` 或 `resyncing` 再次收到 `onDisconnect` 会被忽略，起到抖动去重；
- `onDisconnect()` 会把本次 burst 的重启计数清零，`beginRestart()` 才真正计入；
- `onConnected()` 只能在 `reconnecting` / `degraded` / `failed` 三个状态进入 `resyncing`；
- `onResynced()` 把计数归零，允许下一轮自动重启；
- `manualRetry()` 清空计数并回到 `reconnecting`，供横幅按钮触发；
- `settled()` 用于切演示引擎等不可恢复终态。

辅助函数 `isMethodNotFound` 判断 `-32601`，作为「引擎未实现某方法」的门控条件，驱动 UI 切换到全量重放路径。

**章节来源**
- [reconnect.ts:1-119](file://ui/src/ipc/reconnect.ts#L1-L119)
- [reconnect.test.ts:1-75](file://ui/src/ipc/reconnect.test.ts#L1-L75)

### 会话恢复流程

`sessionResync.ts` 的 `resyncSessions` 遍历登记的会话映射，逐个尝试 `io.resync(sessionId)`；成功则广播 `mode='resync'` 且新旧句柄相同，失败则分配新句柄、从旧键删除后再以新键登记，广播 `mode='replay'`。

这解决了此前 bug：`TrackedSession.kind` 只接受 `dir/text`，`picture/table/hex/merge/merge3` 从不登记，所以引擎崩溃后这些视图仍然持失效句柄，后续请求全部返回 410 / 411。`sessionResync.test.ts` 用 7 种 kind 的 `it.each` 直接覆盖了这个回归点。

恢复策略中的容错设计是「按会话隔离」：某个会话 `resync` 抛错只会让它走 replay，不会中断其余会话的恢复。同时测试还覆盖了登记顺序语义 —— `Map` 迭代顺序决定恢复顺序，空映射不广播任何结果。

**章节来源**
- [sessionResync.ts:1-48](file://ui/src/ipc/sessionResync.ts#L1-L48)
- [sessionResync.test.ts:1-152](file://ui/src/ipc/sessionResync.test.ts#L1-L152)

### 端到端脚本如何启动真实引擎

`ui/scripts/e2e-engine.mjs` 是 Node 脚本形态的 E2E 工具，默认从仓库根 `target/debug/ai-engine` 取二进制。它的 `EngineClient` 用 `child_process.spawn(ai-engine, ['--stdio'])` 拉起进程，把 stdout 按 `\n` 切 NDJSON；遇到带 `id` 且有 `result` / `error` 的行就匹配 pending 队列，遇到带 `method` 的行派发给 `handlers`。

它的超时处理是 `Promise.race([this.exit, timer])`，5 秒超时后向 child 发 `SIGKILL`，避免 CI 被卡住的引擎进程拖死。缺失二进制时会打印「请先执行 `cargo build -p ai-engine`」并退出码 2。

配合 `package.json` 的 `e2e:engine` 脚本，可在 UI 工作区用 `pnpm e2e:engine` 启动，也可传入自定义引擎路径。桌面打包则由 `scripts/build-app.sh` 负责：先 `cargo build --release -p ai-engine`，再构建前端、打 Tauri bundle，并把引擎复制到 `.app/Contents/MacOS/ai-engine`，之后重建签名。

**章节来源**
- [e2e-engine.mjs:1-110](file://ui/scripts/e2e-engine.mjs#L1-L110)
- [package.json:1-61](file://ui/package.json#L1-L61)
- [build-app.sh:1-80](file://scripts/build-app.sh#L1-L80)

## 依赖关系分析

```mermaid
graph LR
    Cargo["tests/Cargo.toml"] --> Replay["protocol_replay"]
    Cargo --> P9["p9_e2e"]
    Cargo --> CLI["cli_matrix"]
    Cargo --> Golden["golden"]
    Cargo --> Matrix["各类 matrix 测试"]

    Replay --> Harness["ai-compare-tests lib"]
    P9 --> Harness

    Harness --> Protocol["ai-protocol"]
    Harness --> Core["ai-core"]
    Harness --> Dir["ai-dir"]
    Harness --> Vfs["ai-vfs"]
    Harness --> Tokio["tokio"]

    Transport["mockTransport.ts"] --> ProtoClient["protocol/client.ts"]
    MockEngine["mockEngine.ts"] --> ProtoTypes["protocol/types.ts"]
    MockEngine --> Inline["lib/inlineDiffCore.ts"]
    MockEngine --> LineDiff["lib/lineDiffCore.ts"]
    MockEngine --> Filters["views/folder-compare/dirFilters.ts"]
    Reconnect["reconnect.ts"] --> SessionResync["sessionResync.ts"]
    SessionResync --> EngineProc["engineProcess.ts"]
```

**图表来源**
- [tests/Cargo.toml:1-83](file://tests/Cargo.toml#L1-L83)
- [mockEngine.ts:1-140](file://ui/src/ipc/mockEngine.ts#L1-L140)
- [reconnect.ts:1-119](file://ui/src/ipc/reconnect.ts#L1-L119)
- [sessionResync.ts:1-48](file://ui/src/ipc/sessionResync.ts#L1-L48)

测试 crate 通过 `[dev-dependencies]` 引入 `ai-protocol`、`ai-core`、`ai-dir`、`ai-vfs`、`serde_json`、`tempfile`、`tokio`，并把每个独立测试用例注册为 `[[test]] entry`，便于 `cargo test -p ai-compare-tests --test protocol_replay` 这类精准运行。

UI 侧的依赖则集中在协议分层：`mockTransport.ts` 只依赖 `Transport` 接口，`mockEngine.ts` 依赖大量生成的 `types`，并通过 `lib/` 下的 `inlineDiffCore`、`lineDiffCore`、`clipboardStore`、`env` 以及 `views/folder-compare` 中的 `dirFilters` 与 `dirTree` 完成演示逻辑。这种边界使得演示引擎可以在不编译真实 Rust 引擎的前提下被 Vitest 运行。

**章节来源**
- [tests/Cargo.toml:1-83](file://tests/Cargo.toml#L1-L83)
- [mockEngine.ts:1-140](file://ui/src/ipc/mockEngine.ts#L1-L140)

## 性能与稳定性考虑

录制回放与 E2E 测试在性能上的几个关键点：

- **回放输入规模可控**。`replay_test.rs` 的语料固定来自 `harness::build_corpus()`，不会因机器差异增长，因而回放速度稳定。真正的开销在于第二次运行的目录扫描，这也是为什么进度通知被剥离后再比较。
- **目录泵有上限限制**。`pump.rs` 的 `max_batch_rows` 控制单批 upsert 数量，`dir/open` 后以 `hasMore=false` 收尾；`poll_interval` 是 150ms，既保证后台扫描推进，又避免无通知时无限忙轮询。
- **E2E 进程不挂死**。`main.rs` 设置了 300ms runtime shutdown 超时；`e2e-engine.mjs` 用 5 秒超时 + `SIGKILL` 保护，防止 `ai-engine --stdio` 没有消费 stdout 时测试永远不出结果。
- **UI mock 用微任务保持时序假设**。`mockTransport.ts` 的 `send` 和 `deliver` 都用 `queueMicrotask`，让引擎处理结果晚于当前调用点到达，符合真实管道缓冲行为，避免同栈测试拿到错误的顺序。
- **重试与去重降低震荡**。`reconnect.ts` 的 `onDisconnect` 在 `reconnecting`/`resyncing` 直接返回，`beginRestart` 后才计数，`onResynced` 才会重置计数。这避免连续断开重进多次自动重启。

优化建议：

- 若回放耗时明显上升，优先检查 `session_inputs()` 是否意外引入了更大目录语料；
- 如果 E2E 在慢磁盘上偶发超时，可增加 `EngineClient.request` 的 `timeoutMs` 默认值或单独给 `text/patch/apply` 等磁盘落盘请求加更长超时；
- 新增协议通知时，务必同步更新 `replay_test.rs` 的 strip 列表或改为计数比较，否则回放会因异步通知位置变化而波动。

[本节提供通用指导，不直接分析具体源文件]

## 故障排查指南

| 现象 | 可能原因 | 排查路径 |
| --- | --- | --- |
| `--record 未产生录制文件` | 引擎提前 panic 或未进入 `server::run_stdio` | 检查 `main.rs` 参数解析分支与日志级别环境变量；确认 `ServerOptions.record_path` 是否被写入 |
| 回放时 `录制应包含全部 inbound 请求` | 第一轮被 `session/close` 提前结束，或 engine harness 没有喂完 | 查看 `session_inputs()` 末尾是否是 `shutdown`；确认最后一次 `session/close` 前是否还有待处理请求 |
| `回放出站序列必须与首次运行逐字一致` 失败 | 新增异步通知未按进度计数比较；path/timestamp 未归一化 | 先缩小到 `strip_async_progress` 输出差异；再看 `normalize` 是否覆盖了新增字段 |
| `进度通知计数不一致` | 后端扫描被打断、IO 错误或并发竞争改变 phase 顺序 | 检查 `pump.rs` 中 `cancel.load(...)` 与 `model.phase()` 的比较顺序 |
| P9 E2E 报超时 | `target/debug/ai-engine` 未构建或进程被占用 | 运行前先 `cargo build -p ai-engine`；确认端口/管道未被残留进程占用 |
| `unknown method`（-32601）出现在恢复路径 | 新协议方法尚未接入引擎 | `reconnect.ts` 的 `isMethodNotFound` 会触发全量重放；检查 `engineProcess.ts` 的降级分支 |
| 崩溃后 picture/table/hex/merge/merge3 仍报 410 | 会话种类未在 `trackedSessions` 登记 | 核对 `sessionResync.ts` 遍历范围与 `engineProcess.ts` 的 `newSessionId` 前缀生成 |
| 二次崩溃后无法恢复 | 新句柄未回填登记表 | 检查 `resyncSessions` 的 catch 分支是否执行 `tracked.set(newId, t)` |
| 测试报告路径不同导致 snapshot 不一致 | Windows/macOS 路径分隔符 | 使用 `harness::normalize` 替换左右路径 token |
| `reconnect` 状态卡在 `reconnecting` | `onDisconnect` 被重复调用但未 `beginRestart` | 阅读 `reconnect.test.ts` 的抖动去重用例 |

**章节来源**
- [main.rs:14-101](file://engine/ai-engine/src/main.rs#L14-L101)
- [pump.rs:18-133](file://engine/ai-engine/src/pump.rs#L18-L133)
- [replay_test.rs:60-160](file://tests/protocol_fixtures/replay_test.rs#L60-L160)
- [reconnect.ts:1-119](file://ui/src/ipc/reconnect.ts#L1-L119)
- [sessionResync.ts:1-48](file://ui/src/ipc/sessionResync.ts#L1-L48)

## 结论

这套测试体系用三条互补的防线保证协议与体验：

1. **录制回放**把协议确定性变成可固化快照，新增方法面只需扩展 `session_inputs()` 并重新固化；
2. **P9 端到端**确保真实二进制在 table、hex、patch、dir execute 上的表现不会偏离协议形状，尤其是 `dir/execute` 落盘后 `dir/delta` 的幂等追平；
3. **UI mock 与恢复机制**让开发和回归不依赖外部引擎，同时用 `ReconnectPolicy` 的状态机与 `resyncSessions` 的降级重放兜住崩溃后的可视窗口。

维护时最重要的是记住：mock 只做契约一致性，不要用它推断引擎精度；真正需要精确的数值或 golden 输出应该落在 `tests/` 下的 Rust 用例中。

## 附录：录制回放命令写法

### 录制一次会话

```bash
ai-engine --stdio --record ./session1.record.ndjson
```

把标准输入作为 NDJSON 协议输入，标准输出写入同一文件。每条记录的格式为：

| 字段 | 取值 | 含义 |
| --- | --- | --- |
| `dir` | `in` | 这条帧来自进程 stdin，应原样喂给回放 |
| `dir` | `out` | 这条帧来自进程 stdout，回放时应与原 stdout 比对 |
| `msg` | JSON 对象 | 标准的 JSON-RPC 2.0 帧 |

若要调整日志输出等级，附加 `--log-level <level>`，可选 `error`、`warn`、`info`、`debug`、`off`；缺少参数或传入未知值都会打印用法并返回退出码 2。`--help` / `--version` 由入口直接打印，不进入运行路径。

### 运行协议回放测试

```bash
cargo test -p ai-compare-tests --test protocol_replay
```

这会先运行一次引擎生成临时录制，再以其中 inbound 帧重放并做 golden 比对。若你确认新变更下的新产物是正确的，可用：

```bash
UPDATE_GOLDEN=1 cargo test -p ai-compare-tests --test protocol_replay
```

重新固化 `tests/protocol_fixtures/session1.record.ndjson`。

### 运行 P9 端到端

```bash
cargo test -p ai-compare-tests --test p9_e2e
```

该用例会 spawn 真实 `ai-engine --stdio`，路径由 harness 决定。

UI 侧脚本可用于交互式验证：

```bash
cd ui && pnpm e2e:engine
# 或指定引擎路径
node scripts/e2e-engine.mjs ./target/debug/ai-engine
```

退出码 0 表示通过，1 表示断言失败，2 表示引擎二进制不存在。

### 快速定位回归点的操作顺序

1. 运行 `--test protocol_replay`，看失败是在 `录制应包含全部 inbound 请求`、`回放出站序列必须与首次运行逐字一致` 还是 `录制 fixture 一致`；
2. 若是第二条，先打印 `strip_async_progress(out_a)` 的差异；
3. 若是第三条，先运行 `UPDATE_GOLDEN=1` 观察 fixture 改动是否只是路径 token 化之外的语义变化；
4. 若协议形状变了，再跑 `--test p9_e2e`，通过 `resp_by_id` 断言定位是哪个 id 的请求/应答不对；
5. UI 侧只跑对应的 `mock*.test.ts` 分组，例如 `pnpm vitest src/ipc/mockMerge3.test.ts`；
6. 若问题发生在崩溃后恢复，先看 `reconnect.test.ts` 的阶段转换，再看 `sessionResync.test.ts` 的 kind 覆盖与 `mode` 字段。

**章节来源**
- [main.rs:14-50](file://engine/ai-engine/src/main.rs#L14-L50)
- [replay_test.rs:1-30](file://tests/protocol_fixtures/replay_test.rs#L1-L30)
- [tests/Cargo.toml:1-83](file://tests/Cargo.toml#L1-L83)
- [e2e-engine.mjs:1-110](file://ui/scripts/e2e-engine.mjs#L1-L110)