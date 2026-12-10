# CLI 工具参考手册

<cite>
**本文档引用的文件**
- [cli/aic/src/main.rs](file://cli/aic/src/main.rs)
- [cli/aic/src/app.rs](file://cli/aic/src/app.rs)
- [cli/aic/src/report_cmd.rs](file://cli/aic/src/report_cmd.rs)
- [cli/aic/Cargo.toml](file://cli/aic/Cargo.toml)
- [cli/aic/src/bin/aicc.rs](file://cli/aic/src/bin/aicc.rs)
- [cli/aic/src/bin/aiscript.rs](file://cli/aic/src/bin/aiscript.rs)
- [Cargo.toml](file://Cargo.toml)
- [engine/ai-dir/src/quick.rs](file://engine/ai-dir/src/quick.rs)
- [tests/cli/cli_matrix_test.rs](file://tests/cli/cli_matrix_test.rs)
</cite>

## 目录

1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [命令详细参考](#命令详细参考)
6. [依赖关系分析](#依赖关系分析)
7. [性能考量](#性能考量)
8. [故障排查](#故障排查)
9. [结论](#结论)

## 简介

aic 是 ai-compare 的命令行入口，通过 `aic`、`aicc`、`aiscript` 三个二进制暴露统一契约：`aic` 负责 diff / merge / quick / report 等直接计算型操作，`aicc` 作为版本控制系统的 difftool / mergetool 包装器阻塞等待到比较完成并透传退出码，`aiscript` 是脚本解释器的独立薄壳。仓库采用 Cargo workspace 组织多个 crate（ai-protocol、ai-core、ai-vfs、ai-dir、ai-engine），CLI 包以进程内链接引擎库的形式构建，避免跨进程协议开销，同时保留 aicc 在同目录下 spawn 子进程的可选路径。

该工具的目标是提供稳定且可脚本化的比对语义：`aic diff` 输出 unified diff，`aic quick` 提供 size / crc / binary / rules 四模式快速判等与细分退出码，`aic merge` 实现三向合并并可对拍 git merge-file，`aic report` 生成 html / list / table / xml / patch / tree / stats / summary 报告，并为 VCS 生态提供 aicc 等待型集成。

## 项目结构

CLI 代码集中在 `cli/aic` 包中：`src/main.rs` 是最薄的进程入口，仅收集参数并调用 `app::run_cli`；`src/app.rs` 承载全部命令解析与执行主逻辑；`src/report_cmd.rs` 把 report 的子命令解耦为独立模块；`bin/aicc.rs` 与 `bin/aiscript.rs` 分别是 aicc、aiscript 两个二进制的入口。工作区由顶层 `Cargo.toml` 声明成员，CLI 包依赖 ai-core、ai-vfs、ai-dir、ai-protocol 及 tokio、regex、same-file。

```mermaid
graph TB
    A["aic 二进制<br/>src/main.rs"] --> B["app::run_cli<br/>src/app.rs"]
    C["aicc 二进制<br/>src/bin/aicc.rs"] --> B
    C --> D["spawn 同级 aic<br/>src/bin/aicc.rs"]
    E["aiscript 二进制<br/>src/bin/aiscript.rs"] --> F["aic::script<br/>脚本引擎"]
    B --> G["cmd_diff"]
    B --> H["cmd_quick"]
    B --> I["cmd_merge"]
    B --> J["report_cmd::cmd_report"]
    J --> K["ai_core::report"]
    B --> L["ai_core"]
    B --> M["ai_dir"]
    B --> N["ai_vfs"]
    O["tests/cli/cli_matrix_test.rs"] --> B
```

**图表来源**
- [cli/aic/src/main.rs:1-9](file://cli/aic/src/main.rs#L1-L9)
- [cli/aic/src/app.rs:1-200](file://cli/aic/src/app.rs#L1-L200)
- [cli/aic/src/bin/aicc.rs:1-100](file://cli/aic/src/bin/aicc.rs#L1-L100)
- [cli/aic/src/bin/aiscript.rs:1-16](file://cli/aic/src/bin/aiscript.rs#L1-L16)
- [tests/cli/cli_matrix_test.rs:1-20](file://tests/cli/cli_matrix_test.rs#L1-L20)

**本节源**
- [cli/aic/Cargo.toml:1-37](file://cli/aic/Cargo.toml#L1-L37)
- [Cargo.toml:1-43](file://Cargo.toml#L1-L43)
- [cli/aic/src/main.rs:1-9](file://cli/aic/src/main.rs#L1-L9)

## 核心组件

| 组件 | 文件 | 职责 |
| --- | --- | --- |
| `main` | `cli/aic/src/main.rs` | 收集 `std::env::args()`（跳过程序名）后调用 `aic::app::run_cli` |
| `run_cli` | `cli/aic/src/app.rs` | 命令分发：diff / merge / quick / report / script / @script 位置形参 / help / version |
| `parse_diff_flags`、`cmd_diff` | `cli/aic/src/app.rs` | diff 选项解析、unified diff 渲染、目录递归 diff |
| `cmd_quick`、`run_quick` | `cli/aic/src/app.rs` | 四模式快速判等：size / crc / binary / rules |
| `cmd_merge`、`run_merge` | `cli/aic/src/app.rs` | 三向合并：marker / auto 输出策略、冲突标记、未决冲突退出码 |
| `ReportFlags`、`cmd_report`、`run_report` | `cli/aic/src/report_cmd.rs` | 报告布局解析、快照构造（text/dir/table/hex）、模板命名与输出 |
| `map_vcs_args`、`spawn_wrapped` | `cli/aic/src/bin/aicc.rs` | VCS 参数映射、GUI 开关剥离、同目录 spawn aic 或进程内回退 |
| aiscript 入口 | `cli/aic/src/bin/aiscript.rs` | 转发给 `aic::script::run_cli_script` |
| quick 判定内核 | `engine/ai-dir/src/quick.rs` | 快速判定结果、mtime 容差、DST/时区边界规则 |

**本节源**
- [cli/aic/src/main.rs:1-9](file://cli/aic/src/main.rs#L1-L9)
- [cli/aic/src/app.rs:1-200](file://cli/aic/src/app.rs#L1-L200)
- [cli/aic/src/report_cmd.rs:1-200](file://cli/aic/src/report_cmd.rs#L1-L200)
- [cli/aic/src/bin/aicc.rs:1-100](file://cli/aic/src/bin/aicc.rs#L1-L100)
- [engine/ai-dir/src/quick.rs:1-60](file://engine/ai-dir/src/quick.rs#L1-L60)

## 架构总览

aic 的命令分发层是纯同步函数式流水线：`run_cli` 根据首个字符串选择具体命令处理函数，每个命令函数内部使用本地 tokio 单线程运行时 `block_on` 调用异步引擎接口（读文件、扫描目录、对比表格、十六进制等）。这样设计让 CLI 保持无外部服务依赖，同时在 diff / report 等 IO 密集路径上复用统一的 RouteFs/VfsPath 抽象。

```mermaid
flowchart TD
    Entry["进程启动<br/>main.rs"] --> Dispatch["run_cli<br/>按首参分发"]
    Dispatch --> Diff{"diff?"}
    Dispatch --> Quick{"quick?"}
    Dispatch --> Merge{"merge?"}
    Dispatch --> Report{"report?"}
    Dispatch --> Help{"help/version?"}
    Dispatch --> Other{"其他/未知"}
    Diff --> ParseDiff["parse_diff_flags"]
    ParseDiff --> RunDiff["run_diff / run_dir_diff"]
    Quick --> ParseQuick["cmd_quick"]
    ParseQuick --> RunQuick["run_quick"]
    Merge --> ParseMerge["cmd_merge"]
    ParseMerge --> RunMerge["run_merge"]
    Report --> ParseReport["report_cmd::cmd_report"]
    ParseReport --> RunReport["run_report"]
    RunDiff --> Exit["EXIT_SAME / EXIT_DIFF / EXIT_ERROR"]
    RunQuick --> Exit2["verdict_exit_code"]
    RunMerge --> Exit3["EXIT_SAME / conflict_exit_code / EXIT_ERROR"]
    RunReport --> Exit4["EXIT_SAME / EXIT_ERROR"]
    Help --> ExitSame["EXIT_SAME"]
    Other --> ExitError["EXIT_ERROR"]
```

**图表来源**
- [cli/aic/src/app.rs:1-200](file://cli/aic/src/app.rs#L1-L200)
- [cli/aic/src/report_cmd.rs:1-200](file://cli/aic/src/report_cmd.rs#L1-L200)

**本节源**
- [cli/aic/src/app.rs:1-200](file://cli/aic/src/app.rs#L1-L200)

## 命令详细参考

### aic 主命令与命令分发

`main` 仅做参数收集与转发，真正语义在 `app::run_cli`：首参为 `diff` / `merge` / `quick` / `report` / `table` / `hex` / `picture` / `patch` / `script` 时走对应分支；以 `@` 开头的参数被视作脚本路径，并把剩余参数作为脚本参数传入 `run_cli_script`；`--help`、`-h`、`help` 打印用法并返回成功退出码；`--version`、`-V` 输出包版本号；其它情况打印用法并返回错误退出码。

**本节源**
- [cli/aic/src/main.rs:1-9](file://cli/aic/src/main.rs#L1-L9)
- [cli/aic/src/app.rs:1-200](file://cli/aic/src/app.rs#L1-L200)

### aic diff：文本与目录统一 diff

#### 参数表

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `<left>` | 位置参数 | 左侧文件或目录路径 |
| `<right>` | 位置参数 | 右侧文件或目录路径 |
| `-U <n>` / `--unified <n>` | 数字 | 上下文行数，默认 3 |
| `--algo <算法>` | standard/myers/patience/histogram | 行对齐算法 |
| `-w` / `--ignore-whitespace` | 标志 | 忽略所有空白差异 |
| `--ignore-whitespace-amount` | 标志 | 忽略空白数量差异 |
| `-i` / `--ignore-case` | 标志 | 忽略大小写差异 |
| `--compare-eol` | 标志 | 参与换行符比较 |
| `--color auto\|always\|never` | 字符串 | 颜色模式，自动检测是否终端 |
| `--rules <path>` | 路径 | 加载全局规则文档（rules.json 形态） |
| `--format-load <path>` | 路径 | 加载格式集（.bcpack / JSON） |

#### 行为与输出格式

对两个文本文件，`run_diff` 使用 `LineTable` 拆分两侧文本后调用 `ai_core::diff_config`，得到分节输出后再用 `render_unified` 渲染为 unified diff 字符串写入标准输出。若所有分节均为 `Equal`，则不产生任何输出并以 0 退出；否则输出 unified diff 并以 1 退出。

当两侧均为目录时走 `run_dir_diff`：通过 `ai_dir::scan` 全量扫描，使用 mtime 容差 0、内容比较 Always 的比较准则，渲染 `diff -rq` 风格摘要；结果为空则 0 退出，否则 1 退出。若一侧是目录另一侧不是，报错返回 2。

#### 退出码

| 值 | 含义 |
| --- | --- |
| 0 | 相同或未产出差异 |
| 1 | 存在差异 |
| 2 | 参数或 IO 错误 |

#### 示例

```text
aic diff file_a.txt file_b.txt
aic diff --algo patience -U 5 left/ right/
aic diff --ignore-whitespace --ignore-case a.txt b.txt
aic diff --rules rules.json --format-load formats.bcpack x.txt y.txt
```

#### 常见错误

- “diff 需要恰好两个路径参数”：未传满或多余的位置参数。
- “未知参数”：非支持的 `-xxx` 开关。
- “目录只能与目录比较”：一侧目录另一侧文件。
- 路径读取失败时 stderr 输出错误信息并以 2 退出。

**本节源**
- [cli/aic/src/app.rs:200-618](file://cli/aic/src/app.rs#L200-L618)
- [tests/cli/cli_matrix_test.rs:120-200](file://tests/cli/cli_matrix_test.rs#L120-L200)

### aic quick：四模式快速判等

#### 参数表

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `<left>` | 位置参数 | 左侧路径 |
| `<right>` | 位置参数 | 右侧路径 |
| `--mode <模式>` / `-m <模式>` | size/crc/binary/rules | 比较模式，缺省 crc |
| `-w` / `--ignore-whitespace` | 标志 | rules 模式下把三类空白标记为不重要 |
| `-i` / `--ignore-case` | 标志 | rules 模式下把大小写标记为不重要 |

#### 语义与输出

- **size**：比较大小；目录模式下设置 mtime 容差为 `u32::MAX` 且 `content_compare=Never`，即不做内容比较。
- **crc**：同大小下使用分块 CRC 哈希比对；目录模式进入 `ai_dir::scan` 内容比较。
- **binary**：同大小下逐字节内容比较。
- **rules**：单文件走 `rules_classify_file` 基于重要性模型分类，再汇总目录差异；二进制文件回退二进制判等。

单文件路径打印 `判定标签: 左路径 右路径 (mode=..., size=N)B`；目录路径打印 `判定标签: 左路径 右路径 (mode=..., rows=M, contentDiff=N, orphans=Lx/Ry)`。

#### 退出码

| 值 | 含义 |
| --- | --- |
| 0 | 相同 |
| 1 | 不同（通用分支；测试覆盖 0/1/2 基础层） |
| 2 | 参数错误或 IO 失败 |
| 11 | 二进制差异（crc/binary/rules 下的内容级差异） |
| 12 | 相似：仅有不重要差异（rules 且忽略不重要） |
| 13 | 基于规则的差异（rules 重要差异） |

矩阵断言覆盖了相同 -> 0、文本差异 -> 1/13、二进制差异 -> 11、rules + 忽略不重要 -> 12、非法 mode -> 2、无参打印用法 -> 2。

#### 示例

```text
aic quick a.bin b.bin
aic quick --mode binary dir_left/ dir_right/
aic quick --mode rules --ignore-whitespace --ignore-case a.txt b.txt
```

#### 常见错误

- “quick 需要恰好两个路径参数”
- “--mode 仅支持 size|crc|binary|rules”
- 目录左右类型不一致时报“目录只能与目录比较”

**本节源**
- [cli/aic/src/app.rs:620-900](file://cli/aic/src/app.rs#L620-L900)
- [tests/cli/cli_matrix_test.rs:200-340](file://tests/cli/cli_matrix_test.rs#L200-L340)

### aic merge：三向合并

#### 参数表

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `<base>` | 位置参数 | base 版本 |
| `<left>` | 位置参数 | left 版本 |
| `<right>` | 位置参数 | right 版本 |
| `-o <路径>` / `--output` / `--mergeoutput` | 路径 | 写出合并结果；缺省写 stdout |
| `--auto` / `--automerge` | 标志 | 自动合成文本模式 |
| `--marker` | 标志 | 标记模式（默认，写入冲突标记） |
| `--diff3` | 标志 | 附 ||||||| base 段 |
| `--conflict-exit-code <n>` | 数字 | 未决冲突退出码；默认 1；不允许占用 0/2/11/12/13 |
| `--favor-left` / `--favorleft` | 标志 | 优先左侧 |
| `--favor-right` / `--favorright` | 标志 | 优先右侧 |
| `-iu` / `--ignore-unimportant` | 标志 | 打开忽略不重要差异；空白 + 大小写标记为不重要 |
| `--on-conflict <策略>` | left/right/base/center/leftThenRight/rightThenLeft | 未决冲突默认策略 |
| `--conflict-window <n>` | 数字 | 冲突窗口大小 |
| `-w` / `--ignore-whitespace` | 标志 | 空白忽略 |
| `-i` / `--ignore-case` | 标志 | 忽略大小写 |
| `--compare-eol` | 标志 | 参与换行符比较 |

#### 合并语义与输出

解析完成后校验位置参数个数必须为 3，然后解析 VFS 路径、读取 base/left/right 文本并转为 `LineTable`。`run_merge` 调用 `ai_core::merge3` 构建模型，依据输出模式填充 `SynthesizeOptions`：

- **marker 模式**：未决冲突以 `MarkerStyle::Merge` 或 `MarkerStyle::Diff3` 写出 `<<<<<<<` / `=======` / `>>>>>>>`（以及 --diff3 的 `|||||||` base 行），side_label 直接使用传入路径原串，与 GNU diff3 -m、git merge-file 的 argv 标签约定同形。
- **auto 模式**：未决冲突按 `--on-conflict` 解析出的 `ConflictDefault` 转成 `UnresolvedPolicy` 自动合成为文本。

结果写出到 `-o` 指定文件或 stdout；未决冲突列表为空返回成功 0，否则输出未决冲突计数和 ID 列表并以 `--conflict-exit-code` 指定的退出码返回。

#### 退出码

| 值 | 含义 |
| --- | --- |
| 0 | 无未决冲突 |
| 1 | 有未决冲突（默认 conflict-exit-code） |
| 2 | 参数或 IO 错误 |
| 14 | 可选冲突码（FR-CLI-004 语义；不能设为 0/2/11/12/13） |

#### 与 git merge-file 对拍保证

`run_merge` 中标签取自原始路径字符串、冲突标记样式与输出结构直接对接 ai-core 的 synthesize API；测试矩阵中对 diff 的 unified 文件头、“+/-”行、hunk 计数等行为有明确断言，merge 的冲突退出码由 CI 矩阵验证，确保与约定兼容。

#### 示例

```text
aic merge base.txt local.txt remote.txt
aic merge -o merged.txt --auto --on-conflict leftThenRight base.txt local.txt remote.txt
aic merge --marker --diff3 --conflict-exit-code 14 base.txt local.txt remote.txt
```

#### 常见错误

- “merge 需要恰好三个路径参数”
- “-o 需要输出路径参数”
- “--conflict-exit-code 不可为 …（该码已占用）”
- “--on-conflict 仅支持 …”
- “--conflict-window 需要数字参数”

**本节源**
- [cli/aic/src/app.rs:618-1016](file://cli/aic/src/app.rs#L618-L1016)
- [tests/cli/cli_matrix_test.rs:340-400](file://tests/cli/cli_matrix_test.rs#L340-L400)

### aic report：多格式报告生成

#### 参数表

| 参数 | 类型 | 说明 |
| --- | --- | --- |
| `<left>` | 位置参数 | 左侧路径 |
| `<right>` | 位置参数 | 右侧路径 |
| `--layout <布局名>` | summary/side-by-side/interleaved/patch/html/xml/csv/tree/list/stats | 必填布局 |
| `-o <路径>` / `--output` | 路径 | 输出文件；支持 `%f/%F/%k/%t` 等占位符；无 -o 写 stdout |
| `--title <标题>` | 字符串 | 报告标题 |
| `--display <过滤器>` | all/mismatches/context/matches | 显示过滤 |
| `--dir-display <过滤器>` | all/mismatches/no-orphans/orphans/... | 目录行过滤 |
| `-iu` / `--ignore-unimportant` | 标志 | 忽略不重要差异 |
| `--line-numbers` / `-ln` | 标志 | 行号 |
| `-U <n>` / `--context <n>` | 数字 | 上下文行数 |
| `--patch-style unified/context/normal` | 字符串 | patch 布局样式 |
| `--tsv` | 标志 | TSV 分隔符 |
| `--color` / `--mono` | 标志 | 强制颜色/单色 |
| `--wrap none/character/word` | 字符串 | 换行方式 |
| `--wrap-columns <n>` | 正整数 | 换行列宽 |
| `--columns spec` | size,timestamp,attributes,crc,vcs,revision,version,owner,group,none | 目录列开关 |
| `--file-links` | 标志 | 包含文件链接 |
| `--kind auto/dir/text/table/hex` | 字符串 | 输入类型自动或强制判别 |
| `--rules <path>` | 路径 | 规则文档 |
| `--format-load <path>` | 路径 | 格式集 |

#### 生成流程

`cmd_report` 解析所有 flag 后要求恰好两个位置参数且必须给出 `--layout`。随后创建 tokio 运行时并调用 `run_report`：先 stat 左右路径，再按 `--kind` 决定构建哪类快照：

- **table**：解析两侧文本为表格模型并输出行列、单元格状态与摘要。
- **hex**：按字节读取并使用 hex diff 模型构造状态映射。
- **dir** 或 **auto 且两侧都是目录**：走 `ai_dir::scan`，把 DirNode 映射为 `DirReportRow`，聚合 DirReportStats。
- **text** 或其它：对两侧文本建 LineTable 后构造 TextSnapshot。

之后构造 `ReportOptions` 交给 `ai_core::report::render_report` 渲染为字符串；如果指定 `-o`，先用 `now_epoch_ms()` 与左右基名、快照 kind 构建 `ReportNaming`，调用 `expand_template` 展开模板，再用 `layout_extension(layout)` 补扩展名后落盘并在 stdout 打印路径；否则直接写 stdout。

#### 各布局输出说明

| 布局 | 语义 | 典型用途 |
| --- | --- | --- |
| summary | 统计摘要 | CI 快速判断是否有差异 |
| side-by-side | 左右对照文本 | 人类阅读文本差异 |
| interleaved | 交错差异视图 | 精细审查变动区域 |
| patch | 补丁形式 | 便于后续 apply |
| html | 网页报告 | 归档与分享 |
| xml | 结构化数据 | 下游系统集成 |
| csv | CSV 行记录 | 表格分析 |
| tree | 目录树视图 | 目录差异概览 |
| list | 条目列表 | 明细导出 |
| stats | 目录统计 | 总量/仅单侧/内容差异等指标 |

#### 退出码

| 值 | 含义 |
| --- | --- |
| 0 | 报告已产出（无论是否存在差异） |
| 2 | 参数缺失、IO 错误、快照构建失败 |

#### 示例

```text
aic report --layout html --title "2026-12-08" a.txt b.txt
aic report --layout stats --dir-display orphans dir1/ dir2/ -o report_%k_stats.csv
aic report --layout xml --kind table --delimiter tab a.csv b.tsv
aic report --layout summary --ignore-unimportant --file-links left/ right/
```

#### 常见错误

- “report 需要恰好两个路径参数”
- “report 需要 --layout <布局名>”
- “--layout 仅支持 …”
- “-o 需要输出路径参数”
- “--title 需要标题参数”
- “--display 仅支持 all|mismatches|context|matches”
- “--wrap-columns 需要正整数”
- “--kind 仅支持 auto|dir|text|table|hex”

**本节源**
- [cli/aic/src/report_cmd.rs:1-200](file://cli/aic/src/report_cmd.rs#L1-L200)
- [cli/aic/src/report_cmd.rs:200-557](file://cli/aic/src/report_cmd.rs#L200-L557)

### aiscript 脚本解释器与 .aic 脚本语法

`aiscript` 二进制是一个薄壳：接收 `ai-compare/scripts` 约定的参数数组后交给 `aic::script::run_cli_script` 执行同一脚本引擎，与 `aic script run` 共享解析与执行语义。仓库中 aiscript 的语法定义位于脚本引擎模块，当前仓库快照未展开其源码；本参考手册只描述二进制契约。

#### 二进制契约

```text
aiscript <file.aicscript> [args...] [--var name=value] [--silent]
```

#### 退出码

| 值 | 含义 |
| --- | --- |
| 0 | 脚本成功 |
| 105 | 读取脚本失败 |
| 106 | 脚本语法错误 |
| 107 | 加载失败 |
| 2 | 运行期命令失败（stop-on-error） |

#### 与 aic 的关系

aic 的主分发支持以 `@` 开头的参数位置形参：`aic @script.aicscript [args...]`，该分支会构造 `[script_path, ...rest_args]` 并调用同样的 `run_cli_script`，从而让调度器和 CI 可以用两种等效入口触发脚本。

**本节源**
- [cli/aic/src/bin/aiscript.rs:1-16](file://cli/aic/src/bin/aiscript.rs#L1-L16)
- [cli/aic/src/app.rs:1-200](file://cli/aic/src/app.rs#L1-L200)

### aicc：wait-type difftool / mergetool 包装

#### 工作方式

aicc 的设计目标是让版本控制系统（Git、GitHub CLI 等）能够调用一个始终“等待到结束”的工具，退出码可直接反映 diff/merge 结果。

工作流程：

1. 剥离 BC GUI 兼容开关：`--fileviewer`、`-fv`、`--title1/--title2/--lefttitle/--righttitle`、`--title3/--title4` 及其 `=` 形式，以及 `--ro`、`-ro`、`--readonly`、`-ro1`、`-ro2`、`--leftreadonly`、`--rightreadonly`、`--filters=` 等键值开关。
2. 若显式带有 diff/merge/quick/help/version 等子命令，则把过滤后的完整参数串透传给 aic。
3. 若无子命令，按路径数量与是否含 `--` 前缀区分：
   - **difftool 裸双路径**：`a.txt b.txt` → 补充 `diff a.txt b.txt`。
   - **mergetool 四路径**：仅在**没有其它开关且路径数 >= 3** 时识别为 `BASE LOCAL REMOTE [MERGED]`，取第 2、第 3 个路径作为 `diff LOCAL REMOTE`；带开关调用不被识别为 mergetool，以免开关取值被误计为路径。
4. 找到与自身同级的 `aic` 二进制时 spawn 子进程并 `status()` 等待；`None` 退出码表示信号终止，按错误码处理。
5. 若同级不存在 `aic`（如单文件部署、测试环境），回退到进程内调用 `aic::app::run_cli`。

#### 退出码

与 aic 一致：0 相同、1 不同、2 错误、11~13 细分；aicc 透传时被包裹命令的退出码（屏蔽高位，按 `& 0xff`）。

#### Git/GitHub CLI 集成要点

- `git difftool` 传入 `"$LOCAL" "$REMOTE"`，匹配裸双路径到 `aic diff`。
- `git mergetool` 传入 `"$BASE" "$LOCAL" "$REMOTE" "$MERGED"`，匹配四路径到 `aic diff $LOCAL $REMOTE`；此形态不写 merged，冲突是否已解决由冲突标记判断，冒烟脚本用于验证该约定。
- GUI 开关被接受但忽略，因此即使上游传递了 title、viewers、readonly 也不会导致 aicc 拒绝命令。

#### 示例

```text
aicc old.txt new.txt
aicc --algo myers -w a.txt b.txt
aicc base.txt local.txt remote.txt merged.txt
aicc quick dir_a/ dir_b/ --mode crc
```

#### 常见错误

- 无任何可用位置参数时打印 aic 用法并以 2 退出。
- 找不到同级 `aic` 可执行文件时不走子进程路径，直接回退到进程内执行。

**本节源**
- [cli/aic/src/bin/aicc.rs:1-223](file://cli/aic/src/bin/aicc.rs#L1-L223)
- [tests/cli/cli_matrix_test.rs:360-400](file://tests/cli/cli_matrix_test.rs#L360-L400)

## 依赖关系分析

CLI 包在工作区中仅依赖内部 crate 的公开 API：ai-core 提供 diff_config、diff、merge3、synthesize、report、table、hex、FormatRegistry、RulesDocument、RuleSet、DirReportStats 等能力；ai-vfs 提供 RouteFs、VfsPath、EntryKind、StatInfo；ai-dir 提供 scan、ByNameAligner、CancelFlag、content_same 与 quick 判定；ai-protocol 提供 CompareCriteria、ContentCompareMode、ContentCompareResult、SideInfo、EntryKind、DirEntryStatus、DirScanStats 等传输层类型。

```mermaid
graph LR
    CLI["cli/aic"] --> CORE["ai-core"]
    CLI --> VFS["ai-vfs"]
    CLI --> DIR["ai-dir"]
    CLI --> PROTO["ai-protocol"]
    CORE --> PROTO
    DIR --> PROTO
    DIR --> VFS
    CLI -.-> TOKIO["tokio"]
```

**图表来源**
- [cli/aic/Cargo.toml:20-37](file://cli/aic/Cargo.toml#L20-L37)
- [Cargo.toml:20-43](file://Cargo.toml#L20-L43)

**本节源**
- [cli/aic/Cargo.toml:1-37](file://cli/aic/Cargo.toml#L1-L37)
- [Cargo.toml:1-43](file://Cargo.toml#L1-L43)

## 性能考量

- **运行时模型**：各命令函数统一使用 `tokio::runtime::Builder::new_current_thread().enable_all().build()` 再 `block_on`，属于轻线程模型，避免每次命令拉起独立线程池。
- **IO 路径**：文本 diff、report text/dir/table/hex、merge 都经 RouteFs + VfsPath 统一抽象，目录场景通过 ai-dir 一次 scan 得到 arena 行与 stats 再按需映射到报告行。
- **quick 模式裁剪**：size 模式在目录场景关闭内容比较，适合超大目录首次快速筛除；crc/binary/rules 才进入内容比对。
- **规则与格式集**：`--rules` 与 `--format-load` 在 diff 与 report 中均按“加载即生效”实现，先合并 FormatPack 注册表再由 RulesDocument 解析出 ImportanceOptions，对大文件的代价集中在规则解析阶段，不在循环内重复加载。
- **报告模板输出**：`-o` 模式先展开模板再补扩展名，只在最后一步做一次 fs 写；stdout 路径通过锁住 stdout 后一次性写入以减少系统调用抖动。
- **aicc 子进程 vs 进程内**：同目录存在 `aic` 时使用 spawn 子进程能利用独立地址空间；缺失时回退进程内调用，避免部署态硬依赖兄弟二进制。

[本节未直接分析具体源码片段，故不列出本节源]

## 故障排查

| 现象 | 可能原因 | 处理方式 |
| --- | --- | --- |
| 输出“unknown parameter” | 传入了不支持的 `-xxx` 开关 | 查看命令帮助；diff/quick/merge/report 的允许集合见各自章节 |
| 报“需要恰好 N 个路径参数” | 位置参数个数不符 | 检查 left/right、base/left/right 顺序 |
| quick 返回 11 | 二进制或内容差异 | 改用 `--mode size` 只看元数据；或加 `--ignore-unimportant` 观察 12 |
| quick 返回 13 | rules 存在重要差异 | 使用 `--ignore-whitespace/--ignore-case` 缩小差异范围 |
| merge 返回非 0 | 存在未决冲突 | 检查 `--on-conflict` 策略；改用 `--auto` 或追加 `--conflict-exit-code 14` 以便 CI 识别 |
| merge 报 conflict-exit-code 不可用 | 使用了 0/2/11/12/13 | 改用 14 或其他未占用值 |
| aicc 返回 2 | 无可用路径，或 aic 未被正确放置在同级目录且回退失败 | 确认 VCS 调用参数是否为 2 个或 4 个路径；调试时可检查是否落在进程内回退 |
| report 返回 2 且提示需要 layout | 漏传 `--layout` | 添加布局参数；html/xml/csv/tree/list/stats/summary 等均可 |
| report 模板输出路径不含扩展名 | 模板本身未带扩展名 | 工具会按 `layout_extension` 补齐；也可显式在模板里带上扩展名 |

**本节源**
- [cli/aic/src/app.rs:1-200](file://cli/aic/src/app.rs#L1-L200)
- [cli/aic/src/report_cmd.rs:1-200](file://cli/aic/src/report_cmd.rs#L1-L200)
- [cli/aic/src/bin/aicc.rs:1-100](file://cli/aic/src/bin/aicc.rs#L1-L100)

## 结论

aic 通过清晰的命令分层与稳定的退出码契约，把 ai-core 的文本 diff、三向合并、四模式快速判等、多格式报告等能力收敛为可直接进入 CI 与 VCS 生态的接口。`aic` 是直接使用者界面，`aicc` 用参数映射 + 子进程 wait 满足 difftool/mergetool 语义，`aiscript` 提供独立脚本入口并复用同一引擎。文档化参数表、退出码、示例与常见错误，可使自动化脚本在不依赖 GUI 的前提下稳定编排比对、合并与报告生成任务。

[本节未直接分析具体源码片段，故不列出本节源]