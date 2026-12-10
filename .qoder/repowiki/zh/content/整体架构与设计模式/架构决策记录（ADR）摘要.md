# 架构决策记录（ADR）摘要

<cite>
**本文引用的文件**
- [docs/03-架构设计文档.md](file://docs/03-架构设计文档.md)
- [ui/package.json](file://ui/package.json)
- [ui/src-tauri/tauri.conf.json](file://ui/src-tauri/tauri.conf.json)
- [ui/scripts/e2e-engine.mjs](file://ui/scripts/e2e-engine.mjs)
- [scripts/build-app.sh](file://scripts/build-app.sh)
- [engine/ai-engine/Cargo.toml](file://engine/ai-engine/Cargo.toml)
- [ui/src/protocol/jsonrpc.ts](file://ui/src/protocol/jsonrpc.ts)
- [ui/src/protocol/transport.ts](file://ui/src/protocol/transport.ts)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构](#项目结构)
3. [核心组件](#core-components)
4. [架构总览](#架构总览)
5. [详细决策记录（ADR-001 至 ADR-011）](#详细决策记录adr-001-至-adr-011)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 引言

本摘要基于《03-架构设计文档.md》第 2.4 节“关键架构决策记录”系统化梳理全部 11 项 ADR，并补充审批冻结机制、修订流程与后续新增 ADR 的登记位置。该章节以统一的"背景 / 选项 / 决策 / 后果"模板记录每一项工程取舍，同时承担冲突标注职责（C1~C5），是本项目从需求规格向实现落地的架构基线。所有技术选型均围绕 SRS 的 163 条需求与调研报告的结论展开，并在风险表（R1~R12）中标注了对应缓解措施。

## 项目结构

ADR 集中位于 `docs/03-架构设计文档.md` 的第 2.4 节；与 ADR 直接相关的外部证据包括：桌面发行构建脚本（`scripts/build-app.sh`）、Tauri 配置（`ui/src-tauri/tauri.conf.json`）、引擎包定义（`engine/ai-engine/Cargo.toml`）、前端协议传输层（`ui/src/protocol/jsonrpc.ts`、`ui/src/protocol/transport.ts`）以及端到端引擎探针脚本（`ui/scripts/e2e-engine.mjs`）。这些文件共同支撑 ADR-001（UI 框架）、ADR-003（JSON-RPC over stdio）、ADR-007（rclone sidecar）、ADR-008（CodeMirror 6）、ADR-011（桌面发行路径解析）等决策的工程落地。

```mermaid
flowchart TB
    subgraph ADR["架构设计文档（ADR 源）"]
        DOC["docs/03-架构设计文档.md<br/>第 2.4 节"]
    end
    subgraph 落地证据["工程落地证据"]
        CONF["ui/src-tauri/tauri.conf.json"]
        BUILD["scripts/build-app.sh"]
        ENGINE_PKG["engine/ai-engine/Cargo.toml"]
        JSONRPC["ui/src/protocol/jsonrpc.ts"]
        TRANS["ui/src/protocol/transport.ts"]
        E2E["ui/scripts/e2e-engine.mjs"]
    end
    DOC --> CONF
    DOC --> BUILD
    DOC --> ENGINE_PKG
    DOC --> JSONRPC
    DOC --> TRANS
    DOC --> E2E
```

**图示来源**
- [docs/03-架构设计文档.md:260-518](file://docs/03-架构设计文档.md#L260-L518)
- [scripts/build-app.sh](file://scripts/build-app.sh)
- [ui/src-tauri/tauri.conf.json](file://ui/src-tauri/tauri.conf.json)
- [ui/src/protocol/jsonrpc.ts](file://ui/src/protocol/jsonrpc.ts)
- [ui/src/protocol/transport.ts](file://ui/src/protocol/transport.ts)

**小节来源**
- [docs/03-架构设计文档.md:1-40](file://docs/03-架构设计文档.md#L1-L40)

## 核心组件

本节聚焦 ADR 涉及的五类能力：UI 运行时、引擎宿主形态、进程间通信、数据扫描与比较策略、持久化与分发。这些能力在文档中分别由 ADR-001、ADR-002、ADR-003、ADR-004、ADR-005、ADR-007、ADR-008、ADR-011 承担，并以 C1~C5 的冲突标注说明它们如何偏离或对齐输入文档。

| 能力域 | 对应 ADR | 关键约束 |
| --- | --- | --- |
| UI 框架 | ADR-001 | Tauri 2 + React/TS/TanStack Virtual；Electron 保底，前端零改动迁移 |
| 引擎语言与形态 | ADR-002 | Rust headless 库 + 独立进程双形态，CLI 直接链接无序列化开销 |
| 进程间协议 | ADR-003 | NDJSON 帧 + JSON-RPC 2.0，双向推送 + 批量回压 |
| 目录扫描与缓存 | ADR-004 | 有界并行、惰性展开、可视优先、SQLite stat/hash 缓存 |
| 会话持久化 | ADR-005 | 版本化单一 JSON 文档 + 原子写 + `.bak` |
| 正则引擎 | ADR-006 | `regex` 快速路径 + `fancy-regex` 回溯路径，杜绝 ReDoS |
| 远程 VFS | ADR-007 | rclone sidecar（仅 localhost），FTP 自研例外 |
| 文本编辑内核 | ADR-008 | CodeMirror 6 内核 + 自绘 diff 布局层 |
| 许可门控 | ADR-009 | 特性开关而非架构分叉，统一 `LicenseCapabilities` |
| BC 兼容边界 | ADR-010 | CLI 语义与脚本文法兼容，不承诺二进制数据格式双向互通 |
| 桌面发行 | ADR-11 | 复制 `ai-engine` 至 `Contents/MacOS` + 重签名，`AI_ENGINE_PATH` 解析顺序冻结 |

**小节来源**
- [docs/03-架构设计文档.md:260-518](file://docs/03-架构设计文档.md#L260-L518)

## 架构总览

下图展示 ADR 在整体五层逻辑架构中的落点：UI 层（ADR-001、ADR-008）通过协议层（ADR-003）调用引擎编排层（ADR-004、ADR-009），VFS 层提供本地与远程访问（ADR-007），会话持久化（ADR-005）横切多态宿主。

```mermaid
graph TB
    subgraph "UI 层"
        UI_FRAME["ADR-001<br/>Tauri 2 + React + TS"]
        EDIT_CORE["ADR-008<br/>CodeMirror 6"]
    end
    subgraph "协议层"
        PROTOCOL["ADR-003<br/>NDJSON + JSON-RPC"]
    end
    subgraph "引擎层"
        ORCH["ADR-004<br/>目录扫描策略"]
        LICE["ADR-009<br/>许可门控"]
        REGEX["ADR-006<br/>双正则引擎"]
    end
    subgraph "VFS 层"
        LOCAL["local + SQLite 缓存"]
        REMOTE["ADR-007<br/>rclone sidecar"]
    end
    subgraph "持久化与分发"
        SES["ADR-005<br/>单一 JSON + 原子写 + .bak"]
        DIST["ADR-011<br/>Contents/MacOS + 重签名"]
    end
    UI_FRAME --> PROTOCOL
    EDIT_CORE --> PROTOCOL
    PROTOCOL --> ORCH
    PROTOCOL --> LICE
    PROTOCOL --> REGEX
    ORCH --> LOCAL
    ORCH --> REMOTE
    SES --> ORCH
    DIST --> UI_FRAME
```

**图示来源**
- [docs/03-架构设计文档.md:260-518](file://docs/03-架构设计文档.md#L260-L518)

## 详细决策记录（ADR-001 至 ADR-011）

### ADR-001：UI 框架选型（Tauri 2 + React/TS + TanStack Virtual，Electron 为保底）

**背景**：SRS 要求 Win/macOS/Linux 三平台一致 UI，硬需求含 10 万+ 节点虚拟列表、GB 级文本视图、双/三窗格同步滚动以及可插拔异构视图（调研报告 4.2）。

**备选方案**：A Electron；B Tauri 2 + Web；C Qt/C++；D 纯 Native；E Flutter。

**最终决策**：**B**。前端框架选 **React 18 + TypeScript + TanStack Virtual + CodeMirror 6**，Monaco 仅作为可选降级组件。理由：调研报告决策矩阵与推荐结论、Rust 生态协同（similar/imara-diff/tree-sitter）、体积与内存接近"工具软件"质感。报告中 Electron（4.15）略高于 Tauri（4.10）的前提正是"引擎与 UI 分离"，因此接受该选择并保持可逆。

**后果 / 风险**：需应对三 WebView 差异（风险 R3）——渲染核心组件（虚拟列表、文本视图）必须做性能抽象并在 CI 三平台跑帧率回归；若 Linux WebKitGTK 不可接受，启动 Electron 保底路径，前端代码 100% 复用，仅替换壳层与引擎 spawn 方式（Node `child_process`）。这与 ADR-011 中"shells 解析顺序固定"形成互补：切换宿主时路径解析契约不受影响。

**小节来源**
- [docs/03-架构设计文档.md:260-284](file://docs/03-架构设计文档.md#L260-L284)

---

### ADR-002：引擎语言与形态（Rust headless 库 + 独立进程双形态）

**背景**：SRS 2.6 实测 BC 的 `BCSessions.xml`（类型化会话节点 + `TSessionFolder` 树 + `State` 子结构）、`BCState.xml`（MRU/窗口）、每次保存生成 `.bak`；FR-SES-001/003/006 的保存/默认值/作用域；FR-SET-001 便携模式。

**备选方案**：① 对齐 BC 的 XML（可互操作）；② 单一 JSON 文档；③ 每会话一文件的目录树；④ SQLite。

**最终决策**：**②**。`sessions.json`（`{version, folders:[...], sessions:[...]}`，节点结构与 BC XML 同构：类型化节点 + 嵌套文件夹 + `state` 子对象）与 `state.json`（MRU/窗口/更新检查状态）分置；写入用"临时文件 + rename"原子替换，成功后滚动一份 `.bak`。作用域继承（全局 → 类型默认 → 会话，FR-SES-006）在文档内以"设置对象只存覆盖项、读取时逐层合并"实现。

**后果 / 风险**：人可读、diff 友好、迁移简单；BC `BCSessions.xml` 的**只读导入器**列为 V2.0 交付（FR-SET-002 导入导出体系的一部分）；单文件在会话数极多（>2000）时读写性能需要基准看护（预期无忧：纯文本 < 5MB）。该决策同时是 ADR-005 的实现基础。

**小节来源**
- [docs/03-架构设计文档.md:260-293](file://docs/03-架构设计文档.md#L260-L293)

---

### ADR-003：JSON-RPC over stdio 与 NDJSON 帧

**背景**：需要一种经过验证、与宿主解耦、可调试可录制、支持双向推送与大内容分页的进程间协议，以支撑 LSP 式高频交互与 10 万项目录的数据搬运。

**备选方案**：Tauri IPC（绑定 Tauri，难以被 CLI/test/第三方复用）；gRPC（需要 protobuf 编译链路）；纯 JSON over TCP（端口协商复杂）；NDJSON + JSON-RPC 2.0 over stdio。

**最终决策**：**NDJSON + JSON-RPC 2.0 over stdio**。行分隔 JSON（每行一条消息，UTF-8，`\n` 分隔）可直接 `tee` 到日志用于回放测试（golden test 的协议级形态）；notification 天然支持引擎→UI 增量推送，request 侧预留 UI 请求；JSON-RPC 批量请求 + 引擎侧合并写入（约 16ms 或每 500 条 flush）控制序列化开销（风险 R9 缓解）。

**后果 / 风险**：协议本身即公开产品面，可被 CLI、测试框架、未来 VS Code 扩展或 CI 服务复用；握手 `initialize {clientInfo, protocolVersion}` 返回能力集（启用哪些视图类型 / 许可门控），UI 据此隐藏不可用视图。v1 保持纯 JSON，协议 v2 预留 CBOR 编码协商与共享内存通道。消息模型包含带 `id` 的请求/应答、通知、取消 `$/cancel`、进度 `progress` 与错误对象，详见 2.3 节方法命名空间。

**小节来源**
- [docs/03-架构设计文档.md:312-447](file://docs/03-架构设计文档.md#L312-L447)

---

### ADR-004：目录扫描有界并行 + 惰性展开 + 可视优先 + SQLite 统计/哈希缓存

**背景**：大目录（10 万+ 项）必须在引擎持有全量模型的前提下，避免 UI 拉取全量数据，同时保证滚动、过滤、排序响应。

**备选方案**：一次性全量扫描；按页预取全部目录树；仅在用户点击展开时才扫描对应分支；索引先建后展示。

**最终决策**：**有界并行 + 惰性展开 + 可视优先 + SQLite 缓存**。引擎 arena 全量持有（≈40B/项紧凑布局），UI 仅窗口与计数；显示过滤器与排序在引擎侧求值（`dir/rows` 直接返回最终窗口）；delta 合并刷（16ms / 500 条），进度可取消；"自动扫描关闭"模式下仅展开路径扫描；展开状态、选择集用稳定 `RowId`（`NodeId` + 侧）而非索引，避免插入抖动。

**后果 / 风险**：PB-03/PB-04/PB-11 等性能门禁驱动验收（引擎冷启动、首屏 500ms、10 万项滚动 60fps、显示过滤切换 150ms）；`rowRange` + 视图状态组合决定返回结果，避免 UI 全量拉取。与 ADR-003 的批量 delta 合并配合，可将 10 万项目录的序列化成本收敛到可接受范围。

**小节来源**
- [docs/03-架构设计文档.md:448-470](file://docs/03-架构设计文档.md#L448-L470)

---

### ADR-005：版本化单一 JSON 会话文档 + 原子写 + `.bak`

**背景**：BC 采用 `BCSessions.xml`（版本化 XML）与 `BCState.xml`，每次保存生成 `.bak`；SRS FR-SES-001/003/006 要求保存、默认值与作用域语义，FR-SET-001 要求便携模式。

**备选方案**：① 对齐 BC 的 XML（可互操作）；② 单一 JSON 文档；③ 每会话一文件的目录树；④ SQLite。

**最终决策**：**②**。`sessions.json`（`{version, folders:[...], sessions:[...]}`）与 `state.json` 分置，节点结构与 BC XML 同构（类型化节点 + 嵌套文件夹 + `state` 子对象）；写入用"临时文件 + rename"原子替换，成功后滚动一份 `.bak`。作用域继承（全局 → 类型默认 → 会话）以"设置对象只存覆盖项、读取时逐层合并"实现。

**后果 / 风险**：人可读、diff 友好、迁移简单；BC `BCSessions.xml` 的**只读导入器**列为 V2.0 交付；单文件在会话数极多（>2000）时读写性能需要基准看护（预期无忧：纯文本 < 5MB）。该决策也是 ADR-002 与 ADR-010 兼容边界的实现载体。

**小节来源**
- [docs/03-架构设计文档.md:294-311](file://docs/03-架构设计文档.md#L294-L311)

---

### ADR-006：regex + fancy-regex 双正则引擎

**背景**：SRS 语法项/查找替换/重命名/其他过滤器均以 PCRE 语义描述（含前后查找的可能用法）；FR-TXT-022 要求"插入正则表达式元素"辅助 UI。

**备选方案**：单一 PCRE 绑定（许可证与安全边界不清晰）；仅内置正则（无法覆盖 PCRE 常用子集）。

**最终决策**：**默认 `regex` crate（线性时间，无回溯爆炸）；语法含 lookaround/backreference 时自动切 `fancy-regex`（MIT，回溯 + 超时保护）**，文档化不支持的 PCRE 特性清单（递归子模式、`\G`、callout）。

**后果 / 风险**：杜绝 ReDoS（安全 NFR-SEC）；与 PCRE 的行为差异在帮助文档"正则参考"页明示（冲突点 C1）。该决策直接回应 SRS 对 PCRE 语义的依赖。

**小节来源**
- [docs/03-架构设计文档.md:312-320](file://docs/03-架构设计文档.md#L312-L320)

---

### ADR-007：rclone sidecar 远程 VFS

**背景**：FR-VFS-001 覆盖 FTP/FTPS/SFTP/WebDAV/S3/Dropbox/OneDrive/SVN/MTP/HTTP；自研全部协议成本极高；调研报告推荐 rclone（MIT，70+ 后端）sidecar 方式。

**备选方案**：自建全部协议栈；仅使用 rclone RPC 不加限制监听；FTP 走 rclone。

**最终决策**：**远程访问统一走 rclone sidecar（`rc` JSON-RPC，仅 localhost，随机端口 + token）**。FTP 明确列为例外：FTP 的控制粒度（MODE Z、EBCDIC、LIST 协商、被动端口范围等）超出 rclone 抽象，P1 用 Rust `suppaftp` + `ssh2` 自研（对齐 BC 的 FTP 深度调优卖点）；SFTP 在 V1.0 先走 rclone（够用），V2.0 评估自研深度参数。

**后果 / 风险**：分发体积与安全面（风险 R4）——远程支持为**可选组件**，首次使用时引导下载或随安装包提供勾选；SVN 仓库（FR-VFS-002b）通过 `svn` CLI 或 rclone webdav 桥接实现（V2.0）。该侧进程仅限 localhost，且不进入引擎主进程。

**小节来源**
- [docs/03-架构设计文档.md:320-336](file://docs/03-架构设计文档.md#L320-L336)

---

### ADR-008：CodeMirror 6 编辑内核 + 自绘 diff 布局

**背景**：FR-TXT-020 全功能编辑、编辑即实时重 diff（调研报告 6.2-5）、行内高亮、可见空白、语法高亮、自动换行（BC5）、大文件虚拟化；Monaco 大文件弱且 merge editor 不随 npm 包发布（调研报告 2.7）。

**备选方案**：Monaco Editor；自研编辑器；CodeMirror 5。

**最终决策**：**CodeMirror 6（MIT）作为文本编辑内核**（撤销栈、输入法、无障碍、行内 widget），差异布局（gutter、行背景、对齐占位空行、三窗格同步）在 CM6 之上自研"对齐层"扩展；`@codemirror/merge` 仅作交互参考不复用其布局引擎（我们要的是 BC 式 section 模型而非通用 merge 装饰）。语法高亮：Shiki（TextMate 语法）离线注入 token；超长行/超大 hunk 降级策略对齐 delta（调研报告 2.8）。

**后果 / 风险**：自研对齐层是 UI 侧最大技术风险之一（风险 R10），walking skeleton 即验证（开发计划 3 节）；十六进制/表格视图完全自绘（canvas + 虚拟滚动），不用编辑器组件。该决策与 ADR-001 的前端组合（React + TS + TanStack Virtual）共同构成 UI 运行环境。

**小节来源**
- [docs/03-架构设计文档.md:337-348](file://docs/03-架构设计文档.md#L337-L348)

---

### ADR-009：许可与 Pro 门控：特性开关而非架构分叉

**背景**：SRS 1.2 明确 Pro 专属 = 三向合并/文本替换/对齐覆盖/SCC/SFTP/注册表比较，并要求"架构上所有会话类型统一实现，由许可证状态决定可用性"。

**备选方案**：Pro 分支独立编译；运行时插件加载；特性开关。

**最终决策**：**统一 `LicenseCapabilities`（引擎启动时注入，协议 `initialize` 返回）；功能注册表按 capability 声明；UI 与 CLI 双端统一门控**。开源/自用场景默认全能力（等价 Pro 试用态）。

**后果 / 风险**：P2/Pro 功能开发顺序完全由开发计划的价值排序决定，不被许可体系拖拽；能力集合随 `initialize` 能力协商返回，UI 据此隐藏不可用视图，与 ADR-003 的能力协商流程合流。

**小节来源**
- [docs/03-架构设计文档.md:348-356](file://docs/03-架构设计文档.md#L348-L356)

---

### ADR-010：与 Beyond Compare 的行为兼容边界

**背景**：目标是"完整复刻功能"，用户已有 BC 使用习惯与资产（会话、脚本、`.bcss`、右键菜单语义）。

**备选方案**：完全逆向兼容 BC 二进制格式；仅提供命令行替代；选择性兼容。

**最终决策**：① CLI 参数/开关/退出码**语义兼容**（FR-CLI-003/004 照搬，`/` 与 `-` 前缀按平台）；② 脚本语言**文法兼容**（C5）；③ 会话 XML 只读导入（V2.0）；④ `.bcss` 快照不兼容，提供自有 `.aicss`；⑤ 颜色/快捷键默认值对齐 BC（降低迁移成本）。

**后果 / 风险**：既有 BC 脚本与 VCS 集成配置（difftool/mergetool 指向）可以平移；二进制资产（如 `registry.dat`）完全不做兼容；补丁/语法感知 diff 定位增强走独立 ViewKind，不进入 patch 生成路径（补丁兼容优先，风险 R7 缓解）。该决策是 C1~C5 冲突标注中对外部规范对齐的主轴。

**小节来源**
- [docs/03-架构设计文档.md:357-366](file://docs/03-架构设计文档.md#L357-L366)

---

### ADR-011：桌面发行形态（复制 `ai-engine` 至 `Contents/MacOS` 并重签名 + `AI_ENGINE_PATH` 解析顺序冻结）

**背景**：ADR-002/003 规定引擎为独立进程（sidecar，stdio JSON-RPC），但 Tauri 2 的 `bundle` **不自动携带引擎二进制**；壳在 release 下须能定位引擎，否则发行包启动即报「未找到引擎可执行文件」。本轮（2026-11-14）实测踩中两坑：① `tauri build --bundles dmg` 会重建 `bundle/macos/*.app`，把后置放入的引擎覆盖掉；②其 `bundle_dmg.sh` 需挂载/卸载卷，无头/沙箱环境以 `hdiutil couldn't unmount - 资源忙` 失败。

**备选方案**：A Tauri `externalBin`（官方 sidecar 机制，文件名须带 target triple，dev 模式亦要求该文件存在）；B 打包后手工把引擎复制进 `Contents/MacOS/` 并重新签名；C 引擎链接进壳（同进程，违背 ADR-002 进程隔离）；D 安装期单独安装引擎到系统目录（引入安装器与路径不确定性）。

**最终决策**：**B**（`scripts/build-app.sh` 固化：引擎 release → 前端 → `tauri build --bundles app` → 复制 `ai-engine` 进 `ai-compare.app/Contents/MacOS/` → `codesign --force --deep --sign -` 重建签名）。壳内引擎解析顺序**冻结**为：`AI_ENGINE_PATH` 环境变量/显式参数 → debug 构建的仓库约定路径 `<repo>/target/debug/ai-engine` → **release 下与可执行文件同目录**（macOS 即 `Contents/MacOS/ai-engine`）。DMG 用 `hdiutil create -srcfolder <含引擎的 .app>` 生成（不挂载卷，避免 A 的 dev 前置要求与 B 的 `bundle_dmg.sh` 卸载失败）。

**后果 / 风险**：① 发行包自包含（`Contents/MacOS/ai-engine`），但**新增可执行文件会使既有签名失效**，故"复制 + 重签名"必须成对执行，缺一即启动被系统拒绝；② `AI_ENGINE_PATH` 与 debug 路径在 release 下不参与解析，杜绝发行包误用开发机上的慢/异版本引擎；③ 缺引擎时的报错文案按 `debug_assertions` 分流——release 提示「安装包不完整，请重新获取」，不再指引桌面用户去仓库执行 `cargo build`；④ A（`externalBin`）留作后续选项：待需要 dev/发行同源 sidecar 时再切换，届时须保证 `src-tauri/binaries/ai-engine-<triple>` 存在（当前 `pnpm tauri dev` 依赖仓库内 debug 引擎，故未采用）；⑤ 签名当前为 ad-hoc，**公证（notarization）与自动更新仍属 P13 未完成项**。该决策与 ADR-007 的 sidecar 定位逻辑共同保证 shell 可正确拉起引擎进程。

**小节来源**
- [docs/03-架构设计文档.md:366-405](file://docs/03-架构设计文档.md#L366-L405)
- [scripts/build-app.sh](file://scripts/build-app.sh)

## 依赖关系分析

下图展示 ADR 之间的耦合方向：ADR-011 依赖 ADR-002/003 的进程划分，ADR-001/008 依赖 ADR-003 的能力协商与视图注册，ADR-007 与 ADR-004 共享 VFS 能力接口，而许可门控（ADR-009）横切协议能力暴露。

```mermaid
graph LR
    ADR_011["ADR-011<br/>桌面发行"] --> ADR_002["ADR-002<br/>引擎双形态"]
    ADR_011 --> ADR_003["ADR-003<br/>JSON-RPC over stdio"]
    ADR_001["ADR-001<br/>UI 框架"] --> ADR_003
    ADR_001 --> ADR_009["ADR-009<br/>许可门控"]
    ADR_008["ADR-008<br/>CM6 内核"] --> ADR_003
    ADR_008 --> ADR_001
    ADR_007["ADR-007<br/>rclone sidecar"] --> ADR_004["ADR-004<br/>目录扫描策略"]
    ADR_007 --> ADR_003
    ADR_005["ADR-005<br/>会话持久化"] --> ADR_002
    ADR_006["ADR-006<br/>双正则引擎"] --> ADR_004
    ADR_009 --> ADR_003
    ADR_010["ADR-010<br/>BC 兼容边界"] --> ADR_005
```

**图示来源**
- [docs/03-架构设计文档.md:260-405](file://docs/03-架构设计文档.md#L260-L405)

**小节来源**
- [docs/03-架构设计文档.md:260-405](file://docs/03-架构设计文档.md#L260-L405)

## 性能考量

ADR-003 与 ADR-004 共同构成 10 万项目录场景的核心性能约束：NDJSON 的批量请求 + 引擎侧合并写入（约 16ms / 500 条 flush）控制序列化开销，行窗口化（`dir/rows` + `offset,count`）避免全量拉取；PB-04（10 万项滚动 60fps）与 PB-11（显示过滤切换 150ms）以 ADR-004 的"引擎侧求值"为前提。ADR-008 的行内 diff 采用"仅可视区懒计算 + 单行长度阈值（默认 1k 字符）降级 + 超时（DMP deadline 模式）"，与 ADR-003 的 `text/inlineDiff {sectionId}` 懒计算入口合流。十六进制快速对齐（块哈希 4KB 粒度定位差异块再细化）、CRC 惰性 + 分块 xxHash3/CRC32 + SQLite 缓存、zip 预计算复用，均由 ADR-004 的性能设施承接。

**小节来源**
- [docs/03-架构设计文档.md:312-348](file://docs/03-架构设计文档.md#L312-L348)

## 故障排查指南

以下排查要点可直接对应 ADR 的约束与风险缓解措施：

| 现象 | 关联 ADR | 排查要点 |
| --- | --- | --- |
| 发行包启动报"未找到引擎可执行文件" | ADR-011 | 确认 `Contents/MacOS/ai-engine` 已复制且已执行 `codesign --force --deep --sign -`；release 下 `AI_ENGINE_PATH` 与 debug 路径不参与解析 |
| 引擎启动即崩溃且 UI 无响应 | ADR-003 | RPC 分发层 catch_unwind 应返回 `InternalError` + 会话降级重建；可启用 `--record file` 输出 NDJSON 回放 |
| 大目录滚动卡顿 | ADR-004 | 检查 `dir/rows` 是否走窗口取数；确认 delta 合并刷在 16ms / 500 条附近；确认展开状态使用稳定 `RowId` 而非索引 |
| 远程连接失败或端口占用 | ADR-007 | rclone sidecar 仅监听 127.0.0.1；随机端口 + token；检查首次引导下载的远程组件 |
| 行为与 BC 不一致（CLI/脚本） | ADR-010 | 核对 CLI 参数与退出码是否按 FR-CLI-003/004 照搬；脚本文法按 C5 对齐 |
| 正则匹配异常或可疑回溯开销 | ADR-006 | 确认 lookaround/backreference 是否落入 `fancy-regex`；查看帮助文档中"正则参考"的不支持清单 |
| Pro 功能在 UI 中隐藏 | ADR-009 | 检查 `initialize` 返回的 `LicenseCapabilities` 及功能注册表的 capability 声明 |
| 会话文件损坏 | ADR-005 | 恢复最近的 `.bak`；单实例锁内含设置文件写锁，GUI+CLI 并发时需确认原子写已完成 |

**小节来源**
- [docs/03-架构设计文档.md:312-518](file://docs/03-架构设计文档.md#L312-L518)

## 结论

11 项 ADR 共同构成 ai-compare 的架构契约：引擎与 UI 硬隔离（ADR-002）、通过 JSON-RPC over stdio 解耦宿主（ADR-003）、以大目录流式比较与 GB 级文件为首要性能目标（ADR-004/A DR-008）、以单一 JSON + 原子写 + `.bak` 承载会话（ADR-005）、以特性开关承载 Pro（ADR-009）、以行为兼容而非二进制兼容对接 BC（ADR-010）、以外挂 sidecar 与 `AI_ENGINE_PATH` 解析顺序冻结保障可分发性（ADR-007、ADR-011）。

### ADR 审批冻结机制与修订流程

文档 2.4 章首明确规定：**所有 ADR 一经批准即冻结，修订需走变更记录**。由此推导出以下流程：

1. **冻结条件**：一项 ADR 进入《03-架构设计文档.md》2.4 节即视为已批准，任何对决策方向的修改都必须以变更记录形式附加，不得静默改写正文。
2. **变更触发**：当需求（SRS）、上游协议、平台行为（如 Tauri 打包/签名行为变更）或运行时验证结果发生变化，可能影响既定决策时发起修订。
3. **变更记录格式**：应记录变更编号、对应 ADR、原决策、新决策、依据（引用 SRS/调研报告/实验结论）与影响面（关联模块、质量指标、已知风险）。
4. **影响面评估**：修订需评估对 ADR-001（UI 框架与宿主替换）、ADR-003（协议/帧格式）、ADR-005（会话文件格式）、ADR-011（发行路径解析）、ADR-010（BC 兼容边界）等强契约型决策的连锁影响；对 ADR-006、ADR-009 这类内部实现型决策则侧重测试与合规面。
5. **争议裁决规则**：实现争议以《01-需求规格说明书》为准；架构争议以本文档 ADR 为准（文档末尾"文档结束说明"已明确）。

### 本文未覆盖的后续新增 ADR 登记位置

后续新增 ADR 应登记于同一章节——**`docs/03-架构设计文档.md` 第 2.4 节**，遵循"背景 / 选项 / 决策 / 后果"统一模板，并顺延序号（ADR-012、ADR-013…）。新增 ADR 需在正文中引用相关风险编号（R1~R12）、质量指标（PB-xx）以及附录 B 的错误码/附录 C 术语，以确保 ADR 全集与 2.1/2.2/2.3 节的系统上下文、五层架构和协议描述保持一致。

**小节来源**
- [docs/03-架构设计文档.md:260-262](file://docs/03-架构设计文档.md#L260-L262)
- [docs/03-架构设计文档.md:1000-1040](file://docs/03-架构设计文档.md#L1000-L1040)