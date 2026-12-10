# 快速测试全集（QuickTest / QuickOutcome）

<cite>
**本文档引用的文件**   
- [quick.rs](file://engine/ai-dir/src/quick.rs)
- [lib.rs（ai-vfs）](file://engine/ai-vfs/src/lib.rs)
- [架构设计文档.md](file://docs/03-架构设计文档.md)
</cite>

## 目录

1. [引言](#引言)
2. [项目结构定位](#项目结构定位)
3. [核心组件总览](#核心组件总览)
4. [体系结构视角](#体系结构视角)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能与正确性特征](#性能与正确性特征)
8. [断言式用例集](#断言式用例集)
9. [故障排查指南](#故障排查指南)
10. [结论](#结论)

## 引言

快速测试子系统负责在**不读取文件内容**的前提下，对两侧目录对齐结果做“仅凭元数据”的早期判等。它把比较判定划分为三个可能取值：

- `Same`：所有可判定的快速项一致；
- `Diff(reason)`：某个快速项确定为异；
- `NeedContent`：快速项不一致，但可以通过读内容进一步解析。

这一层位于“无 IO、纯元数据”的边界上：构造只持有 `&CompareCriteria` 引用和属性掩码，判定只读取 `StatInfo`，因此可复用、可并行、易于测试。它同时承担两部分职责：

1. **加速路径**：多数同盘/版本控制系统导出的成对文件可在秒容差内直接 `Same`。
2. **降级路径**：当大小相同但 mtime 有差异时，退回 `NeedContent` 交由上层内容比较完成最终判定。

模块声明遵循需求编号 FR-DIR-010 及架构文档第 3.1.3 节约定的范围，包括 size、mtime（毫秒、容差、DST、时区）、文件名大小写、DOS 属性位与 Unix 权限/所有者/组元数据。

## 项目结构定位

| 包 | 角色 | 与本主题相关入口 |
| --- | --- | --- |
| engine/ai-dir | 目录对齐与比较编排 | `src/quick.rs` 中的 `QuickTest`、`QuickOutcome`、`QuickDiffReason` |
| engine/ai-vfs | 虚拟文件系统抽象与 stat 数据模型 | `StatInfo`、`EntryKind`、`dos_attr` 位字母转换 |
| ai-protocol | 配置类型与协议枚举 | `CompareCriteria`、`ContentCompareMode`、`ContentCompareMethod` |
| docs/03-架构设计文档 | 层级约定与设计依据 | L2 引擎层只做“行数组/字节流/元数据”处理，L1 VFS 是唯一 IO 层 |

快速测试不实现任何 I/O trait，也不持有任何可变状态；它通过生命周期参数 `'a` 借用 `CompareCriteria`，从而让调用方决定比较配置的生命周期与作用域。

```mermaid
graph TB
    subgraph "引擎层"
        quick["QuickTest<br/>verdict / mtimes_match"]
        outcome["QuickOutcome<br/>QuickDiffReason"]
    end

    subgraph "协议层"
        criteria["CompareCriteria"]
        mode["ContentCompareMode"]
        method["ContentCompareMethod"]
    end

    subgraph "VFS 层"
        stat["StatInfo"]
        dos["dos_attr<br/>from_letters/to_letters"]
    end

    criteria --> quick
    mode --> quick
    method --> quick
    stat --> quick
    dos --> quick
    outcome --> quick
```

**图表来源** 

- [quick.rs:1-30](file://engine/ai-dir/src/quick.rs#L1-L30)
- [lib.rs（ai-vfs）:125-170](file://engine/ai-vfs/src/lib.rs#L125-L170)

**章节来源**

- [quick.rs:1-40](file://engine/ai-dir/src/quick.rs#L1-L40)
- [架构设计文档.md:60-90](file://docs/03-架构设计文档.md#L60-L90)

## 核心组件总览

| 组件 | 可见性 | 职责 | 关键特性 |
| --- | --- | --- | --- |
| `QuickTest` | `pub` | 按 `CompareCriteria` 构造；执行五段元数据判定 | 无状态、可克隆、可复用 |
| `QuickOutcome` | `pub` | 三种快速判定结果 | 区分确定性 `Diff` 与可被内容覆盖的 `NeedContent` |
| `QuickDiffReason` | `pub` | 五种失败原因 | Size、Case、Attributes、UnixMeta、Mtime |
| `HOUR_MS` | `pub const` | DST / 时区判定的基准跨度 | 3,600,000 毫秒 |
| `mtimes_match` | `pub fn` | 毫秒级 mtime 匹配 | 容差 → DST → 时区顺序判断 |
| `name_eq_ignore_case` | `pub fn` | ASCII 文件名大小写忽略比较 | 字符数先相等，再逐个 to_lowercase |
| `attr_letters` | `pub fn` | DOS 属性位串映射 | 委托给 `ai_vfs::dos_attr::to_letters` |

**章节来源**

- [quick.rs:12-22](file://engine/ai-dir/src/quick.rs#L12-L22)
- [quick.rs:24-38](file://engine/ai-dir/src/quick.rs#L24-L38)
- [quick.rs:40-46](file://engine/ai-dir/src/quick.rs#L40-L46)

## 体系结构视角

### 调用者与上层解析

快速测试结果并不直接输出 UI 可用的 diff 结果，而是返回 `QuickOutcome`。由调用方的 lib.rs 或 session.rs 根据 `content_compare` 模式将其转换为最终语义：

- 若为 `Never` 且原因是 Mtime，上层映射为 `QuickDiff(Mtime)`；
- 其他 `Diff` 原因通常是不可覆盖的最终判定；
- 需要内容的分支交给内容比较管线。

```mermaid
flowchart TD
    entry["QuickTest::verdict"] --> size["比较 ls.size 与 rs.size"]
    size --> case_check{"是否启用<br/>compare_case"}
    case_check --> attr_gate{"compare_attributes?"}
    attr_gate --> unix_gate{"unix_meta?"}
    unix_gate --> rules_content{"RulesBased 且非 Never"}
    rules_content --> mtime_match["mtimes_match"]
    mtime_match --> content_mode{"content_compare"}
    content_mode --> never["Never"]
    content_mode --> other["Auto 或 Always"]
    never --> fast_diff["快速判定 Diff"]
    other --> need_content["NeedContent"]
```

[该图展示概念流程，不绑定具体实现分支，因此不提供图表来源]

**章节来源**

- [quick.rs:90-145](file://engine/ai-dir/src/quick.rs#L90-L145)

## 详细组件分析

### QuickTest 与属性掩码推导

`QuickTest::new(criteria)` 只保存 `criteria` 引用并推导 `attr_mask`：

- 若 `criteria.attribute_letters == Some(letters)`，则调用 `ai_vfs::dos_attr::from_letters(letters)` 把用户选择的字母子集转为位掩码；
- 若未提供，则使用 `0xFF` 作为默认全量掩码。

`0xFF` 的意义是：至少保留低 8 位全部可用属性位的参与权。`dos_attr` 当前只定义 `r=0x01`、`h=0x02`、`s=0x04`、`a=0x20`，其余高位保持未知；使用 `0xFF` 可以避免误删尚未显式定义的低位扩展位。

实际比较中，左右两侧的 `dos_attrs` 都要经过 `& attr_mask` 后再对比，因此用户选中的位决定“哪些属性差异构成判异”。

```mermaid
flowchart TD
    new(["QuickTest::new(criteria)"]) --> has_letters{"attribute_letters?"}
    has_letters -->|Some| letters["dos_attr::from_letters"]
    has_letters -->|None| full["attr_mask = 0xFF"]
    letters --> build["构建 QuickTest"]
    full --> build
    build --> verdict["后续 verdict 中按位屏蔽比较"]
```

**图表来源**

- [quick.rs:40-53](file://engine/ai-dir/src/quick.rs#L40-L53)
- [lib.rs（ai-vfs）:88-124](file://engine/ai-vfs/src/lib.rs#L88-L124)

**章节来源**

- [quick.rs:40-53](file://engine/ai-dir/src/quick.rs#L40-L53)
- [lib.rs（ai-vfs）:88-124](file://engine/ai-vfs/src/lib.rs#L88-L124)

### QuickOutcome 与 QuickDiffReason 的语义分层

`QuickOutcome` 区分**确定性**和**可覆盖性**：

| 取值 | 含义 | 能否被内容比较覆盖 |
| --- | --- | --- |
| `Same` | 所有已判定快速项一致 | 是：`content_compare=Always` 时会改写为 `NeedContent` |
| `Diff(reason)` | 某快速项确定判异 | Size、Case、Attributes、UnixMeta 不可覆盖；Mtime 可由上层按规则退回 `NeedContent` |
| `NeedContent` | 快速项不一致，应进行内容比较 | 不需要覆盖 |

`QuickDiffReason` 明确列出五种原因，其触发点分布在 `verdict` 的不同阶段：

| 原因 | 触发条件 | 判定性质 |
| --- | --- | --- |
| `Size` | 字节长度不同，且不处于 RulesBased 例外分支 | 最终判定 |
| `Case` | `compare_case=true`，两侧名称不同但忽略大小写后相同 | 最终判定 |
| `Attributes` | `compare_attributes=true`，屏蔽后的 DOS 属性位不同 | 最终判定 |
| `UnixMeta` | `unix_meta=true`，且两侧都有 `unix_mode` 且权限/uid/gid 不同 | 最终判定 |
| `Mtime` | mtime 超出容差且 `content_compare=Never` | 可由 Auto/Always 改写为 `NeedContent` |

**章节来源**

- [quick.rs:12-22](file://engine/ai-dir/src/quick.rs#L12-L22)
- [quick.rs:24-38](file://engine/ai-dir/src/quick.rs#L24-L38)
- [quick.rs:90-145](file://engine/ai-dir/src/quick.rs#L90-L145)

### verdict 判定顺序

`verdict` 的五条主线依次为：

1. **size 检查**  
   若 `ls.size != rs.size`，且 `rules_content == false`，立即返回 `Diff(Size)`。

2. **case 检查**  
   要求 `compare_case == true`；同时满足 lname 与 rname 不相同，以及 `name_eq_ignore_case(lname, rname) == true`。注意这是“原始字符串不相等”与“忽略大小写相等”的组合，因此完全相同的名称不会进入 case 分支。

3. **DOS attributes 检查**  
   只有在 `compare_attributes == true` 时才计算屏蔽后的左右属性位；两侧按位相等不同才返回 `Diff(Attributes)`。

4. **Unix meta 检查**  
   只有在 `unix_meta == true` 且 `ls.unix_mode` 与 `rs.unix_mode` 均为 `Some` 时才比较；权限用 `lm & 0o7777`、`rm & 0o7777` 过滤掉文件类型位，再对比 uid 与 gid。任一侧为 `None` 时整段跳过。

5. **rules_content 特判**  
   如果 `content_method == RulesBased` 且 `content_compare != Never`，再次检查两侧 size 不同。此时返回 `NeedContent` 而不是 `Diff(Size)`，因为基于规则的比较允许 CRLF/LF 等字节长度不同的等价内容。

6. **mtime 检查**  
   - 若 `mtimes_match(...)` 为真，且 `content_compare == Always` 则返回 `NeedContent`，否则返回 `Same`。
   - 若 mtime 判异：`Never` 返回 `Diff(Mtime)`；`Auto` 或 `Always` 返回 `NeedContent`。

```mermaid
flowchart TD
    start["开始"] --> s["size 不同且 rules_content=false?"]
    s -->|是| r1["返回 Diff(Size)"]
    s -->|否| c{"compare_case?<br/>名称不同?<br/>忽略大小写相等?"}
    c -->|是| r2["返回 Diff(Case)"]
    c -->|否| a{"compare_attributes?"}
    a -->|否| u{"unix_meta?"}
    a -->|是| ab{"屏蔽后属性位不同?"}
    ab -->|是| r3["返回 Diff(Attributes)"]
    ab -->|否| u
    u -->|否| rc["rules_content 且 size 不同?"]
    u -->|是| um{"两侧 unix_mode 都有值?<br/>权限或 uid/gid 不同?"}
    um -->|是| r4["返回 Diff(UnixMeta)"]
    um -->|否| rc
    rc -->|是| r5["返回 NeedContent"]
    rc -->|否| m{"mtimes_match?"}
    m -->|是| al{"content_compare==Always?"}
    al -->|是| r6["返回 NeedContent"]
    al -->|否| r7["返回 Same"]
    m -->|否| n{"content_compare?"}
    n -->|Never| r8["返回 Diff(Mtime)"]
    n -->|Auto| r9["返回 NeedContent"]
    n -->|Always| r10["返回 NeedContent"]
```

**图表来源**

- [quick.rs:90-145](file://engine/ai-dir/src/quick.rs#L90-L145)

**章节来源**

- [quick.rs:90-145](file://engine/ai-dir/src/quick.rs#L90-L145)

### mtimes_match 的毫秒容差、DST 与时区双重规则

`mtimes_match(l_ms, r_ms, criteria)` 的计算顺序决定了优先级：

1. 先计算绝对差值 `d = abs_diff(|l - r|)`，保证输入即使为任意时间序也能得到非负毫秒差。
2. **秒容差优先**：把 `mtime_tolerance_sec` 乘以 1000 并用 `saturating_mul` 避免溢出，若 `d <= tol_ms` 即认为匹配。
3. **DST 精确 1 小时**：只有 `ignore_dst_hour == true` 且 `d == HOUR_MS` 时匹配。
4. **时区整小时倍数**：只有 `ignore_tz_hour == true` 且 `d.is_multiple_of(HOUR_MS)` 时匹配。
5. 以上均不满足则返回 `false`。

重要边界语义：

| 情况 | 行为 |
| --- | --- |
| `d == 0` | 始终命中第一条 `d <= tol_ms`（容差默认≥0），语义为“恒同” |
| `d == 3_600_000` 且 `ignore_dst_hour == true` | DST 精确匹配 |
| `d == 2 * 3_600_000` 且 `ignore_tz_hour == true` | 时区倍数匹配 |
| `d == 5_400_000` | 不是完整小时整数倍，DST 与时区都不匹配 |
| `ignore_dst_hour == false` 且 `ignore_tz_hour == false` | 仅靠容差匹配 |

注释明确指出：**DST 规则是时区规则的真子集**。也就是说，只要 `ignore_tz_hour` 已使恰好一小时的差异匹配，单独关闭 `ignore_dst_hour` 不会破坏整倍数的时区语义。

`HOUR_MS` 常量统一为 3,600,000，避免在容差、DST、时区三条路径上散落硬编码数值。

```mermaid
flowchart TD
    in["入参 l_ms、r_ms、criteria"] --> d["d = abs_diff(l_ms, r_ms)"]
    d --> tol["tol_ms = mtime_tolerance_sec × 1000"]
    tol --> t{"d <= tol_ms?"}
    t -->|是| y1["true"]
    t -->|否| dst{"ignore_dst_hour &&<br/>d == HOUR_MS?"}
    dst -->|是| y2["true"]
    dst -->|否| tz{"ignore_tz_hour &&<br/>d 是 HOUR_MS 的整数倍?"}
    tz -->|是| y3["true"]
    tz -->|否| n["false"]
```

**图表来源**

- [quick.rs:147-165](file://engine/ai-dir/src/quick.rs#L147-L165)

**章节来源**

- [quick.rs:147-165](file://engine/ai-dir/src/quick.rs#L147-L165)

### name_eq_ignore_case 与 attr_letters

`name_eq_ignore_case(a, b)` 是两个阶段的复合条件：

1. 先用 `chars().count()` 确认两侧字符数量一致；
2. 再用 `zip` 逐字符取 `to_lowercase()` 后做相等比较。

由于 Rust `char` 对应 Unicode scalar value，这里真正作用于 ASCII 大小写字母；中文等非 ASCII 字符经 `to_lowercase()` 后仍保持不变，因此该函数用于“BC 名称比较默认行为”的大小写忽略场景时具备稳健性。

字符数前置判断带来两个好处：

- 防止长字符串与短字符串因部分前缀相同而产生误判；
- 为后续 `all()` 短路优化提供一个廉价早退条件。

`attr_letters(mask)` 本身不做映射逻辑，只是对 `ai_vfs::dos_attr::to_letters` 的便捷重命名，使 `SideInfo.attribute` 可直接消费 `StatInfo.dos_attrs` 而不引入额外的属性编码层。

`dos_attr` 的位字母约定如下：

| 常量 | 十六进制 | 字母 | 含义 |
| --- | --- | --- | --- |
| `READONLY` | `0x01` | `r` | 只读 |
| `HIDDEN` | `0x02` | `h` | 隐藏 |
| `SYSTEM` | `0x04` | `s` | 系统 |
| `ARCHIVE` | `0x20` | `a` | 存档 |

`letter(bit)` 对未定义位返回 `'?'`；`from_letters` 对未知字母直接忽略；`to_letters` 以 `r/h/s/a` 的稳定顺序产出字符串。

```mermaid
classDiagram
    class QuickTest {
        +criteria : CompareCriteria引用
        +attr_mask : u8
        +new(criteria)
        +verdict(ls, rs, lname, rname)
        +mtimes_match(l_ms, r_ms, criteria)
    }

    class QuickOutcome {
        <<枚举>>
        Same
        Diff
        NeedContent
    }

    class QuickDiffReason {
        <<枚举>>
        Size
        Case
        Attributes
        UnixMeta
        Mtime
    }

    class StatInfo {
        +size : u64
        +mtime_ms : u64
        +kind : EntryKind
        +unix_mode : Option~u32~
        +uid : Option~u32~
        +gid : Option~u32~
        +dos_attrs : u8
    }

    class dos_attr {
        +READONLY : u8
        +HIDDEN : u8
        +SYSTEM : u8
        +ARCHIVE : u8
        +from_letters(letters)
        +to_letters(mask)
        +letter(bit)
    }

    QuickTest --> QuickOutcome : "返回"
    QuickOutcome --> QuickDiffReason : "携带原因"
    QuickTest --> StatInfo : "读取元数据"
    QuickTest --> dos_attr : "从字母推导 attr_mask"
```

**图表来源**

- [quick.rs:12-46](file://engine/ai-dir/src/quick.rs#L12-L46)
- [lib.rs（ai-vfs）:88-170](file://engine/ai-vfs/src/lib.rs#L88-L170)

**章节来源**

- [quick.rs:167-185](file://engine/ai-dir/src/quick.rs#L167-L185)
- [lib.rs（ai-vfs）:88-124](file://engine/ai-vfs/src/lib.rs#L88-L124)

## 依赖关系分析

快速测试对外只有三类轻量依赖：

1. **ai-protocol**：通过 `CompareCriteria`、`ContentCompareMode`、`ContentCompareMethod` 获取用户比较策略；
2. **ai-vfs**：通过 `StatInfo` 获取元数据，通过 `dos_attr` 操作 DOS 属性位；
3. **上游目录比对管线**：将 `QuickOutcome` 解释为最终 diff、need-content 或 skip。

内部没有全局状态、静态可变变量或 I/O 句柄，因此不存在循环依赖风险。

```mermaid
graph LR
    protocol["ai_protocol::CompareCriteria"] --> q["quick.rs"]
    mode["ai_protocol::ContentCompareMode"] --> q
    method["ai_protocol::ContentCompareMethod"] --> q
    vfs["ai_vfs::StatInfo"] --> q
    dos["ai_vfs::dos_attr"] --> q
```

**图表来源**

- [quick.rs:1-10](file://engine/ai-dir/src/quick.rs#L1-L10)

**章节来源**

- [quick.rs:1-10](file://engine/ai-dir/src/quick.rs#L1-L10)

## 性能与正确性特征

### 为什么默认不比较属性

模块注释明确指出：DOS 属性默认可开关，而**复制文件可能改变存档位**。如果 `compare_attributes` 默认开启，则一次普通复制会导致原本相同的文件被标记为 “Attributes 差异”，从而把比较降级到内容甚至递归扫描，影响用户体验且无法准确表达“内容未变”的意图。

实现上表现为：

- `compare_attributes` 控制第 3 阶段是否进入属性屏蔽比较；
- `attr_mask` 由 `attribute_letters` 决定是否收窄；
- `Attrubutes` 原因在 `verdict` 中属于较早的最终判定，一旦命中不会继续走 Unix meta、mtime 或内容分支。

### 为什么 unix_meta 任一侧无数据就跳过

`unix_mode` 被定义为 `Option<u32>`，说明非 Unix 环境或 Provider 能力不完整时可能缺失。若一侧有值另一侧为 `None`，强行比较会产生误导性的判异。因此代码使用 `(Some(lm), Some(rm))` 模式匹配：

- 两侧都有有效权限数据时才进入权限/uid/gid 比较；
- 任一为 `None` 时整块跳过，即“无数据不参与判定”；
- 这也与架构文档中对 VFS 能力降级的整体风格一致。

### 复杂度

| 方法 | 时间复杂度 | 空间复杂度 | 备注 |
| --- | --- | --- | --- |
| `QuickTest::new` | O(k)，k 为 `attribute_letters` 长度 | O(1) | 仅遍历字母子集 |
| `name_eq_ignore_case` | O(n) | O(1) | 先计数再 zip 逐字符 |
| `verdict` | O(1) | O(1) | 固定常数段分支 |
| `mtimes_match` | O(1) | O(1) | 最多三次算术判断 |
| `attr_letters` | O(b) | O(b)，b≤4 | `dos_attr::to_letters` 最多写入 4 个字符 |

快速测试的关键价值正是在于把昂贵内容比较推迟到必要分支，并在 `Auto` / `Always` 以外尽可能避免读取字节流。

**章节来源**

- [quick.rs:65-165](file://engine/ai-dir/src/quick.rs#L65-L165)
- [lib.rs（ai-vfs）:171-200](file://engine/ai-vfs/src/lib.rs#L171-L200)

## 断言式用例集

以下用例均可在当前模块的 `#[cfg(test)] mod tests` 中找到对应结构；表中给出的是可直接扩写的断言集合，不粘贴代码正文。

### A. mtime 容差边界

| 用例编号 | 设置 | 左侧时间戳(ms) | 右侧时间戳(ms) | 期望 |
| --- | --- | --- | --- | --- |
| A1 | `mtime_tolerance_sec=3`，mode=Never | 1,000,000 | 1,003,000 | `Same` |
| A2 | `mtime_tolerance_sec=3`，mode=Never | 1,000,000 | 1,003,001 | `Diff(Mtime)` |
| A3 | `mtime_tolerance_sec=0`，mode=Never | 0 | 0 | `Same` |
| A4 | `mtime_tolerance_sec=0`，mode=Never | 0 | 1 | `Diff(Mtime)` |
| A5 | 容差上限：`|d| == tol×1000` | 0 | `tol*1000` | `Same` |
| A6 | 超过 1ms：`|d| == tol×1000 + 1` | 0 | `tol*1000 + 1` | `Diff(Mtime)` |

### B. DST

| 用例编号 | `ignore_dst_hour` | 差值(ms) | `ignore_tz_hour` | 期望 |
| --- | --- | --- | --- | --- |
| B1 | true | 3,600,000 | false | `Same` |
| B2 | false | 3,600,000 | false | `Diff(Mtime)` |
| B3 | true | 1,800,000 | true | `Diff(Mtime)`（不是整小时） |
| B4 | true | 7,200,000 | true | `Diff(Mtime)`（DST 仅匹配精确 1 小时） |

B4 体现的是：DST 只接受 `d == HOUR_MS`，不能替代时区倍数的多倍匹配。

### C. 时区整小时倍数

| 用例编号 | `ignore_tz_hour` | 差值(ms) | 期望 |
| --- | --- | --- | --- |
| C1 | true | 3,600,000 | `Same` |
| C2 | true | 7,200,000 | `Same` |
| C3 | true | 10,800,000 | `Same` |
| C4 | false | 3,600,000 | `Diff(Mtime)` |
| C5 | true | 5,400,000 | `Diff(Mtime)` |
| C6 | true | 10,800,001 | `Diff(Mtime)` |

C6 可用于保护 `is_multiple_of(HOUR_MS)` 不被未来替换为浮点近似。

### D. 大小写不敏感文件名

| 用例编号 | `compare_case` | lname | rname | 期望 |
| --- | --- | --- | --- | --- |
| D1 | true | `Readme.TXT` | `readme.txt` | `Diff(Case)` |
| D2 | false | `Readme.TXT` | `readme.txt` | `Same` |
| D3 | true | `README` | `README` | `Same`（不进入 case 分支） |
| D4 | true | `a` | `b` | `Same`（忽略大小写也不同） |
| D5 | true | `FILE` | `file.DOC` | `Diff(Case)` |
| D6 | true | `A` | `ab` | `Same`（字符数不等，不构成 Case 原因） |

其中 D6 对应测试中对 `name_eq_ignore_case` 的防御性断言：不同名字不应被误报为 Case。

### E. DOS 属性掩码

| 用例编号 | `attribute_letters` | 左 dos_attrs | 右 dos_attrs | `compare_attributes` | 期望 |
| --- | --- | --- | --- | --- | --- |
| E1 | None | `0x03`(`r+h`) | `0x01`(`r`) | true | `Diff(Attributes)` |
| E2 | `"r"` | `0x03` | `0x01` | true | `Same`（hidden 不在掩码内） |
| E3 | `"h"` | `0x03` | `0x01` | true | `Diff(Attributes)` |
| E4 | `"a"` | `0x03` | `0x01` | true | `Same`（两者都没有 archive 位差异的暴露） |
| E5 | 空串 | `0x20` | `0x20` | true | `Same`（空掩码使两侧都屏蔽为 0） |
| E6 | None | `0x20` | `0x20` | false | `Same` |

E5 是重要的健壮性用例：即使用户传入空字母串，`from_letters("")` 也应返回 0，而不会引发未初始化或越界读取。

### F. Unix meta 与缺省数据

| 用例编号 | unix_mode(左) | unix_mode(右) | uid(左) | uid(右) | gid(左) | gid(右) | `unix_meta` | 期望 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| F1 | `0o100_644` | `0o100_600` | 1000 | 1000 | 1000 | 1000 | true | `Diff(UnixMeta)` |
| F2 | 同值 | 同值 | 1000 | 1000 | 1000 | 1000 | true | `Same` |
| F3 | `0o100_644` | `0o100_644` | 0 | 1000 | 1000 | 1000 | true | `Diff(UnixMeta)` |
| F4 | 任意 | 任意 | 1000 | 1000 | 1000 | 1000 | false | `Same` |
| F5 | `None` | `Some(0o100_600)` | — | — | — | — | true | `Same` |
| F6 | `Some(0o100_644)` | `None` | — | — | — | — | true | `Same` |

F5/F6 是“任一侧无数据则跳过”的直接断言目标；这两个断言比 F1/F2 更能证明跳过语义而非误判。

### G. RulesBased 的字节长度例外

| 用例编号 | content_method | content_compare | 左 size | 右 size | 其它元数据 | 期望 |
| --- | --- | --- | --- | --- | --- | --- |
| G1 | `RulesBased` | Auto | 10 | 12 | 名称/属性/时间均相同 | `NeedContent` |
| G2 | 非 `RulesBased` | Auto | 10 | 12 | 同上 | `Diff(Size)` |
| G3 | `RulesBased` | Never | 10 | 12 | 同上 | `Diff(Size)` |
| G4 | `RulesBased` | Auto | 10 | 10 | 仅 Case 不同 | `Diff(Case)` |
| G5 | `RulesBased` | Auto | 10 | 10 | 仅 Attributes 不同 | `Diff(Attributes)` |
| G6 | `RulesBased` | Auto | 10 | 10 | 仅 Unix meta 不同 | `Diff(UnixMeta)` |
| G7 | `RulesBased` | Auto | 10 | 10 | 全部相同 | `NeedContent` |

G1/G2/G3 共同刻画规则：

- 非 RulesBased 时，size 不同仍是 `Diff(Size)`；
- RulesBased 且非 Never 时，size 不同改为 `NeedContent`；
- RulesBased + Never 仍是纯元数据比较，size 不同会回归 `Diff(Size)`；
- Case、Attributes、UnixMeta 永远早于 size 的内容例外判断，不会被 G1 类的 size 特判覆盖。

### H. Always 强制内容复核

| 用例编号 | mtime 差(ms) | content_compare | 期望 |
| --- | --- | --- | --- |
| H1 | 0 | Always | `NeedContent` |
| H2 | 0 | Auto | `Same` |
| H3 | 0 | Never | `Same` |
| H4 | 3,600,000 | Always | `NeedContent` |
| H5 | 3,600,000 | Auto | `NeedContent` |
| H6 | 3,600,000 | Never | `Diff(Mtime)` |

H 系列验证同一分支中 `content_compare` 如何分流：快速项判同不等于跳过内容比较，Only `Auto` / `Always` 在 mtime 判异时才会回退为 `NeedContent`。

## 故障排查指南

### 现象一：每次复制都显示“属性不同”

**根因**：`compare_attributes` 默认可能被关闭，但若显式开启且 `attribute_letters` 包含 `a`，则存档位变化会被检测到；更常见的问题是 Windows/Linux 文件系统对存档位语义不一致。

**处置建议**：

1. 若希望“复制不改差异状态”，保持 `compare_attributes` 关闭；
2. 若确实要比较属性，把 `attribute_letters` 收窄到必要子集，例如只留 `"rh"`；
3. 用 E2/E3 断言核对所选字母与实际二进制位是否一致。

### 现象二：时间差正好一天却被报告为差异

**根因**：`IGNORE_DST_HOUR` 与 `IGNORE_TZ_HOUR` 是两个独立开关。一天（86,400,000 ms）既是 24 个 `HOUR_MS`，也可能出现在跨夏令时的 1 小时内。

**处置建议**：

1. 确认 `d % HOUR_MS == 0`；
2. 若是 1 小时且怀疑夏令时翻转，检查 `ignore_dst_hour`；
3. 若为整 N 小时但 DST 未生效，检查 `ignore_tz_hour`；
4. 用 C1/C2/C5 用例隔离是否为整倍判断失效。

### 现象三：`Ignore case` 开启却未报错

**根因**：`name_eq_ignore_case` 要求两侧名称**字符数相同**且**忽略大小写后相同**。如果对齐器已经归一化出不同扩展名，或者两侧原始名称长度不同，就不会落入 case 分支。

**处置建议**：

1. 先确认 `lname` 与 `rname` 确实是来自 `verdict` 的两个参数；
2. 核对 D1/D3/D6 的边界前提：完全相同名称不应报 Case；
3. 不同字符数名称不应报 Case，应回到后续阶段或最终判定。

### 现象四：权限不同却没触发 Unix meta 差异

**根因**：需要同时满足三项——`unix_meta == true` 且 `ls.unix_mode` 与 `rs.unix_mode` 都为 `Some`。

**处置建议**：

1. 用 F5/F6 反向验证 `None` 情况下确实被跳过；
2. 用 F1/F3 校验权限位和 uid 两条独立分支；
3. 注意只比较 `& 0o7777`，文件类型位不参与，因此 `0o100_644` vs `0o101_644` 会被判为相同。

### 现象五：RulesBased 下 size 不同没有返回 Diff

**根因**：这是预期行为。当 `content_method == RulesBased` 且 `content_compare != Never` 时，size 差异被归类为可通过规则内容比较解释的差异。

**处置建议**：

1. 用 G2 与 G3 分别确认 `RulesBased+Auto` 和 `RulesBased+Never` 的两条路径；
2. 如果业务希望 size 不同也视为最终差异，应使用非 `RulesBased` 的 content_method；
3. 注意 Case/Attributes/UnixMeta 仍在 size 特判之前，不会被覆盖。

**章节来源**

- [quick.rs:90-185](file://engine/ai-dir/src/quick.rs#L90-L185)

## 结论

QuickTest 是一个刻意极简的纯函数判定层：它只在五个位置修改控制流，把“确定性最终判定”与“可被内容比较覆盖的待定结果”分开。其设计要点可总结为：

1. **构造期只做字母→掩码推导**，`None` 时使用 `0xFF` 保守地参与全部低位已知属性；
2. **verdict 严格按 size → case → attributes → unix_meta → rules_content → mtime 的顺序推进**，越早失败越快结束；
3. **QuickOutcome 区分确定性**，只有 Mtime 分支能被 Auto/Always 改写；Same 也会被 `Always` 改写为 `NeedContent`；
4. **mtimes_match 用 `abs_diff` 保证符号无关**，并以容差 → DST → 时区的固定优先级处理，`d==0` 恒同；
5. **Dos 属性默认关闭以避免复制误报**；**Unix meta 在任一侧无数据时跳过**，符合无能力降级的整体约束；
6. **RulesBased 是唯一允许 size 不同的内容比较路径**，且仅在 size 维度放行，不影响 case/attributes/unix_meta 的最终判定。

这些规则共同构成 FR-DIR-010 要求的快速测试全集：既能在大目录中高效跳过大量相同项，又能在元数据确实变化时尽早拒绝不必要的字节流比较。