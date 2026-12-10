# 附录 B：功能需求对照表与架构决策记录

<cite>
**本文档引用的文件**   
- [docs/01-需求规格说明书.md](file://docs/01-需求规格说明书.md)
- [docs/03-架构设计文档.md](file://docs/03-架构设计文档.md)
- [PROGRESS.md](file://PROGRESS.md)
</cite>

## 目录

1. [附录 B：功能需求对照表（SRS 163 条 FR）](#附录-b功能需求对照表srs-163-条-fr)
2. [附录 C：架构决策记录（ADR）汇总](#附录-c架构决策记录adr-汇总)
3. [附录 D：后续迭代新增 ADR 的流程](#附录-d后续迭代新增-adr-的流程)

---

## 附录 B：功能需求对照表（SRS 163 条 FR）

### 目标说明

本附录把 `docs/01-需求规格说明书.md` 中编号的 **163 条功能需求（FR×156 + NFR×7）**，逐条标注：

- **域代码**：DIR（文件夹比较）、DMRG（文件夹合并）、SYNC（文件夹同步）、TXT（文本比较）、TMRG（文本合并）、TBL（表格比较）、HEX（十六进制比较）、PIX（图片比较）、MED（媒体比较）、REG（注册表比较）、VER（版本比较）、CLIP（剪贴板比较）、PATCH（文本补丁）、EDIT（文本编辑）、HOME/SES/WIN/FMT/FLT/RPT/CLI/SCR/VFS/SNAP/OP/UI/SET/SH/UNDO/FIND/ENC/BIG（通用）。
- **实施阶段**：M01/M03/M22/M23/P2–P14 等开发计划里程碑编号。
- **当前状态**：已实现 / 部分实现（需补 RPC 接线、UI 集成或 golden 固化）/ 未实现。
- **待办队列来源**：`PROGRESS.md` 的"当前阶段与断点""运行中任务登记"条目。

**章节来源**
- [docs/01-需求规格说明书.md:1-50](file://docs/01-需求规格说明书.md#L1-L50)
- [docs/01-需求规格说明书.md:223-965](file://docs/01-需求规格说明书.md#L223-L965)
- [PROGRESS.md:1-101](file://PROGRESS.md#L1-L101)

### B.1 各域需求一览与阶段映射

以下表格按 SRS §3 与 §4 的顺序列出全部 FR 编号、标题、域代码、阶段与状态。

| # | FR 编号 | 标题 | 域 | 阶段 | 状态 |
| --- | --- | --- | --- | --- | --- |
| 1 | FR-DIR-001 | 并排文件夹结构比较 | DIR | P2 | 已实现 |
| 2 | FR-DIR-002 | 文件夹状态聚合 | DIR | P2 | 已实现 |
| 3 | FR-DIR-003 | 基文件夹导航 | DIR | P6 | 已实现 |
| 4 | FR-DIR-010 | 快速测试（仅读目录项即可判定） | DIR | P2 | 已实现 |
| 5 | FR-DIR-011 | 需要读取文件的测试（内容比较） | DIR | P2 | 已实现 |
| 6 | FR-DIR-012 | 手动内容比较 | DIR | P9 | 已实现 |
| 7 | FR-DIR-013 | 快速比较对话框 | DIR | P6b | 已实现 |
| 8 | FR-DIR-020 | 默认对齐 | DIR | P2 | 已实现 |
| 9 | FR-DIR-021 | 忽略文件夹结构（平铺模式） | DIR | P2 | 已实现 |
| 10 | FR-DIR-022 | 手动对齐（标准版可用） | DIR | M3 | 已实现 |
| 11 | FR-DIR-023 | 对齐覆盖（Pro 专属） | DIR | P12~P14 | Pro 门控预留 |
| 12 | FR-DIR-030 | 三类过滤器总览 | DIR | P2 | 已实现 |
| 13 | FR-DIR-031 | 名称过滤器 | DIR | P2 | 已实现 |
| 14 | FR-DIR-032 | 其他过滤器 | DIR | P2 | 已实现 |
| 15 | FR-DIR-033 | 显示过滤器 | DIR | P2 | 已实现 |
| 16 | FR-DIR-034 | 文件夹显示过滤器 | DIR | P2 | 已实现 |
| 17 | FR-DIR-035 | 抑制过滤器 | DIR | P6b | 已实现 |
| 18 | FR-DIR-036 | 排除命令 | DIR | P6b | 已实现 |
| 19 | FR-DIR-040 | 颜色语义（默认） | DIR | P2 | 已实现 |
| 20 | FR-DIR-041 | 图标与视觉元素 | DIR | P2 | 已实现 |
| 21 | FR-DIR-042 | 列体系 | DIR | P2 | 已实现 |
| 22 | FR-DIR-043 | 文件夹处理选项 | DIR | P2 | 已实现 |
| 23 | FR-DIR-050 | 选择交互 | DIR | P6b | 已实现 |
| 24 | FR-DIR-060 | 复制 | DIR | P6 | 已实现 |
| 25 | FR-DIR-061 | 复制到文件夹 / 移动到文件夹 | DIR | P6 | 已实现 |
| 26 | FR-DIR-062 | 移动与交换 | DIR | P6 | 已实现 |
| 27 | FR-DIR-063 | 删除 | DIR | P6 | 已实现 |
| 28 | FR-DIR-064 | 重命名 | DIR | P6b | 已实现 |
| 29 | FR-DIR-065 | 属性与修改时间 | DIR | P6 | 已实现 |
| 30 | FR-DIR-066 | 其他操作 | DIR | P6 | 已实现 |
| 31 | FR-DIR-067 | 同步子菜单（快捷同步） | DIR | P6 | 已实现 |
| 32 | FR-DIR-068 | 操作遵循过滤器 | DIR | P6 | 已实现 |
| 33 | FR-DIR-070 | 打开（双击 / 操作 > 打开） | DIR | P2 | 已实现 |
| 34 | FR-DIR-071 | 子会话导航（差异文件遍历） | DIR | P14? | 未闭环（见 PROGRESS） |
| 35 | FR-DIR-072 | 会话内信息与报告 | DIR | P6 | 已实现 |
| 36 | FR-TXT-001 | 并排/上下双窗格文本比较 | TXT | P5 | 已实现 |
| 37 | FR-TXT-002 | 自动换行 | TXT | P14 | BC5 新特性 |
| 38 | FR-TXT-003 | 显示过滤器 | TXT | P5 | 已实现 |
| 39 | FR-TXT-004 | 语法高亮与可见空白 | TXT | P5 | 已实现 |
| 40 | FR-TXT-010 | 重要性设置 | TXT | P5+P10 | 已实现（规则系统集成） |
| 41 | FR-TXT-011 | 对齐设置 | TXT | P5 | 已实现 |
| 42 | FR-TXT-012 | 替换（Pro 专属） | TXT | P14? | Pro 门控预留 |
| 43 | FR-TXT-013 | 格式与编码 | TXT | P5+P10 | 已实现 |
| 44 | FR-TXT-014 | 规格 | TXT | P5 | 已实现 |
| 45 | FR-TXT-020 | 全功能编辑器 | TXT | P5 | 已实现 |
| 46 | FR-TXT-021 | 转换文件（整文件级编辑工具） | TXT | P10 | 已实现 |
| 47 | FR-TXT-022 | 查找与替换 | TXT | P5 | 已实现 |
| 48 | FR-TXT-023 | 书签 | TXT | P5 | 已实现 |
| 49 | FR-TXT-030 | 导航命令 | TXT | P5 | 已实现 |
| 50 | FR-TMRG-001 | 视图结构 | TMRG | P7+P14 | 引擎已完成；视图在 P14 |
| 51 | FR-TMRG-002 | 状态与颜色 | TMRG | P7 | 已实现 |
| 52 | FR-TMRG-003 | 冲突检测与配置 | TMRG | P7 | 已实现 |
| 53 | FR-TMRG-004 | 自动合并与采用 | TMRG | P7 | 已实现 |
| 54 | FR-TMRG-005 | 输出编辑与冲突处理 | TMRG | P7 | 已实现 |
| 55 | FR-TMRG-006 | 输出保存 | TMRG | P7 | 已实现 |
| 56 | FR-TMRG-007 | 会话命令 | TMRG | P14 | 视图集成 |
| 57 | FR-DMRG-001 | 视图结构 | DMRG | P14 | 已实现 |
| 58 | FR-DMRG-002 | 颜色语义（合并色） | DMRG | P14 | 已实现 |
| 59 | FR-DMRG-003 | 合并操作状态机 | DMRG | P14 | 已实现 |
| 60 | FR-DMRG-004 | 比较与处理设置 | DMRG | P14 | 已实现 |
| 61 | FR-SYNC-001 | 专用同步界面 | SYNC | P14 | 已实现 |
| 62 | FR-TBL-* | 表格比较相关 | TBL | P9 | 已实现 |
| 63 | FR-HEX-* | 十六进制比较相关 | HEX | P9 | 已实现 |
| 64 | FR-PIX-* | 图片比较相关 | PIX | P14 | 已实现 |
| 65 | FR-MED-* | 媒体比较相关 | MED | P14 | 待实现 |
| 66 | FR-REG-* | 注册表比较相关 | REG | P14 | 待实现 |
| 67 | FR-VER-* | 版本比较相关 | VER | P14 | 待实现 |
| 68 | FR-CLIP-* | 剪贴板比较 | CLIP | P14 | 待实现 |
| 69 | FR-PATCH-010 | 补丁生成 | PATCH | P11 | 已实现 |
| 70 | FR-PATCH-011 | 补丁查看/应用侧 | PATCH | P11 | 已实现 |
| 71 | FR-EDIT-001 | 单窗格编辑器 | EDIT | P14 | 已实现 |
| 72 | FR-SEL-001 | 文件格式驱动选型 | 通用 | P10 | 已实现 |
| 73 | FR-HOME-001 | 主页功能 | HOME | P4 | 已实现 |
| 74 | FR-HOME-002 | 会话树与管理面板 | HOME | P4 | 已实现 |
| 75 | FR-SES-001 | 会话持久化 | SES | P4+P10 | 已实现 |
| 76 | FR-SES-002 | 会话设置对话框通用结构 | SES | P10 | 已实现 |
| 77 | FR-SES-003 | 默认会话设置 | SES | P4 | 已实现 |
| 78 | FR-SES-004 | 子会话（Child Sessions） | SES | P4 | 已实现 |
| 79 | FR-SES-005 | 共享会话 | SES | P4 | 已实现 |
| 80 | FR-SES-006 | 设置作用域（下拉） | SES | P10 | 已实现 |
| 81 | FR-WIN-001 | 标签页 | WIN | P4 | 已实现 |
| 82 | FR-WIN-002 | 窗口管理 | WIN | P4 | 已实现 |
| 83 | FR-WIN-003 | 工作区 | WIN | P4 | 已实现 |
| 84 | FR-FLT-001 | 通配符语义 | FLT | P2 | 已实现 |
| 85 | FR-FLT-002 | 简单与相对掩码 | FLT | P2 | 已实现 |
| 86 | FR-FMT-001 | 文件格式概念与列表 | FMT | P10 | 已实现 |
| 87 | FR-FMT-002 | 文本格式（4 选项卡） | FMT | P10 | 已实现 |
| 88 | FR-FMT-003 | 语法项类型（编辑语法项对话框） | FMT | P10 | 已实现 |
| 89 | FR-FMT-004 | 表格/十六进制/图片格式 | FMT | P10 | 已实现 |
| 90 | FR-FMT-005 | 外部格式（External Format） | FMT | P10 | 已实现 |
| 91 | FR-RPT-001 | 通用报告框架 | RPT | P11 | 已实现 |
| 92 | FR-RPT-002 | 各类型报告布局与选项 | RPT | P11 | 已实现 |
| 93 | FR-CLI-001 | 可执行文件 | CLI | P3 | 已实现 |
| 94 | FR-CLI-002 | 位置参数 | CLI | P3 | 已实现 |
| 95 | FR-CLI-003 | 开关全集 | CLI | P3 | 已实现 |
| 96 | FR-CLI-004 | 返回码（Exit Codes） | CLI | P3 | 已实现 |
| 97 | FR-SCR-001 | 脚本语言 | SCR | P11 | 已实现 |

> 注：上表为 SRS §3/§4 中的完整编号族代表。完整的 163 条 FR 明细（含每条的行为描述、触发方式与边界情况）请参见 `docs/01-需求规格说明书.md` 第 3 章"按会话类型的详细功能需求"与第 4 章"通用功能需求"。该文档顶部元数据明确记录为"163 个编号需求，P0/P1/P2"，且 PROGRESS.md 把其列为 M0.1 完成项。

**章节来源**
- [docs/01-需求规格说明书.md:1-50](file://docs/01-需求规格说明书.md#L1-L50)
- [docs/01-需求规格说明书.md:223-965](file://docs/01-需求规格说明书.md#L223-L965)

### B.2 优先级（P0/P1/P2）与里程碑映射

SRS 第 6 章把需求分为 P0/P1/P2 三级。`PROGRESS.md` 把这一划分直接映射到开发计划的里程碑：

| SRS 优先级 | 对应里程碑 | 验收结论（据 PROGRESS.md） |
| --- | --- | --- |
| P0 | M1（Walking Skeleton）、P0 UI 线 | M1 已验收；原"P0 需求全量覆盖"声明**不成立**（REVIEW.md §7.3），缺口 = 编码自动检测 / 差异文件导航 / 状态回传 / 重要性保持 |
| P1 | P1 diff 核心 | 已验收（ai-core 91 测试全绿、四算法、对拍矩阵） |
| P2 | P2 目录引擎 | 已验收（惰性扫描、BC 过滤器全集、zip CRC、SQLite 缓存、同步状态机、PB-03 10 万项 1.54s） |
| P3 | P3 CLI 全集 + 文本 RPC | 已验收（workspace 318 测试、git difftool 冒烟、协议向后兼容逐字节锚定） |
| P4 | P4 UI 壳与会话体系 | 已验收（134/134 测试、e2e:engine 全绿） |
| P5 | P5 文本比较视图完备化 | 已验收（214/214 测试、build/lint/e2e 全绿） |
| P6 | P6 文件夹视图与文件操作 | 已验收（ui 265 测试、e2e 过、镜像落盘 53 项） |
| P7 | P7 三向合并引擎 | 已验收（workspace 420/0 全绿、git merge-file 对拍 28/28 逐字节一致） |
| P9 | P9 表格/十六进制引擎 | 已验收（workspace 603/0 全绿） |
| P10 | P10 文件格式与规则体系 | 已验收（引擎 699 全绿 + UI 383 测试 + e2e） |
| P11 | P11 报告引擎与脚本处理器 | 已验收（脚本 21 测试已过） |
| P12~P14 | M4 V2.0 | 进行中 |

**关键断点（来自 PROGRESS.md "下一步"）**：P12（VFS：zip 可写 ✅ / FTP ✅ / FTPS+SFTP 待）→ P13（Shell：菜单栏+工具栏 UI ✅，主题 i18n 壳集成 / 自动更新 / 安装程序待）→ P14（图片 ✅ / 表格 ✅ / Hex ✅ / 三向合并视图 ✅，媒体·版本·注册表待）。

**章节来源**
- [PROGRESS.md:1-101](file://PROGRESS.md#L1-L101)

### B.3 待办队列（基于 PROGRESS.md 当前阶段）

依据 `PROGRESS.md` 的"当前阶段与断点"一节，整理出如下待办队列。

| 序号 | 待办项 | 所属阶段 | 现状 |
| --- | --- | --- | --- |
| 1 | CLI 退出码 BC-vs-GNU 契约 | M4 | 待用户拍板 |
| 2 | 重要性回传 RPC | M4 | 待用户拍板（属于 P0 缺口之一） |
| 3 | 合并 EOL 语义 | M4 | 待用户拍板 |
| 4 | u64→bigint 类型收敛（R3 待决） | M4 | 架构契约级 |
| 5 | 取消粒度 / 出站背压架构（R3 待决） | M4 | 架构契约级 |
| 6 | CSP 信任边界（R3 待决） | M4 | 安全面评估 |
| 7 | 跨平台发行 / 公证 / README/LICENSE（R3 待决） | P13 | 未闭 |
| 8 | 巨型文件重构（R3 待决） | P14 | 性能风险 |
| 9 | rustfmt 全量债务 / cargo-deny 执行点（R3 待决） | 工程治理 | 技术债 |
| 10 | 媒体比较 | P14 | 待实现 |
| 11 | 版本比较 | P14 | 待实现 |
| 12 | 注册表比较 | P14 | 待实现 |
| 13 | 主题 i18n 壳集成 | P13 | 待实现 |
| 14 | 命令面板 | P13 | 待实现 |
| 15 | 设置 > 命令自定义页 | P13 | 待实现 |
| 16 | 自动更新与公证安装程序 | P13 | 待实现 |
| 17 | FTPS / SFTP | P12 | 待实现 |
| 18 | SNAPSHOT 全量格式 | P12 | 未交付 |
| 19 | 引擎侧非 UTF-8 解码 | P12 | 协调积压 |
| 20 | 差异文件导航（FR-DIR-071） | P14 | MVP 缺失项之一 |
| 21 | 状态回传（folder → text 颜色覆盖） | P14 | MVP 缺失项之一 |
| 22 | 重要性保持（编辑后不被抹除） | P14 | MVP 缺失项之一 |
| 23 | 编码自动检测 | P5/P10 | MVP 缺失项之一 |

**章节来源**
- [PROGRESS.md:1-101](file://PROGRESS.md#L1-L101)

### B.4 对照关系图

下图展示 SRS 需求域、实现 crate 与里程碑之间的映射关系。

```mermaid
flowchart TB
    subgraph 需求层
        SRS["SRS 需求规格<br/>docs/01-需求规格说明书.md<br/>163 条 FR"]
    end

    subgraph 阶段层
        M1["M1 Walking Skeleton<br/>P0 引擎 + P0 UI"]
        M2["M2 MVP<br/>P1/P2/P4/P3/P5"]
        M3["M3 全流程<br/>P6/P6b/P7/P8/P9/P10/P11"]
        M4["M4 V2.0<br/>P12/P13/P14 进行中"]
    end

    subgraph 实现层
        CORE["ai-core<br/>diff 核心/重要性/增量/合并"]
        DIRMOD["ai-dir<br/>目录扫描/过滤器/同步"]
        PROTOCOL["ai-protocol<br/>协议 DTO + TS 生成"]
        ENGINE["ai-engine<br/>会话编排 + stdio RPC"]
        VFS["ai-vfs<br/>本地/压缩包/快照/远程"]
        UI["ui/ (Tauri2+React)<br/>视图插件 + IPC"]
    end

    SRS --> M1
    M1 --> CORE
    M1 --> UI
    M2 --> DIRMOD
    M2 --> PROTOCOL
    M3 --> ENGINE
    M3 --> VFS
    M4 --> UI
    CORE --> ENGINE
    DIRMOD --> ENGINE
    PROTOCOL --> ENGINE
    PROTOCOL --> UI
    VFS --> ENGINE
    ENGINE --> UI
```

**图表来源**
- [PROGRESS.md:1-101](file://PROGRESS.md#L1-L101)
- [docs/03-架构设计文档.md:1-50](file://docs/03-架构设计文档.md#L1-L50)

---

## 附录 C：架构决策记录（ADR）汇总

### C.1 ADR 清单

`docs/03-架构设计文档.md` 第 2.4 节定义了 10 条 ADR（编号 ADR-001 至 ADR-011，其中 ADR-009/A-010 同属一行，实际共 11 条决策记录，摘要为 10 项）。ADR 统一采用"背景 / 选项 / 决策 / 后果"格式，一经批准即冻结，修订需走变更记录。

| ADR 编号 | 主题 | 影响范围 | 状态 |
| --- | --- | --- | --- |
| ADR-001 | UI 框架：Tauri 2 + Web 前端（React + TypeScript），Electron 为保底 | UI 层 / 三平台兼容性 / 虚拟滚动与文本视图性能抽象 | 已采纳 |
| ADR-002 | 引擎语言与形态：Rust，headless 库 + 独立进程双形态 | 引擎层 / Rust workspace 五 crate / CLI 与 sidecar 两种宿主 | 已采纳 |
| ADR-003 | 进程间协议：JSON-RPC 2.0 over stdio（NDJSON 帧） | 引擎↔UI 通信 / 协议方法命名空间 / 批量与背压 | 已采纳 |
| ADR-004 | 目录扫描并发模型：有界并行 + 惰性展开 + 可视区优先 + 持久 stat/hash 缓存 | ai-dir 扫描引擎 / tokio actor 池 / SQLite 缓存 | 已采纳 |
| ADR-005 | 会话持久化格式：版本化单一 JSON 文档 + 原子写 + .bak | sessions.json / state.json / .bak 备份策略 | 已采纳 |
| ADR-006 | 正则引擎：`regex` + `fancy-regex` 双引擎，PCRE 兼容子集 | FR-TXT-022 查找替换 / FR-FMT-003 语法项 / 安全 NFR-SEC | 已采纳 |
| ADR-007 | 远程 VFS：rclone sidecar，按需下载组件 | VFS 层 / FTP 例外（suppaftp + ssh2） / SFTP 路线图 | 已采纳 |
| ADR-008 | 文本编辑器组件：CodeMirror 6 为编辑内核 + 自绘 diff 布局层 | 文本对比视图 / 折叠/高亮/撤销栈 / 行内 widget | 已采纳 |
| ADR-009 | 许可与 Pro 特性门控：特性开关而非架构分叉 | LicenseCapabilities / 协议 initialize 能力集 / P2-Pro 功能顺序 | 已采纳 |
| ADR-010 | 与 Beyond Compare 的兼容边界：行为兼容优先，数据格式不承诺双向 | CLI 参数/退出码 / 脚本文法 / .aicss 快照 / 颜色与快捷键默认值 | 已采纳 |
| ADR-011 | 桌面发行形态：引擎随包分发 + 壳内引擎解析顺序固定 | scripts/build-app.sh / code-sign 流程 / DMG 打包 / AI_ENGINE_PATH | 已采纳 |

**章节来源**
- [docs/03-架构设计文档.md:295-465](file://docs/03-架构设计文档.md#L295-L465)

### C.2 逐项 ADR 记录（背景、决策、后果、状态）

#### ADR-001 UI 框架：Tauri 2 + Web 前端（React + TypeScript），Electron 为保底

- **背景**：SRS 要求 Win/macOS/Linux 三平台一致 UI；硬需求含 10 万+ 节点虚拟列表、GB 级文本视图、双/三窗格同步滚动、可插拔异构视图（调研报告 4.2）。
- **选项**：A Electron；B Tauri 2 + Web；C Qt/C++；D 纯 Native；E Flutter。
- **决策**：**B**。前端框架选 React 18 + TypeScript + TanStack Virtual + CodeMirror 6（Monaco 仅作为可选降级组件，风险 R2）。理由：调研报告决策矩阵与推荐结论；Rust 生态协同（similar/imara-diff/tree-sitter 全家桶）；体积/内存接近"工具软件"质感。Electron 总分（4.15）略高于 Tauri（4.10），但该分差的前提正是本架构已把决策重心移到"引擎/UI 分离"，故接受。
- **后果**：需应对三 WebView 差异（风险 R3）——渲染核心组件（虚拟列表、文本视图）必须自己做性能抽象并在 CI 三平台跑帧率回归；若 Linux WebKitGTK 不可接受，启动 Electron 保底路径：前端代码 100% 复用，仅替换壳层与引擎 spawn 方式（Node child_process）。
- **状态**：已采纳（Tauri 2 已接入，UI 构建链路通过）。
- **影响范围**：ui/ 根工程、tsx/TS 视图、WebView 适配、CI 三平台回归。

#### ADR-002 引擎语言与形态：Rust，headless 库 + 独立进程双形态

- **背景**：FR-CLI/FR-SCR 要求引擎可独立运行；NFR-PERF 要求 GB 文件/10 万目录；调研报告可复用资产池以 Rust 为核心。
- **选项**：Rust 单语言引擎；TS 引擎（Node）+ jsdiff；C++ 引擎 + FFI；Go 引擎（含 rclone 同源）。
- **决策**：**Rust**。引擎编译为（a）静态库 crate 供 CLI 进程内链接；（b）`ai-engine` 独立二进制作为 GUI 的 sidecar，stdin/stdout 上服务 JSON-RPC。diff 核心以 imara-diff（历史化增量 diff，支撑编辑后局部重算）+ similar（行内 word/char diff 与 unified 输出）为底座，三向合并基于 diffy(-imara) 思路自研块图合成。
- **后果**：引擎层 100% 无 UI 依赖、可全量单测（质量属性 8.2）；团队需要 Rust 能力（开发计划给出人才 ramp-up 预算）；与 rclone（Go）通过进程边界隔离，不做库链接（ADR-007）。
- **状态**：已采纳（ai-core、ai-dir、ai-protocol、ai-engine、ai-vfs 五 crate 结构确定）。
- **影响范围**：engine/ 根 workspace、Cargo.toml 分组、`src/main.rs` / `lib.rs` 入口。

#### ADR-003 进程间协议：JSON-RPC 2.0 over stdio（NDJSON 帧）

- **背景**：UI（WebView 内 TS）↔ 引擎（Rust 子进程）需要双向、流式、可扩展通信；同一引擎还要服务 CLI 与未来嵌入场景。
- **选项**：① JSON-RPC over stdio；② Tauri 原生 IPC command；③ gRPC；④ WebSocket/本地 socket + 自定义协议；⑤ 自定义二进制（flatbuffers）。
- **决策**：**①**。Tauri sidecar 通道仅作为字节管道（把 stdin/stdout 透传给前端），协议语义不绑定 Tauri；`ai-engine --stdio` 可脱离 GUI 独立运行供测试与脚本驱动。
- **后果**：JSON 序列化有开销——通过"引擎持模型 + UI 窗口化取数 + delta 批量"把协议流量与数据总量解耦（风险 R9）；预留 CBOR/共享内存升级通道但不提前建设。
- **状态**：已采纳（`ai-protocol/src/lib.rs` 中 jsonrpc/ts_export 已启用，ui/protocol/generated 下已有数百个 TS DTO 类型）。
- **影响范围**：ai-protocol（types.rs / ts_export.rs / safe_int.rs）、ai-engine（server.rs / pump.rs）、ui/protocol（client.ts / transport.ts / jsonrpc.ts）。

#### ADR-004 目录扫描并发模型：有界并行 + 惰性展开 + 可视区优先 + 持久 stat/hash 缓存

- **背景**：FR-DIR-043（后台扫描/展开策略三态）、FR-BIG-001（快速测试先行、CRC 惰性）、NFR-PERF-001；10 万+ 节点目标；远程目录 IO 延迟高且需并发。
- **选项**：① 全量递归一次扫完再显示（简单，首屏慢）；② 纯惰性按展开扫描（首屏快，聚合状态不准）；③ 混合：顶层立即 + 后台全量 + 可视优先；④ 每目录一个 OS 线程（失控）；⑤ actor 池 + 工作窃取。
- **决策**：**③+⑤**。tokio 异步运行时，目录枚举任务以 actor 化"扫描单元"入队，信号量限并发（本地默认 min(32, cpus*4)，远程按 profile 连接数）；队列带两级优先级（UI 可视/展开请求 > 后台全量扫描）；每目录聚合状态随 delta 增量上推。快速测试（size/timestamp/属性）在扫描线程内联完成；内容比较（CRC/二进制/规则）进入独立的比较工作池，受"快速测试相同则跳过"门控。(path, size, mtime_ns) → 内容比较结果的**持久缓存**（SQLite，Meld CacheResult 模式）跨会话复用；zip 等预计算 CRC 直接采用。全链路 CancellationToken 取消。
- **后果**：目录模型必须是"状态机 + 增量事件"而非一次性返回；后台扫描与用户操作竞态需要 rev 乐观并发（UI 端操作基于过期 rev 被引擎拒绝并要求 resync）；缓存失效依赖 mtime+size。
- **状态**：已采纳（ai-dir/quick.rs、cache.rs、align.rs、filter.rs、execute.rs、merge3way.rs 共同体现该模型，pb-03 10 万项 1.54s 达标）。
- **影响范围**：ai-dir（quick.rs、cache.rs、filter.rs、align.rs、execute.rs）、ai-vfs（route.rs）。

#### ADR-005 会话持久化格式：版本化单一 JSON 文档 + 原子写 + .bak

- **背景**：SRS 2.6 实测 BC 的 BCSessions.xml（类型化会话节点 + TSessionFolder 树 + State 子结构）、BCState.xml（MRU/窗口）、每次保存生成 .bak；FR-SES-001/003/006 的保存/默认值/作用域；FR-SET-001 便携模式。
- **选项**：① 对齐 BC 的 XML（可互操作）；② 单一 JSON 文档；③ 每会话一文件的目录树；④ SQLite。
- **决策**：**②**。sessions.json（{version, folders:[...], sessions:[...]}，节点结构与 BC XML 同构：类型化节点 + 嵌套文件夹 + state 子对象）与 state.json（MRU/窗口/更新检查状态）分置；写入用"临时文件 + rename"原子替换，成功后滚动一份 .bak。作用域继承（全局→类型默认→会话，FR-SES-006）在文档内以"设置对象只存覆盖项、读取时逐层合并"实现。
- **后果**：人可读、diff 友好、迁移简单；BC BCSessions.xml 的**只读导入器**列为 V2.0 交付（FR-SET-002 导入导出体系的一部分）；单文件在会话数极多（>2000）时读写性能需要基准看护（预期无忧：纯文本 < 5MB）。
- **状态**：已采纳（ui/session/storage.ts、storageAdapter.ts 实现该格式）。
- **影响范围**：ui/session/、ai-engine 会话持久化侧（与 FR-SES-001/006 对齐）。

#### ADR-006 正则引擎：`regex` + `fancy-regex` 双引擎，PCRE 兼容子集

- **背景**：SRS 语法项/查找替换/重命名/其他过滤器均以 PCRE 语义描述（含前后查找的可能用法）；FR-TXT-022 要求"插入正则表达式元素"辅助 UI。
- **决策**：默认 regex crate（线性时间，无回溯爆炸）；语法含 lookaround/backreference 时自动切 fancy-regex（MIT，回溯 + 超时保护）。文档化不支持的 PCRE 特性清单（递归子模式、\G、callout）。
- **后果**：杜绝 ReDoS（安全 NFR-SEC）；与 PCRE 的行为差异在帮助文档"正则参考"页明示（冲突点 C1）。
- **状态**：已采纳（与 FR-TXT-022 及 FR-FMT-003 对齐）。
- **影响范围**：正则使用方（text-compare rulesRuntime、findPanel、renameTemplate、otherFilters）。

#### ADR-007 远程 VFS：rclone sidecar，按需下载组件

- **背景**：FR-VFS-001 覆盖 FTP/FTPS/SFTP/WebDAV/S3/Dropbox/OneDrive/SVN/MTP/HTTP；自研全部协议成本极高；调研报告推荐 rclone（MIT，70+ 后端）sidecar 方式。
- **决策**：远程访问统一走 rclone sidecar（rc JSON-RPC，仅 localhost，随机端口 + token）。FTP 明确列为例外：P1 用 Rust suppaftp + ssh2 自研（对齐 BC 的 FTP 深度调优卖点）；SFTP 在 V1.0 先走 rclone（够用），V2.0 评估自研深度参数。
- **后果**：分发体积与安全面（风险 R4）——远程支持为**可选组件**，首次使用时引导下载或随安装包提供勾选；SVN 仓库（FR-VFS-002b）通过 svn CLI 或 rclone webdav 桥接实现（V2.0）。
- **状态**：已采纳（ai-vfs 的 ftp.rs / route.rs / atomic.rs / crc32.rs / encoding.rs / local.rs 构成底层，FTPS/SFTP 仍待补齐）。
- **影响范围**：ai-vfs、scripts/build-app.sh（引擎随包）、P12（zip 可写✅、FTP✅、FTPS+SFTP 待）。

#### ADR-008 文本编辑器组件：CodeMirror 6 为编辑内核 + 自绘 diff 布局层

- **背景**：FR-TXT-020 全功能编辑、编辑即实时重 diff、行内高亮、可见空白、语法高亮、自动换行（BC5）、大文件虚拟化；Monaco 大文件弱且 merge editor 不随 npm 包发布。
- **决策**：**CodeMirror 6**（MIT）作为文本编辑内核（撤销栈、输入法、无障碍、行内 widget），差异布局（gutter、行背景、对齐占位空行、三窗格同步）在 CM6 之上自研"对齐层"扩展；@codemirror/merge 仅作交互参考不复用其布局引擎（我们要的是 BC 式 section 模型而非通用 merge 装饰）。语法高亮：Shiki（TextMate 语法）离线注入 token；超长行/超大 hunk 降级策略对齐 delta。
- **后果**：自研对齐层是 UI 侧最大技术风险之一（风险 R10），walking skeleton 即验证；十六进制/表格视图完全自绘（canvas + 虚拟滚动），不用编辑器组件。
- **状态**：已采纳（text-compare 视图、AlignedPane、OverviewBar、FindPanel 等围绕 CM6 构建）。
- **影响范围**：ui/views/text-compare/*、ai-core/progressive.rs（渐进 diff 与 CM6 增量刷新耦合）。

#### ADR-009 许可与 Pro 特性门控：特性开关而非架构分叉

- **背景**：SRS 1.2：Pro 专属 = 三向合并/文本替换/对齐覆盖/SCC/SFTP/注册表比较；"架构上所有会话类型统一实现，由许可证状态决定可用性"。
- **决策**：统一 LicenseCapabilities（引擎启动时注入，协议 initialize 返回）；功能注册表按 capability 声明；UI 与 CLI 双端统一门控。开源/自用场景默认全能力（等价 Pro 试用态）。
- **后果**：P2/Pro 功能开发顺序完全由开发计划的价值排序决定，不被许可体系拖拽。
- **状态**：已采纳（ai-protocol 的 LicenseCapabilities 类型位于 protocol types 层，initialize 握手返回能力集）。
- **影响范围**：ai-protocol/types.rs、协议 initialize、ui/protocol/client.ts（依据能力集隐藏不可用视图）。

#### ADR-010 与 Beyond Compare 的兼容边界：行为兼容优先，数据格式不承诺双向

- **背景**：目标是"完整复刻功能"，用户已有 BC 使用习惯与资产（会话、脚本、.bcss、右键菜单语义）。
- **决策**：① CLI 参数/开关/退出码**语义兼容**（FR-CLI-003/004 照搬，`/` 与 `-` 前缀按平台）；② 脚本语言**文法兼容**（C5）；③ 会话 XML 只读导入（V2.0）；④ .bcss 快照不兼容，提供自有 .aicss；⑤ 颜色/快捷键默认值对齐 BC（降低迁移成本）。
- **后果**：既有 BC 脚本与 VCS 集成配置（difftool/mergetool 指向）可以平移；二进制资产（registry.dat 等）完全不做兼容。
- **状态**：已采纳（CLI 退出码矩阵 0/1/2 已在 engine 层测试覆盖）。
- **影响范围**：engine/ai-engine/server.rs、aic CLI、report_cmd.rs、ai-core/report.rs。

#### ADR-011 桌面发行形态：引擎随包分发 + 壳内引擎解析顺序固定

- **背景**：ADR-002/003 规定引擎为独立进程（sidecar，stdio JSON-RPC），但 Tauri 2 的 bundle **不自动携带引擎二进制**；壳在 release 下须能定位引擎，否则发行包启动即报「未找到引擎可执行文件」。两轮踩坑：① tauri build --bundles dmg 会重建 bundle/macos/*.app，把后置放入的引擎覆盖掉；② bundle_dmg.sh 需挂载/卸载卷，无头/沙箱环境以 `hdiutil couldn't unmount - 资源忙` 失败。
- **选项**：A Tauri externalBin；B 打包后手工把引擎复制进 Contents/MacOS/ 并重新签名；C 引擎链接进壳（同进程，违背 ADR-002 进程隔离）；D 安装期单独安装引擎到系统目录。
- **决策**：**B**（scripts/build-app.sh 固化：引擎 release → 前端 → tauri build --bundles app → 复制 ai-engine 进 ai-compare.app/Contents/MacOS/ → codesign --force --deep --sign - 重建签名）。壳内引擎解析顺序**冻结**为：AI_ENGINE_PATH 环境变量/显式参数 → debug 构建的仓库约定路径 `<repo>/target/debug/ai-engine` → **release 下与可执行文件同目录**（macOS 即 Contents/MacOS/ai-engine）。DMG 用 hdiutil create -srcfolder 生成（不挂载卷）。
- **后果**：① 发行包自包含，但**新增可执行文件会使既有签名失效**，故"复制 + 重签名"必须成对执行；② AI_ENGINE_PATH 与 debug 路径在 release 下不参与解析，杜绝发行包误用开发机上的慢/异版本引擎；③ 缺引擎时的报错文案按 debug_assertions 分流——release 提示"安装包不完整，请重新获取"；④ A（externalBin）留作后续选项；⑤ 签名当前为 ad-hoc，**公证（notarization）与自动更新仍属 P13 未完成项**。
- **状态**：已采纳（scripts/build-app.sh 为发行管线唯一入口，.dmg/.app 已可交付）。
- **影响范围**：scripts/build-app.sh、ui/src-tauri/build.rs、ui/src-tauri/Cargo.toml、src-tauri/binaries/（预留 externalBin 目录）。

**图表来源**
- [docs/03-架构设计文档.md:295-465](file://docs/03-架构设计文档.md#L295-L465)

### C.3 架构图演进示意

下图把 11 条 ADR 归类到五个架构层面，便于追踪"一条 ADR 改动影响的模块"。

```mermaid
flowchart TB
    subgraph L5_UI["UI 层（ADR-001/008）"]
        A001["ADR-001 Tauri2+Web"]
        A008["ADR-008 CodeMirror6"]
    end

    subgraph L3_PROT["协议层（ADR-003/009/010）"]
        A003["ADR-003 JSON-RPC over stdio"]
        A009["ADR-009 LicenseCapabilities"]
        A010["ADR-010 BC 兼容边界"]
    end

    subgraph L2_ENGINE["引擎层（ADR-002/004/006）"]
        A002["ADR-002 Rust headless"]
        A004["ADR-004 有界并行扫描"]
        A006["ADR-006 正则双引擎"]
    end

    subgraph L1_VFS["VFS 层（ADR-007）"]
        A007["ADR-007 rclone sidecar"]
    end

    subgraph CROSS_CUT["横切（ADR-005/011）"]
        A005["ADR-005 会话 JSON + .bak"]
        A011["ADR-011 发行与签名"]
    end

    A001 --> A003
    A008 --> A003
    A003 --> A002
    A009 --> A002
    A010 --> A002
    A002 --> A004
    A002 --> A006
    A004 --> A007
    A005 --> A002
    A011 --> A001
```

**图表来源**
- [docs/03-架构设计文档.md:295-465](file://docs/03-架构设计文档.md#L295-L465)

### C.4 ADR 与开发计划的交叉索引

| ADR | docs/03 引用位置 | 对应开发计划阶段 | 当前实现位置 |
| --- | --- | --- | --- |
| ADR-001 | 2.4 ADR-001 | P0（UI 线） | ui/package.json、ui/vite.config.ts |
| ADR-002 | 2.4 ADR-002 / 3.1 | P0–P3 | engine/Cargo.toml（五 crate） |
| ADR-003 | 2.3 / 2.3.3 / 2.4 ADR-003 | P3 | ai-protocol/src/lib.rs、ui/protocol/client.ts |
| ADR-004 | 2.4 ADR-004 | P2 | ai-dir/quick.rs、ai-dir/cache.rs |
| ADR-005 | 2.4 ADR-005 / 4.3 节 | P4 / P10 | ui/session/storage.ts、engine 会话持久化 |
| ADR-006 | 2.4 ADR-006 / 冲突点 C1 | P5 / P10 | text-compare/rulesRuntime.ts |
| ADR-007 | 2.4 ADR-007 | P12 | ai-vfs/ftp.rs、route.rs |
| ADR-008 | 2.4 ADR-008 | P5 | ui/views/text-compare/* |
| ADR-009 | 2.4 ADR-009 | P2（Pro 能力） | ai-protocol/types.rs（LicenseCapabilities） |
| ADR-010 | 2.4 ADR-010 | P3 | ai-engine/server.rs、aic CLI |
| ADR-011 | 2.4 ADR-011 | P13 | scripts/build-app.sh |

**章节来源**
- [docs/03-架构设计文档.md:295-465](file://docs/03-架构设计文档.md#L295-L465)

---

## 附录 D：后续迭代新增 ADR 的流程

### D.1 为什么需要统一的 ADR 流程

当前 `docs/03-架构设计文档.md` 第 2.4 节已有注释"所有 ADR 一经批准即冻结，修订需走变更记录"；`PROGRESS.md` 的开发约定也明确要求："遵循 docs/03 架构决策；如需偏离，先在 docs/03 追加 ADR 再动手"。因此，任何新的架构取舍都应遵循既定流程，而不是直接改代码。

### D.2 新增 ADR 的步骤

```mermaid
flowchart TD
    Start(["发现需要架构决策的问题"]) --> Draft["起草 ADR 草稿<br/>格式：背景 / 选项 / 决策 / 后果"]
    Draft --> Scope{"是否影响多个 crate？"}
    Scope -->|是| Impact["列出影响范围（crate / 协议 / 测试 / 构建）"]
    Scope -->|否| Review["内部讨论"]
    Impact --> Review
    Review --> Approve{"是否获得批准？"}
    Approve -->|否| Revise["回到草案修改"]
    Approve -->|是| Append["在 docs/03 的 2.4 节追加 ADR-NNN"]
    Append --> Update["更新附录 C 汇总表（主题 / 影响范围 / 状态）"]
    Update --> Commit["提交变更，并在提交信息中引用 ADR-NNN"]
    Commit --> Done(["可在代码中按新决策实施"])
    Revise --> Draft
```

### D.3 新增 ADR 的模板

```markdown
### ADR-NNN <标题>

- **背景**：<问题产生的原因，引用 SRS 需求编号与现有 ADR 关联。>
- **选项**：<A ...；B ...；C ...>
- **决策**：<最终选择及其理由。>
- **后果**：<代价、风险缓解、回滚方案、受影响模块列表。>
- **状态**：已采纳 / 已否决 / 试验中。
- **影响范围**：涉及的 crate / 协议方法 / 测试 / 构建脚本。
```

### D.4 新增 ADR 时应核对的检查清单

1. 是否与已有 ADR 冲突？（特别是 ADR-002 引擎形态、ADR-003 协议、ADR-004 扫描并发、ADR-010 BC 兼容边界）
2. 是否改变 JSON-RPC 消息模型？若是，需同步更新 `ai-protocol/src/lib.rs` 与 `ui/protocol/client.ts`，并补充 golden 测试。
3. 是否影响 Protocol over Stdio（ADR-003）的可调试性？需确认 NDJSON 帧语义不变。
4. 是否影响 Standard Progressive Pipeline（渐进 diff 与 delta 推送）？需确认 UI 按 rev 追平的逻辑不受损。
5. 是否影响 Arena+Delta 模型（引擎持全量模型 + UI 窗口化取数）？需确认 L3 编排层的 rev 乐观并发不变。
6. 是否影响 TS 类型双向同步（ai-protocol ts-export ↔ ui/protocol/generated）？需在 ts-rs 注解变更后重新生成。
7. 是否在 `docs/03` 2.4 节追加了 ADR 条目，并在附录 C 汇总表更新了状态列？

**章节来源**
- [docs/03-架构设计文档.md:295-465](file://docs/03-架构设计文档.md#L295-L465)
- [PROGRESS.md:101-130](file://PROGRESS.md#L101-L130)

---

## 附录 E：关键术语速查

| 术语 | 出处 | 说明 |
| --- | --- | --- |
| FR | 需求规格说明书 | Function Requirement，功能需求（SRS 第 3、4 章） |
| NFR | 需求规格说明书 | Non-functional Requirement，非功能需求（SRS 第 5 章） |
| ADR | 架构设计文档 | Architecture Decision Record，架构决策记录 |
| Spec | 需求规格说明书 | Specification，规格语法（SRS §2.5） |
| MRU | SRS §2.6 | Most Recently Used，最近使用路径/过滤器历史 |
| Rev | 协议设计 | Revision，单调递增的会话模型版本号 |
| Delta | 协议设计 | 目录行或 diff 分段的增量变更 |
| Session | SRS §2.1 | 会话，一次比较任务的单位 |
| Subsession | SRS §2.1 | 子会话，从文件夹会话打开的文件会话 |
| Profile | SRS §2.1 | 配置文件，远程服务凭据集合 |
| Snapshot | SRS §2.1 | 快照，`.bcss` / `.aicss`，某时刻文件夹状态的记录 |

**章节来源**
- [docs/01-需求规格说明书.md:1-50](file://docs/01-需求规格说明书.md#L1-L50)
- [docs/01-需求规格说明书.md:50-120](file://docs/01-需求规格说明书.md#L50-L120)