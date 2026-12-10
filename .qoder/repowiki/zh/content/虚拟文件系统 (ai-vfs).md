# 虚拟文件系统 (ai-vfs)

<cite>
**本文档引用的文件**
- [lib.rs](file://engine/ai-vfs/src/lib.rs)
- [local.rs](file://engine/ai-vfs/src/local.rs)
- [ftp.rs](file://engine/ai-vfs/src/ftp.rs)
- [atomic.rs](file://engine/ai-vfs/src/atomic.rs)
- [crc32.rs](file://engine/ai-vfs/src/crc32.rs)
- [encoding.rs](file://engine/ai-vfs/src/encoding.rs)
- [route.rs](file://engine/ai-vfs/src/route.rs)
- [Cargo.toml](file://engine/ai-vfs/Cargo.toml)
- [compare.rs](file://engine/ai-dir/src/compare.rs)
- [cache.rs](file://engine/ai-dir/src/cache.rs)
- [handlers.rs](file://engine/ai-engine/src/handlers.rs)
</cite>

## 目录

1. [介绍](#介绍)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [组件详解](#组件详解)
6. [依赖关系分析](#依赖关系分析)
7. [性能与缓存优化](#性能与缓存优化)
8. [自定义 Provider 实现指南](#自定义-provider-实现指南)
9. [故障排查](#故障排查)
10. [结论](#结论)

## 介绍

`ai-vfs` 是 ai-compare 项目中 L1 层唯一负责 I/O 的模块，对应设计文档中“虚拟文件系统抽象”。它把本地文件系统、zip 归档以及 FTP 服务器等异构数据源统一成一组异步方法调用，供目录比较、文本对比和合并引擎消费。

该模块采用接口驱动设计：顶层只暴露 `VfsProvider` trait 及路径、元数据等公共类型；具体后端分别实现为 `LocalFs`（P0 本地读写）、`FtpFs`（P12-c 远程只读 + 有限写）以及路由包装器 `RouteFs`。写入能力通过 `VfsCaps` 能力位声明并由 trait 默认实现回退为 `Unsupported`，使只读实现无需编写额外代码。

本模块同时承担三类横切职责：

- **原子落盘**（`atomic.rs`），避免并发写产生半文件。
- **CRC-32 摘要**（`crc32.rs`），供 zip 中心目录与内容比较复用。
- **文本编码检测与回写**（`encoding.rs`），保持 BOM 与原编码一致，禁止静默替换字符。

## 项目结构

```mermaid
graph TB
    subgraph "ai-vfs 内部模块"
        LIB["lib.rs<br/>trait VfsProvider 与公共类型"]
        LOCAL["local.rs<br/>LocalFs 本地实现"]
        FTP["ftp.rs<br/>FtpFs 远端实现"]
        ROUTE["route.rs<br/>RouteFs 路由包装"]
        ATOMIC["atomic.rs<br/>原子临时文件创建"]
        CRC["crc32.rs<br/>CRC-32 流式计算"]
        ENC["encoding.rs<br/>编码检测与回写"]
    end

    subgraph "消费方"
        AIDIR["ai-dir<br/>目录扫描/比较"]
        ENGINE["ai-engine<br/>RPC 处理器"]
        CLI["cli/aic<br/>命令行入口"]
    end

    AIDIR --> ROUTE
    ENGINE --> ROUTE
    CLI --> ROUTE
    ROUTE --> LOCAL
    ROUTE --> FTP
    LOCAL --> ATOMIC
    LOCAL --> CRC
    FTP --> CRC
    LIB --> LOCAL
    LIB --> FTP
    LIB --> ROUTE
    AIDIR --> CRC
```

**图表来源**
- [lib.rs:1-40](file://engine/ai-vfs/src/lib.rs#L1-L40)
- [route.rs:1-30](file://engine/ai-vfs/src/route.rs#L1-L30)

包描述说明该模块承载 P0 本地只读实现与 P6/P12-P12-c 扩展点。外部依赖集中在 `Cargo.toml`：`async-trait`、`thiserror`、`tokio` 提供异步与错误语义；`miniz_oxide` 支持 zip inflate/deflate；`suppaftp` 提供纯 Rust 的 FTP 客户端；`encoding_rs` 与 `chardetng` 支撑多字节编码处理。

**节来源**
- [Cargo.toml:1-21](file://engine/ai-vfs/Cargo.toml#L1-L21)
- [lib.rs:1-40](file://engine/ai-vfs/src/lib.rs#L1-L40)

## 核心组件

| 组件 | 角色 | 关键成员或方法 |
|---|---|---|
| `VfsProvider` | 统一后端契约 | `scheme()`、`capabilities()`、`stat()`、`list_dir()`、`read_file_bytes()`、`stored_crc32()`、写操作方法 |
| `VfsPath` | 词法规范化路径 | `parse()`、`join()`、`file_name()`、`is_absolute()` |
| `StatInfo` / `VfsDirEntry` | stat 与目录项 | `size`、`mtime_ms`、`kind`、`unix_mode`、`dos_attrs` |
| `VfsCaps` | 读/写/监控等能力位 | `READ`、`WRITE`、`MKDIR`、`DELETE`、`MOVE`、`COPY`、`TOUCH` |
| `LocalFs` | 本地文件系统实现 | 符号链接处理、同名物理对象检查、目录树删除、时间戳回写 |
| `FtpFs` | FTP 远端实现 | 单流复用、MLSD/LIST 回退、RETR/STOR 复制、`set_mtime` 明确 Unsupported |
| `RouteFs` | scheme 路由包装 | 无 scheme 走本地、`zip://` 惰性加载并缓存、ftps/sftp 门控拒绝 |
| `HashCache` | LRU + SQLite CRC 缓存 | `get()`、`put()`、`invalidate()`、键含 `(path, size, mtime_ms, algo)` |
| `DecodedText` | 解码结果 | `text`、`encoding`、`bom` |

**节来源**
- [lib.rs:41-200](file://engine/ai-vfs/src/lib.rs#L41-L200)
- [lib.rs:200-420](file://engine/ai-vfs/src/lib.rs#L200-L420)
- [lib.rs:420-607](file://engine/ai-vfs/src/lib.rs#L420-L607)

## 架构总览

```mermaid
classDiagram
    class VfsProvider {
        <<trait>>
        +scheme() str
        +capabilities() VfsCaps
        +capabilities_for(path) VfsCaps
        +same_object(from, to) bool
        +stat(path) StatInfo
        +list_dir(path) Vec~VfsDirEntry~
        +read_file_bytes(path) Vec~u8~
        +read_range(path, offset, len) Vec~u8~
        +read_file_text(path) String
        +read_file_text_bom(path) Tuple
        +read_file_decoded(path, label) DecodedText
        +stored_crc32(path) Option~u32~
        +write_file_bytes(path, data) ()
        +mkdir(path) ()
        +rename(from, to) ()
        +remove(path, recursive) ()
        +copy_file(from, to) ()
        +set_mtime(path, mtime_ms) ()
    }

    class LocalFs {
        -base PathBuf
        +new() Self
        +with_base(base) Self
        +to_fs_path(path) PathBuf
        +stat(path) StatInfo
        +list_dir(path) Vec~VfsDirEntry~
        +write_file_bytes(path, data) ()
        +remove(path, recursive) ()
        +copy_file(from, to) ()
        +set_mtime(path, mtime_ms) ()
    }

    class FtpFs {
        +config FtpConfig
        +root String
        +new(config, root) Self
        +stat(path) StatInfo
        +list_dir(path) Vec~VfsDirEntry~
        +read_file_bytes(path) Vec~u8~
        +write_file_bytes(path, data) ()
        +copy_file(from, to) ()
        +set_mtime(path, mtime_ms) ()
    }

    class RouteFs {
        -local VfsProvider
        -zips HashMap
        +new() Self
        +route(path) VfsProvider
        +provider_for_session(s) Arc~VfsProvider~
    }

    class ZipPrefixProvider {
        -inner ZipFsMut
        -base String
        +strip(path) VfsPath
    }

    VfsProvider <|.. LocalFs
    VfsProvider <|.. FtpFs
    VfsProvider <|.. RouteFs
    VfsProvider <|.. ZipPrefixProvider
    RouteFs --> LocalFs
    RouteFs --> ZipPrefixProvider
```

**图表来源**
- [lib.rs:200-607](file://engine/ai-vfs/src/lib.rs#L200-L607)
- [local.rs:185-245](file://engine/ai-vfs/src/local.rs#L185-L245)
- [ftp.rs:60-115](file://engine/ai-vfs/src/ftp.rs#L60-L115)
- [route.rs:100-180](file://engine/ai-vfs/src/route.rs#L100-L180)

### 目录比较中的职责分工

```mermaid
flowchart TD
    START(["扫描某个文件"]) --> STAT["调用 VfsProvider::stat 获取 size 与 mtime_ms"]
    STAT --> STORED{"stored_crc32 是否有预存值？"}
    STORED -->|是| USE_STORED["直接使用该 CRC-32"]
    STORED -->|否| CACHE_HIT{"LRU/SQLite 命中？"}
    CACHE_HIT -->|是| USE_CACHE["使用缓存 CRC"]
    CACHE_HIT -->|否| READ_RANGE["按 read_range 分块读取"]
    READ_RANGE --> STREAM_CRC["累加 crc32_update 计算摘要"]
    STREAM_CRC --> PUT_CACHE["写入内存 LRU 与可选 SQLite"]
    USE_STORED --> COMPARE["与对侧结果比较"]
    USE_CACHE --> COMPARE
    PUT_CACHE --> COMPARE
    COMPARE --> RESULT(["得到相同/不同判定"])
```

`ai-dir` 的比较流程先尝试 `stored_crc32()`，再查 `HashCache`，最后才退回 `read_range()` + 流式 `crc32_update()`。这种分层设计让 zip 内文件能够绕过完整内容读取完成 CRC 比较，从而兼顾正确性与吞吐。

**图表来源**
- [compare.rs:37-71](file://engine/ai-dir/src/compare.rs#L37-L71)
- [cache.rs:44-62](file://engine/ai-dir/src/cache.rs#L44-L62)
- [crc32.rs:35-52](file://engine/ai-vfs/src/crc32.rs#L35-L52)

**节来源**
- [compare.rs:30-120](file://engine/ai-dir/src/compare.rs#L30-L120)
- [cache.rs:1-175](file://engine/ai-dir/src/cache.rs#L1-L175)

## 组件详解

### `VfsProvider` trait 与方法职责

`VfsProvider` 是模块的核心抽象，遵循三个设计约定：

1. 所有方法允许内部阻塞 I/O（本地实现可接受同步系统调用）；远程实现必须真异步。
2. `list_dir()` 条目顺序由实现决定，消费者排序。
3. 写方法默认返回 `Unsupported`，由 `VfsCaps` 协商降级，因此只读实现天然不需要实现写方法。

| 方法 | 职责 | 在目录比较中的用途 |
|---|---|---|
| `scheme()` | 返回后端标识，如 `file`、`zip`、`ftp`、`route` | 路由与调试定位数据来源 |
| `capabilities()` / `capabilities_for()` | 全局能力或按路径协商能力 | 控制是否启用 copy/move/delete/touch |
| `same_object()` | 判断两个路径是否指向同一物理对象 | 防止本地复制到自身，ZIP 前缀包装不覆盖时按词法比较 |
| `stat()` | 返回 size、mtime_ms、kind、Unix/DOS 属性近似值 | 构建 `FileStatSummary`，作为缓存键与内容判等的快速短路 |
| `list_dir()` | 返回目录项数组 | 目录比对逐条对齐 |
| `read_file_bytes()` | 全量读取字节 | 二进制模式内容比较、哈希计算入口 |
| `read_range()` | 分片读取 `[offset, offset+len)` | 大文件流式 CRC-32，避免整文件驻留堆 |
| `read_file_text()` / `read_file_text_bom()` | UTF-8 快速路径 | hex/text 视图消费，保留 BOM 标志用于保存回写 |
| `read_file_decoded()` | 自动检测后解码为 `DecodedText` | 文本比较的主入口，显式标签失败即报错 |
| `stored_crc32()` | Provider 预计算摘要 | ZIP 直接从压缩包中心目录取值，免读正文 |
| `write_file_bytes()` | 覆写文件字节 | 编辑保存与复制目标落地 |
| `mkdir()` / `mkdir_all()` | 新建目录与逐级创建 | 镜像同步与批量操作 |
| `rename()` | 同 Provider 内移动/改名 | 跨 scheme 拒绝，避免内容搬运被误认为重命名 |
| `remove()` | 删除文件或目录树 | 非空目录保护符递归标志 |
| `copy_file()` | 单文件复制 | ZIP 与本地之间往返搬运 |
| `set_mtime()` | epoch 毫秒时间戳回写 | FTP 未实现；本地用 `set_times`，FTP 抛 `Unsupported` |

默认实现的 `mkdir_all()` 实现了 POSIX `mkdir -p` 语义：幂等跳过已有条目，POSIX `ENOTDIR` 归约为 `AlreadyExists`，终态必须是目录或指向目录的符号链接。

**节来源**
- [lib.rs:300-470](file://engine/ai-vfs/src/lib.rs#L300-L470)
- [lib.rs:470-607](file://engine/ai-vfs/src/lib.rs#L470-L607)

### `LocalFs` 本地提供者

`LocalFs` 是主实现，当前能力位包含读、随机访问、全部写入项（WRITE/MKDIR/DELETE/MOVE/COPY/TOUCH）。其行为要点如下：

- **符号链接语义区分**：`stat`、`list_dir` 及 `remove` 使用 lstat 语义，仅观测链接本身；`read_file_*` 打开最终目标。`list_dir` 中对断链子项降级为 size 0，避免整个目录列举失败。
- **DOS 属性近似**：Unix 下不可写视为只读；文件名以 `.` 开头标记为隐藏。
- **同名对象检测**：Unix 基于设备号与 inode，Windows 基于卷序列号与文件索引，其余平台返回 `Unsupported`。
- **原子落盘**：`write_file_bytes()` 先按 lstat 判断符号链接——链接写穿透；普通文件写入走原子临时文件 → fsync → rename → 父目录尽力 fsync。
- **复制语义**：拒绝自复制；遵循源文件的 mtime 做尽力保留，失败不影响复制成功。
- **删除保护**：`remove()` 对符号链接只删链接；递归删除中目录项一律 `remove_file`，避免符号链接逃逸到真实目录树。

`LocalFs` 还提供 `with_base()`，测试脚本以之注入相对路径基准，避免硬编码进程工作目录。

```mermaid
flowchart TD
    WRITE_ENTRY(["write_file_bytes(path, data)"]) --> CHECK_LINK{"lstat 是否为符号链接？"}
    CHECK_LINK -->|是| DIRECT_WRITE["直接写入目标文件"]
    CHECK_LINK -->|否| TMP_CREATE["O_EXCL 创建短随机临时名"]
    TMP_CREATE --> WRITE_TMP["write_all → sync_all"]
    WRITE_TMP --> RENAME["rename 覆盖原文件"]
    RENAME --> DIR_FSYNC["父目录尽力 fsync"]
    DIR_FSYNC --> DONE(["成功"])
    RENAME --> FAILED{"rename 失败？"}
    FAILED -->|是| CLEANUP["删除临时文件并上抛错误"]
    FAILED -->|否| DONE
    TMP_CREATE --> COLLIDE{"AlreadyExists？"}
    COLLIDE -->|是| RETRY["换下一个候选名，最多 16 次"]
    RETRY --> TMP_CREATE
    RETRY --> EXHAUST["达到上限返回 AlreadyExists"]
```

**图表来源**
- [local.rs:52-90](file://engine/ai-vfs/src/local.rs#L52-L90)
- [atomic.rs:20-75](file://engine/ai-vfs/src/atomic.rs#L20-L75)

**节来源**
- [local.rs:1-100](file://engine/ai-vfs/src/local.rs#L1-L100)
- [local.rs:185-450](file://engine/ai-vfs/src/local.rs#L185-L450)

### FTP 提供者差异与适用场景

`FtpFs` 基于 `suppaftp` 的 tokio 异步流，采用懒连接 + 单流复用模型，符合会话请求已串行的约束。

| 方面 | `LocalFs` | `FtpFs` |
|---|---|---|
| 传输介质 | 操作系统文件系统 | TCP 控制连接 + 被动数据连接 |
| 连接策略 | 系统调用 | 惰性连接一次建立，失败重试一次 |
| 目录列表 | `read_dir` | MLSD 优先，失败回退 LIST 解析 |
| 目录判定 | 文件类型位 | 先 SIZE+MDTM，失败后用 LIST 成功判定为目录 |
| 读取方式 | 零拷贝映射或按需 seek | 全量内存缓冲（后续批次改为分页） |
| 写入方式 | 原子临时文件 + rename | RETR + STOR 组合复制 |
| 时间戳 | 可直接修改 | MFMT 非标扩展，方法返回 `Unsupported` |
| 能力位 | 读 + 随机访问 + 全部写能力 | 读 + WRITE + MKDIR + DELETE + MOVE + COPY |
| 典型适用场景 | 本机目录比对、压缩归档外文件 | 从 FTP 服务器镜像只读目录或双向镜像到只写 FTP 站点 |
| 已知限制 | Windows 硬链接需专用身份探测 | FTPS/SFTP 暂缓；非机器可读 LIST 行报不支持错误而非返回部分快照 |

`split_ftp_uri()` 解析形如 `ftp://[user[:pass]@]host[:port]/root` 的 URI，缺省用户为 `anonymous`，端口为 21，凭据仅驻留内存且不参与持久化。`list_dir()` 中若任何候选行均无法解析，会抛出 `Unsupported`，这是为了防范镜像同步把非空目录误判为空而后真删。

FTP 复制走 `retr` 内存 + `stor` 写入，服务端本身没有跨目录 copy 命令。`set_mtime()` 则明确报告不支持，并在行为差异处留下记录，以便下游比对脚本报告差异。

**节来源**
- [ftp.rs:1-60](file://engine/ai-vfs/src/ftp.rs#L1-L60)
- [ftp.rs:60-115](file://engine/ai-vfs/src/ftp.rs#L60-L115)
- [ftp.rs:200-265](file://engine/ai-vfs/src/ftp.rs#L200-L265)
- [ftp.rs:265-485](file://engine/ai-vfs/src/ftp.rs#L265-L485)
- [ftp.rs:485-540](file://engine/ai-vfs/src/ftp.rs#L485-L540)

### 原子写入设计 (`atomic.rs`)

`atomic.rs` 提供同步与异步两种临时文件创建原语，被 `local.rs` 与 zip 写路径共同复用。安全边界来自两条约束：

1. **临时名短且不含原名**。格式为 `.tmp-aic-<16hex>`，固定长度约 25 字节，远小于 `NAME_MAX`；旧实现中长原名拼接 PID 与序号会导致合法长名截断回归。
2. **独占创建防劫持**。底层使用 `O_EXCL | O_CREAT`，候选名已存在或命中符号链接占位时立即拒绝并更换名字，绝不截断已有文件。

名称派生使用每进程 `RandomState`、`AtomicU64` 递增序号、PID 与纳秒时间戳混合，使预测难度高。碰撞重试上限为 16 次，耗尽后返回明确的 `AlreadyExists` 错误，既防止无限循环，也不退化为打开已有路径。

并发方面，序号使用 `Relaxed` 原子序增，因为只要不重复即可，而 `AtomicU64` 保证每个进程生命周期内单调递增。随机种子跨进程解耦，避免共享状态导致的多进程冲突放大。

```mermaid
stateDiagram-v2
    [*] --> 生成候选名
    生成候选名 --> 尝试独占打开
    尝试独占打开 --> 成功 : "O_EXCL 创建成功"
    尝试独占打开 --> 已存在 : "AlreadyExists"
    尝试独占打开 --> 其他错误 : "IO 异常"
    已存在 --> 生成候选名 : "计数未满则重试"
    生成候选名 --> 成功 : "命中可用名"
    生成候选名 --> 耗尽 : "超过 MAX_ATTEMPTS"
    耗尽 --> [*] : "返回 AlreadyExists"
    其他错误 --> [*]
    成功 --> [*]
```

**图表来源**
- [atomic.rs:1-75](file://engine/ai-vfs/src/atomic.rs#L1-L75)

**节来源**
- [atomic.rs:1-189](file://engine/ai-vfs/src/atomic.rs#L1-L189)

### CRC-32 与缓存的关系

`crc32.rs` 实现 IEEE 802.3 CRC-32，多项式为 `0xEDB88320`。表格初始化采用 `OnceLock` 惰性构建，表项 256 个，`INITIAL` 为 `0xFFFF_FFFF`。对外暴露全量 `crc32()` 和流式 `crc32_update(acc, chunk)`，后者满足任意分段累计等价于整段结果。

在目录比较链路中，CRC-32 处于三层加速的最外层之后：

1. **Provider 层**：`VfsProvider::stored_crc32()` 返回预存值（zip 为中心目录中的值），可完全免去读取内容。
2. **ai-dir 层**：`file_crc32_cached()` 先调 `stored_crc32()`，未命中则查询 `HashCache`。
3. **缓存层**：`HashCache` 持有内存 LRU（容量 4096）与可选 SQLite 持久化，键为 `(path, size, mtime_ms, algo)`。命中则回填内存；未命中由 `file_crc32()` 按 `read_range()` 分块计算并写回两层。

失效策略为“键不完全命中即失效”：`size` 或 `mtime_ms` 变化会驱逐该路径旧值，从而兼容外部修改；若外部修改但 mtime 不变仍可能陈旧命中，此为与 BC 一致的取舍。SQLite 写入失败被静默忽略，因为缓存只影响性能与一致性窗口，不影响正确性。

**节来源**
- [crc32.rs:1-68](file://engine/ai-vfs/src/crc32.rs#L1-L68)
- [compare.rs:37-108](file://engine/ai-dir/src/compare.rs#L37-L108)
- [cache.rs:1-175](file://engine/ai-dir/src/cache.rs#L1-L175)

### 编码检测与转换

`encoding.rs` 将文本编码问题收敛为 `decode()` 与 `encode()` 两个函数，返回值包含文本、生效编码名称与原始 BOM，三者缺一不可。

规则口径如下：

- **BOM 优先**：UTF-8、UTF-16LE、UTF-16BE 的 BOM 决定初始编码，BOM 字节剥离后不参与内容。
- **无 BOM**：合法 UTF-8 与 ASCII 一律视为 UTF-8；否则交给 `chardetng` 统计推断，并显式允许 ISO-2022-JP。
- **显式标签**：解析为空串或 `auto` 等价于自动检测；未知标签返回 `Encoding` 错误，不做静默替换。
- **保存严格化**：保存必须指定具体编码；UTF-16LE/BE 手动按码元序列化，避免 `encoding_rs` encode 的 UTF-8 输出陷阱；无法表示的字符直接报错。

`resolve()` 只承担标签解析与自动检测分支决策，实际编解码委托给 `encoding_rs`。`DecodedText.encoding` 原样携带编码器名称，确保 round trip 回写与字节级一致性。

**节来源**
- [encoding.rs:1-120](file://engine/ai-vfs/src/encoding.rs#L1-L120)
- [encoding.rs:120-283](file://engine/ai-vfs/src/encoding.rs#L120-L283)

### `RouteFs` 路由抽象

`RouteFs` 把不同后端聚合为单一 `VfsProvider`：

- 路径不带 scheme 时，委托 `LocalFs`。
- `zip://archive![/path]` 经 `split_zip_uri()` 拆出归档路径与内部路径；同归档实例通过 `Mutex<HashMap>` 缓存，实现 write-through 自动回写。
- `ftp://`、`ftps://`、`sftp://` 在本阶段统一返回 `Unsupported`。该门控出现在 `route()` 中，错误文案不含凭据或完整 URI，避免 credentials 泄漏至命令流。

路由层的若干方法包含跨 scheme 逻辑：

| 方法 | 行为 |
|---|---|
| `capabilities_for()` | 未支持 scheme 时返回只读，真正 Unsupported 错误延迟到 open/read |
| `read_range()` | 强制转发到目标 provider，避免默认全量读破坏本地大文件格式嗅探 |
| `same_object()` | 两侧均为本地时才执行物理对象检查 |
| `rename()` | 同一 scheme 内转发；跨来源直接拒绝 |
| `copy_file()` | 支持本地↔ZIP 往返；其余组合返回 Unsupported |
| `mkdir_all()` | 非 ZIP 路径直接使用本地 `mkdir_all` |

`provider_for_session()` 是既有单 Provider API 的适配层：检测到 scheme 时使用 `RouteFs`，否则退化为 `LocalFs`，保证 P0 行为不变。

```mermaid
flowchart TD
    REQUEST(["请求到达 VfsProvider"]) --> DETECT{"scheme_of(path) 结果？"}
    DETECT -->|None| LOCAL["委托 LocalFs"]
    DETECT -->|"zip"| ZIP_CHECK{"zip 缓存是否存在？"}
    ZIP_CHECK -->|存在| ZIP_USE["复用 ZipPrefixProvider"]
    ZIP_CHECK -->|不存在| ZIP_LOAD["ZipFsMut from_file 并缓存"]
    ZIP_LOAD --> ZIP_USE
    ZIP_USE --> FORWARD(["转发到 zip 内部路径"])
    DETECT -->|"ftp/ftps/sftp"| DENIED["返回 Unsupported 且不构造网络 Provider"]
    DETECT -->|其他| UNKNOWN["Unknown scheme 错误"]
    LOCAL --> RESPONSE(["统一结果"])
    FORWARD --> RESPONSE
    DENIED --> RESPONSE
    UNKNOWN --> RESPONSE
```

**图表来源**
- [route.rs:20-45](file://engine/ai-vfs/src/route.rs#L20-L45)
- [route.rs:45-75](file://engine/ai-vfs/src/route.rs#L45-L75)
- [route.rs:145-195](file://engine/ai-vfs/src/route.rs#L145-L195)

**节来源**
- [route.rs:1-200](file://engine/ai-vfs/src/route.rs#L1-L200)
- [route.rs:200-529](file://engine/ai-vfs/src/route.rs#L200-L529)

## 依赖关系分析

```mermaid
graph LR
    LIB["lib.rs"]
    LOCAL["local.rs"]
    FTP["ftp.rs"]
    ATOMIC["atomic.rs"]
    CRC["crc32.rs"]
    ENC["encoding.rs"]
    ROUTE["route.rs"]
    HASHCACHE["ai-dir cache.rs"]
    COMPARE["ai-dir compare.rs"]

    LIB --> LOCAL
    LIB --> FTP
    LIB --> CRC
    LIB --> ENC
    ROUTE --> LIB
    LOCAL --> ATOMIC
    LOCAL --> CRC
    FTP --> CRC
    COMPARE --> LIB
    COMPARE --> HASHCACHE
    HASHCACHE --> CRC
```

**图表来源**
- [lib.rs:1-40](file://engine/ai-vfs/src/lib.rs#L1-L40)
- [compare.rs:1-15](file://engine/ai-dir/src/compare.rs#L1-L15)
- [cache.rs:1-20](file://engine/ai-dir/src/cache.rs#L1-L20)

`ai-engine` 通过 `AiEngine::default()` 使用 `RouteFs::new()`，并以 `Arc<dyn VfsProvider>` 向 handler 广播。这使上层可同时管理本地目录与 zip 归档的 session。CLI 与单元测试中也直接注入 `LocalFs::with_base()` 以控制根路径。

**节来源**
- [handlers.rs:40-55](file://engine/ai-engine/src/handlers.rs#L40-L55)
- [handlers.rs:8550-8586](file://engine/ai-engine/src/handlers.rs#L8550-L8586)

## 性能与缓存优化

1. **存储优先、内存其次、磁盘兜底**。`file_crc32_cached()` 的优先级是 `stored_crc32()` > 内存 LRU > SQLite > 流式读取，形成四层减速带。
2. **大文件分块**。CRC 与 binary mode 都使用 `read_range()` 与固定 CHUNK_SIZE，单次读取大小由 `ai-dir` 常量决定，不会把大文件整载进堆。
3. **CRC 查表惰性构建**。`crc32.rs` 的 256 项表由 `OnceLock` 只构建一次，避免每次计算重建位移多项式表。
4. **LRU 容量权衡**。内存 LRU 容量 4096，驱逐按 least-used 计数器线性查找；在当前规模下均摊可接受，且命中校验同时完成 size/mtime 版本判断，降低脏读。
5. **路由层 range 转发**。`RouteFs::read_range()` 主动覆盖默认全量读实现，使本地与 ZIP 都能提供切片语义。

推荐实践：

- 扫描大量文件时传入 `HashCache::open_sqlite(...)` 以获得跨进程命中率。
- 对 ZIP 归档使用 `stored_crc32()` 通道，不要通过 `read_file_bytes()` 间接计算。
- 对超大文件使用 `read_range()` 而不是 `read_file_bytes()`，尤其当上层仍需按偏移采样时。
- 对本地目录扫描结果复用 `StatInfo.size` 与 `mtime_ms` 作为缓存键，避免重复 stat。

[本节为通用指导，不针对具体源码片段展开]

## 自定义 Provider 实现指南

### 最小只读实现要点

一个只读 Provider 至少需要：

1. 返回唯一稳定的 `scheme()` 字符串。
2. 声明准确的 `capabilities()`，只读实现只需 `READ`。
3. 实现 `stat()`，使 `size` 和 `mtime_ms` 尽可能准确；`kind` 必须可靠，否则 `mkdir_all()` 终态判断会误判。
4. 实现 `list_dir()`，条目名不应包含 `.` 与 `..`；若某些实现返回伪目录元数据，应过滤。
5. 实现 `read_file_bytes()`；若支持随机偏移，覆盖 `read_range()` 以避免默认全量读退化。
6. 若 Provider 能给出预存摘要，覆盖 `stored_crc32()`，否则返回 `None`。

### 常见集成问题

| 现象 | 可能原因 | 排查方向 |
|---|---|---|
| 远程路径直接报 Unsupported | route 层已门控 ftp/ftps/sftp | 确认协议是否属于当前交付范围；不要在错误日志中透传完整 URI |
| `set_mtime` 不可用 | FTP 未实现 MFMT，默认返回 Unsupported | 查看 `FtpFs::set_mtime` 文案；必要时在业务层降频 touch 需求 |
| FTP 目录列出来为空 | LIST 解析失败被当作错误 | 检查服务器 MLSD 能力；`FtpFs::list_dir` 对解析失败直接报错，不返回残缺快照 |
| 本地复制失败且提示非法路径 | 试图复制到同一物理对象 | 由 `same_object()` 拦截，检查 inode/volume+index 是否相等 |
| 写入后内容为空或被截断 | 未走原子临时文件路径 | 确认目标不是符号链接；符号链接走直通写入 |
| 多字节路径触发 panic | 旧版前缀检测按字节切 | 当前 `scheme_of()` 已改为字节比较，确认未回退到旧实现 |
| CRC 结果波动 | 缓存 key 变化 | 检查 path、size、mtime_ms 是否稳定；mtime 被清理程序修正后缓存键已变更 |
| 保存中文后乱码 | 编码标签未与源文件一致 | 使用 `DecodedText.encoding` 与 `bom` 回写；禁止传 `auto` |
| 跨 scheme 重命名失败 | route 明确拒绝 | 改用 `copy_file()` + `remove()` 组合 |

### 建议的集成步骤

1. 定义新的 backend type，包含配置与句柄字段，确保 Send + Sync。
2. 按 `#[async_trait]` 实现 `VfsProvider`。
3. 在 `route.rs` 新增 scheme 识别与 `route()` 分支；未验证安全的协议应保持 Unsupported。
4. 若涉及凭据，请遵守 route 层“不在 Unsupported 文案中暴露凭据”的约定。
5. 覆盖三种路径：只读命中、能力协商、写路径降级。
6. 为 `stored_crc32()` 与 `read_range()` 补充性能用例，避免退化为全量读取。
7. 对 FTP 或远端模拟服务，复现 `ListFile::from_mlsx_line` 解析失败分支。

[本节为集成方法论，不引用具体实现源码]

## 故障排查

### 常见问题定位顺序

1. **先看 error 种类**。`VfsError` 已将 NotFound、AlreadyExists、NotADirectory、NotAFile、InvalidPath、InvalidEncoding、Encoding、Cancelled、Unsupported、Io 分类，上游可直接匹配。
2. **再看 capability**。如果写操作报 Unsupported，应先检查 `capabilities_for(path)` 是否缺少对应位；`RouteFs` 对未支持的 scheme 故意只报 READ。
3. **再看 scheme 解析**。`VfsPath::parse()` 会保留 scheme 前缀并规范化其后路径；`route::scheme_of()` 使用字节级前缀比较，避免多字节字符切错边界。
4. **再看缓存**。CRC 结果不稳定时，核对 `HashCache` 的 `(path, size, mtime_ms)` 是否与当前 stat 一致。
5. **最后看底层 IO**。本地写失败会经过 `map_write_io()`，FTP 错误统一为 `Unsupported("ftp: ...")` 形式。

### 典型问题与来源

| 问题 | 相关文件 | 处理方式 |
|---|---|---|
| 符号链接误删目标 | `local.rs` 的 remove、`atomic.rs` 的 O_EXCL | 始终用 lstat；临时名用 `create_new` 拒绝链接占位 |
| 长文件名原子写失败 | `local.rs` 的 atomic_write_async、`atomic.rs` 的名字派生 | 短固定名 + 重试；失败清理临时文件 |
| FTP 目录误判空 | `ftp.rs` 的 list_dir | 全部行解析失败报错误，不发布空集 |
| FTP 无法改时间戳 | `ftp.rs` 的 set_mtime | 返回 Unsupported 并记录差异 |
| 路由层凭据泄漏 | `route.rs` 的 Unsupported 文案 | 打印通用文案，不格式化完整 URI |
| encoding_rs 输出 UTF-8 陷阱 | `encoding.rs` 的 encode | UTF-16 单独按码元序列化 |
| 多字节路径 scheme_of panic | `route.rs` 的 scheme_of | 使用字节比较而非 char boundary 切片 |

**节来源**
- [lib.rs:41-80](file://engine/ai-vfs/src/lib.rs#L41-L80)
- [local.rs:52-90](file://engine/ai-vfs/src/local.rs#L52-L90)
- [local.rs:360-450](file://engine/ai-vfs/src/local.rs#L360-L450)
- [atomic.rs:1-75](file://engine/ai-vfs/src/atomic.rs#L1-L75)
- [ftp.rs:265-485](file://engine/ai-vfs/src/ftp.rs#L265-L485)
- [route.rs:20-45](file://engine/ai-vfs/src/route.rs#L20-L45)
- [route.rs:200-260](file://engine/ai-vfs/src/route.rs#L200-L260)
- [encoding.rs:145-215](file://engine/ai-vfs/src/encoding.rs#L145-L215)

## 结论

`ai-vfs` 以 `VfsProvider` 为中心完成了三类问题的统一建模：

- **异质数据源统一**：本地、zip 与预留 FTP 前缀通过 `RouteFs` 暴露为同一接口。
- **写入安全统一**：`VfsCaps` 默认 `Unsupported`，原子临时文件与 lstat 语义消除半文件与符号链接逃逸风险。
- **比较效率统一**：`stored_crc32()`、`HashCache` LRU/SQLite 与流式 `read_range()` + `crc32_update()` 形成清晰的加速分层。

扩展新后端时的优先事项应为：准确的能力位、可靠的 `stat.kind`、正确的 `same_object()`、避免全量读取的 `read_range()`，以及不对凭据透传的失败文案。FTP 的时间戳写回因协议扩展限制而暂不支持，属于计划内的已知差异。