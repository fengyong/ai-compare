# CRC 内容比较与 LRU/SQLite 缓存（HashCache）

<cite>
**本文引用的文件**
- [cache.rs](file://engine/ai-dir/src/cache.rs)
- [compare.rs](file://engine/ai-dir/src/compare.rs)
- [lib.rs（ai-vfs）](file://engine/ai-vfs/src/lib.rs)
- [crc32.rs](file://engine/ai-vfs/src/crc32.rs)
- [zip.rs](file://engine/ai-vfs/src/zip.rs)
</cite>

## 目录

1. [文档目标与阅读方式](#文档目标与阅读方式)
2. [ADR-004 缓存契约与 CacheResult 模式动机](#adr-004-缓存契约与-cacheresult-模式动机)
3. [项目结构中的缓存位置](#项目结构中的缓存位置)
4. [核心数据结构](#核心数据结构)
5. [LRU 实现：Entry 与 MemLru](#lru-实现entry-与-memlru)
6. [HashCache 对外 API](#hashcache-对外-api)
7. [失效规则与一致性语义](#失效规则与一致性语义)
8. [与 compare/content_same 和 stored_crc32 的协作](#与-comparecontentsame-和-stored_crc32-的协作)
9. [两种打开方式示例](#两种打开方式示例)
10. [为什么缓存丢失不影响正确性](#为什么缓存丢失不影响正确性)
11. [LRU_CAPACITY=4096 的选择理由](#lrucapacity4096-的选择理由)
12. [性能特征与诊断](#性能特征与诊断)
13. [故障排查](#故障排查)
14. [总结](#总结)

## 文档目标与阅读方式

本文件围绕 ai-dir 层中的持久 stat/hash 缓存子系统展开，说明它是如何把“文件路径 + 大小 + mtime_ms + 算法”这一键映射到 CRC32，并把结果同时保存在进程内 LRU 和可选 SQLite 中。它面向两类读者：

- 需要理解比较算法为什么不必每次全量读文件的开发者；
- 需要在调试时判断缓存是否生效、是否需要重建的维护者。

为避免堆砌具体实现语句，本文在涉及行号处给出精确源引用；概念性图表不附加来源。

## ADR-004 缓存契约与 CacheResult 模式动机

ADR-004 定义了跨会话复用的基础契约：`(path, size, mtime_ms, algo)` 作为完整键，返回 `CRC32`。这条约定之所以包含 `size` 和 `mtime_ms`，是因为二者共同构成“同一份数据快照”的轻量签名——只要二者都不变，就可以复用历史哈希，无需重新读取字节流。

Meld 侧的 `CacheResult` 模式把这种“按版本命中、命中则短路、未命中由计算方回填”的思想抽象出来：缓存只负责回答“这个快照版本的哈希是多少”，不负责判定文件内容本身是否变化。实际内容由调用方负责：先读 stat，再查缓存，再用 `content_same` / `content_same_stats` 做判等。

```mermaid
flowchart TD
    A["调用方读取文件元数据"] --> B{"同路径是否有缓存<br/>且 size/mtime 相同？"}
    B -->|是| C["直接返回缓存 CRC32"]
    B -->|否| D{"Provider 提供预计算值？<br/>例如 zip stored_crc32"}
    D -->|是| E["返回预计算 CRC32 并写入缓存"]
    D -->|否| F["按块读取并累计 CRC32"]
    F --> G["写入内存 LRU 与 SQLite"]
    G --> H["返回结果"]
    C --> H
    E --> H
```

**图表来源**
- [cache.rs:1-3](file://engine/ai-dir/src/cache.rs#L1-L3)
- [compare.rs:47-74](file://engine/ai-dir/src/compare.rs#L47-L74)

**本节来源**
- [cache.rs:1-3](file://engine/ai-dir/src/cache.rs#L1-L3)
- [compare.rs:1-12](file://engine/ai-dir/src/compare.rs#L1-L12)

## 项目结构中的缓存位置

缓存子系统集中在 `engine/ai-dir` 模块内，被上层目录比较逻辑使用；CRC32 实现与 Provider 预计算接口位于 `engine/ai-vfs` 内。依赖关系是自上而下：`ai-dir::compare` 通过 `ai_vfs::VfsProvider` 取得元数据与可选项，并通过 `ai_dir::cache::HashCache` 完成结果复用。

```mermaid
graph TB
    Compare["ai-dir::compare<br/>content_same/file_crc32_cached"] --> Cache["ai-dir::cache<br/>HashCache"]
    Compare --> Vfs["ai-vfs::VfsProvider<br/>stored_crc32/read_range/stat"]
    Vfs --> ZipFs["ZipFs::stored_crc32<br/>中心目录预计算"]
    Compare --> Crc32Mod["ai-vfs::crc32<br/>crc32_update/crc32"]
    Cache --> MemLru["MemLru<br/>HashMap+used 时钟"]
    Cache --> Sqlite["SQLite<br/>hash_cache 表"]
```

**图表来源**
- [cache.rs:1-13](file://engine/ai-dir/src/cache.rs#L1-L13)
- [compare.rs:47-74](file://engine/ai-dir/src/compare.rs#L47-L74)
- [lib.rs（ai-vfs）:23-31](file://engine/ai-vfs/src/lib.rs#L23-L31)
- [lib.rs（ai-vfs）:404-416](file://engine/ai-vfs/src/lib.rs#L404-L416)
- [crc32.rs:1-42](file://engine/ai-vfs/src/crc32.rs#L1-L42)
- [zip.rs:1-30](file://engine/ai-vfs/src/zip.rs#L1-L30)

**本节来源**
- [compare.rs:47-74](file://engine/ai-dir/src/compare.rs#L47-L74)
- [lib.rs（ai-vfs）:23-31](file://engine/ai-vfs/src/lib.rs#L23-L31)
- [lib.rs（ai-vfs）:404-416](file://engine/ai-vfs/src/lib.rs#L404-L416)

## 核心数据结构

### Entry：一个缓存条目的四个字段

`Entry` 是一个无锁拷贝对象，它保存一次统计快照所必需的最小状态：

| 字段 | 含义 | 失效用途 |
|---|---|---|
| `size` | 文件大小（字节） | 与查询传入大小不一致即视为旧版本 |
| `mtime_ms` | 修改时间（epoch 毫秒） | 与查询传入时间不一致即视为旧版本 |
| `crc32` | 已计算的 CRC-32 | 命中时直接返回 |
| `used` | LRU 访问时间戳 | 驱逐最久未用条目时使用 |

这些字段使缓存能够区分“同一路径的新版本”与“同一快照的再次访问”。同一个物理路径可以有多个历史版本共存于 SQLite；但内存中路径键只保留最新 `Entry`。

**本节来源**
- [cache.rs:15-23](file://engine/ai-dir/src/cache.rs#L15-L23)

### HashCache：线程安全的双后端封装

`HashCache` 内部持有一个互斥保护的 `MemLru` 和一个可选的后置数据库句柄。数据库部分使用 `OnceLock` 延迟初始化，并再套一层互斥锁保证单写串行。调试输出仅展示 SQLite 后端是否启用，避免泄露路径或哈希值。

**本节来源**
- [cache.rs:69-83](file://engine/ai-dir/src/cache.rs#L69-L83)
- [cache.rs:85-97](file://engine/ai-dir/src/cache.rs#L85-L97)

## LRU 实现：Entry 与 MemLru

`MemLru` 使用 `HashMap<String, Entry>` 加单调时钟组合出近似最近最少使用的行为。由于不需要严格双端队列，它选择了对容量 4096 完全可接受的 O(n) 最小扫描策略。

### get：命中校验后再更新

`get(path, size, mtime_ms)` 的行为有三步：

1. 若路径不存在，直接返回 `None`；
2. 若 `Entry.size == size` 且 `Entry.mtime_ms == mtime_ms`，则认为快照一致，递增全局时钟并把 `used` 设为当前值，最后返回 CRC32；
3. 否则删除该路径条目并返回 `None`，表示“新 stat 版本导致键失效”。

这一步保证了即使旧 `Entry` 仍留在哈希表中，也不会被误当作有效结果。

```mermaid
flowchart TD
    Start(["MemLru.get"]) --> Look["按路径查找 Entry"]
    Look --> Found{"找到？"}
    Found -->|否| Miss["返回 None"]
    Found -->|是| SizeCheck["比较 size 与 mtime_ms"]
    SizeCheck --> Match{"完全匹配？"}
    Match -->|否| Delete["移除该路径条目"]
    Delete --> Miss
    Match -->|是| Clock["时钟自增"]
    Clock --> Touch["写入 used = clock"]
    Touch --> Hit["返回 crc32"]
    Miss --> End(["退出"])
    Hit --> End
```

**图表来源**
- [cache.rs:26-43](file://engine/ai-dir/src/cache.rs#L26-L43)

### put：超容量时按 used 驱逐

`put` 会先推进时钟；当插入前容量已达上限，且待插路径不是已有键时，执行以下驱逐流程：

- 线性扫描所有条目，选出 `used` 最小的一条；
- 以该条目原来的路径字符串为键从哈希表删除；
- 之后才插入新 `Entry`。

测试用例通过连续写入 `LRU_CAPACITY + 10` 条不同路径，断言内存长度不超过 4096，且最早写入的路径已被驱逐。这意味着驱逐顺序完全由 `used` 决定，而非插入时间。

**本节来源**
- [cache.rs:45-74](file://engine/ai-dir/src/cache.rs#L45-L74)
- [cache.rs:206-221](file://engine/ai-dir/src/cache.rs#L206-L221)

### invalidate：精确按路径删除

`invalidate(path)` 只删除哈希表中该路径的当前条目，不遍历整张表。它用于显式告诉缓存“此路径可能已被外部工具改写”，以便下次访问重新校验。

**本节来源**
- [cache.rs:76-78](file://engine/ai-dir/src/cache.rs#L76-L78)

### mem_len：诊断入口

`len()` 返回 `map.len()`，由 `mem_len()` 暴露给外部。它只反映内存条目数，不包含 SQLite 中的数据。

**本节来源**
- [cache.rs:80-82](file://engine/ai-dir/src/cache.rs#L80-L82)

## HashCache 对外 API

### in_memory()

`in_memory()` 构造不含 SQLite 后端的缓存，适合单元测试和单次进程内的临时复用。其 `db` 字段为 `None`，因此后续 `get`/`put`/`invalidate` 只会操作内存。

**本节来源**
- [cache.rs:102-110](file://engine/ai-dir/src/cache.rs#L102-L110)

### open_sqlite(path)：建表与 WAL

`open_sqlite` 打开或创建指定 SQLite 数据库，并在事务外执行一批语句：

- `PRAGMA journal_mode = WAL;` 把日志模式改为 Write-Ahead Logging，使并发读与写更平滑；
- `CREATE TABLE IF NOT EXISTS hash_cache (...)` 建立持久化表。

表结构的关键点如下：

| 列名 | 类型 | 约束 | 说明 |
|---|---|---|---|
| `path` | TEXT | NOT NULL | 虚拟路径键的一部分 |
| `size` | INTEGER | NOT NULL | 快照大小 |
| `mtime_ms` | INTEGER | NOT NULL | 快照修改时间 |
| `algo` | TEXT | NOT NULL，默认 `'crc32'` | 当前固定为 CRC-32 |
| `crc32` | INTEGER | NOT NULL | 哈希值 |
| `updated_at` | INTEGER | NOT NULL | 秒级更新时间 |

主键为 `(path, size, mtime_ms, algo)`。注意这是一个多列复合主键，因此同一 `path` 的不同 `size`/`mtime_ms` 组合可以作为不同版本并存。WAL 模式通过 `INSERT ... ON CONFLICT(...) DO UPDATE` 的幂等行为保证同快照覆盖写入。

**本节来源**
- [cache.rs:112-134](file://engine/ai-dir/src/cache.rs#L112-L134)

### get：内存优先、SQLite 兜底回填

`get(path, size, mtime_ms)` 的执行顺序是：

1. 获取内存锁，调用 `MemLru::get`；命中则立即返回；
2. 若没有 SQLite 后端，返回 `None`；
3. 获取数据库连接与锁，执行带四条件过滤的 `SELECT`；
4. 查询成功时，把 `i64` 转回 `u32`，失败时退化为 `0`；
5. 将结果回填进 `MemLru`；
6. 返回 CRC32。

因此，进程重启后首次访问会走慢路径计算，随后落盘结果会被第二次会话快速命中。

```mermaid
sequenceDiagram
    participant Caller as "调用方"
    participant Cache as "HashCache"
    participant Mem as "MemLru"
    participant DB as "rusqlite::Connection"

    Caller->>Cache: "get(path, size, mtime_ms)"
    Cache->>Mem: "get(path, size, mtime_ms)"
    Mem-->>Cache: "Some(crc) 或 None"
    alt 内存命中
        Cache-->>Caller: "Some(crc)"
    else 内存未命中
        Cache->>DB: "SELECT crc32 WHERE path AND size AND mtime_ms AND algo"
        alt 数据库命中
            DB-->>Cache: "crc32"
            Cache->>Mem: "put(path, size, mtime_ms, crc32)"
            Cache-->>Caller: "Some(crc32)"
        else 数据库未命中
            DB-->>Cache: "空"
            Cache-->>Caller: "None"
        end
    end
```

**图表来源**
- [cache.rs:136-169](file://engine/ai-dir/src/cache.rs#L136-L169)

### put：内存 + SQLite，SQLite 失败静默忽略

`put` 总是先写入内存；若存在数据库后端，则继续向 `hash_cache` 插入或更新记录。写错误通过 `let _ = ...` 丢弃，不向上抛出。注释明确指出这是有意设计：缓存损坏不应破坏内容比较的正确性。

更新语句使用冲突解析策略：

```text
INSERT INTO hash_cache (... crc32, updated_at)
VALUES (?, ?, ?, 'crc32', ?, ?)
ON CONFLICT(path, size, mtime_ms, algo)
DO UPDATE SET crc32 = ?, updated_at = ?
```

这样对同一快照的重复写入不会产生错误，只刷新哈希与时间戳。`updated_at` 来自系统时间，不可得时取 0。

**本节来源**
- [cache.rs:171-203](file://engine/ai-dir/src/cache.rs#L171-L203)

### invalidate(path)：清全部历史版本

`invalidate` 首先从内存删除对应条目，然后执行 `DELETE FROM hash_cache WHERE path = ?`。这会让该路径下的所有 `size`/`mtime_ms` 历史版本一并清除，而不仅删除当前版本。

**本节来源**
- [cache.rs:205-215](file://engine/ai-dir/src/cache.rs#L205-L215)

### mem_len()：诊断用量

`mem_len()` 通过互斥锁安全读取内存条目数量，常用于测试或观察缓存是否被预期大小的数据集填满。

**本节来源**
- [cache.rs:217-219](file://engine/ai-dir/src/cache.rs#L217-L219)

## 失效规则与一致性语义

模块顶部文档明确声明三条失效约定：

| 规则 | 表现 | 原因 |
|---|---|---|
| 键不完全命中即失效 | 任意 `size` 或 `mtime_ms` 不匹配时返回 `None` 并删除旧 `Entry` | 防止新旧 stat 版本互相误用 |
| 显式失效 | `invalidate(path)` 删除路径对应的全部内容版本 | 响应外部写或重扫描场景 |
| mtime 不变的外部改写 | 接受历史命中 | ADR-004 与 BC 保持一致语义 |

第三点是重要取舍：操作系统可能因为文件系统特性或时钟分辨率问题保留旧 `mtime`，此时缓存可能返回陈旧 CRC32。缓存子系统不试图探测这类情况，而是假定调用方的目录扫描与统计逻辑会决定何时需要重扫。这与 BC 的行为预期对齐，也是 ADR-004 的一致性前提。

测试覆盖了三种关键情形：`size` 变化触发键失效、`invalidate` 后未命中、以及 `LRU_CAPACITY` 下驱逐最早条目。

**本节来源**
- [cache.rs:1-3](file://engine/ai-dir/src/cache.rs#L1-L3)
- [cache.rs:201-221](file://engine/ai-dir/src/cache.rs#L201-L221)

## 与 compare/content_same 和 stored_crc32 的协作

内容比较层是缓存的主要消费者。它通过 `content_same_stats` 接收双方文件的 `size` 与 `mtime_ms`，避免重复 `stat`。对于 CRC-32 模式，每条路径都会经过 `file_crc32_cached`。

`file_crc32_cached` 的处理优先级清晰：

1. 调用 `vfs.stored_crc32(path)`；若 Provider 返回非空值，说明可以免读内容直接使用，例如 zip 的中心目录 CRC；
2. 若有缓存，尝试 `cache.get`；
3. 未命中时调用 `file_crc32` 分块累计；
4. 成功后调用 `cache.put` 回填；
5. 若完全没有缓存，则直接走无缓存的快速分支。

`content_same` 是无缓存的兼容入口，它在内部执行 `stat` 并把空缓存传给 `content_same_stats`。有缓存的版本则由上层目录扫描逻辑持有同一个 `HashCache` 实例，让多次文件比较共享结果。

```mermaid
sequenceDiagram
    participant DirScan as "目录比较"
    participant Compare as "compare::content_same"
    participant Cached as "compare::file_crc32_cached"
    participant Vfs as "VfsProvider"
    participant Cache as "HashCache"
    participant Impl as "底层读取"

    DirScan->>Compare: "content_same(a, b, mode)"
    Compare->>Vfs: "stat(a), stat(b)"
    Compare->>Cached: "file_crc32_cached(vfs, path, size, mtime, cache)"
    Cached->>Vfs: "stored_crc32(path)"
    alt Provider 提供预计算 CRC
        Vfs-->>Cached: "Some(stored_crc32)"
        Cached->>Cache: "put(快照键, crc32)"
        Cached-->>Compare: "crc32"
    else 需读取内容
        Vfs-->>Cached: "None"
        Cached->>Cache: "get(快照键)"
        alt 命中
            Cache-->>Cached: "crc32"
        else 未命中
            Cache-->>Cached: "None"
            Cached->>Impl: "read_range 按 64KB 循环"
            Impl-->>Cached: "各分块"
            Cached->>Cache: "put(快照键, crc32)"
        end
        Cached-->>Compare: "crc32"
    end
    Compare-->>DirScan: "a == b ?"
```

**图表来源**
- [compare.rs:47-147](file://engine/ai-dir/src/compare.rs#L47-L147)
- [lib.rs（ai-vfs）:404-416](file://engine/ai-vfs/src/lib.rs#L404-L416)

### stored_crc32 的 Provider 扩展点

`VfsProvider::stored_crc32` 的默认实现返回 `Ok(None)`，表示“必须读取内容才能计算”。`zip.rs` 中的 `ZipFs` 覆写了该方法，直接返回中心目录记录的 CRC32，从而跳过整个解压流程。`route.rs` 中的路由型 Provider 把请求转发到内部真实 Provider。

CRC 初始值为 `ai_vfs::crc32::INITIAL`，即 `0xFFFF_FFFF`。`file_crc32` 在每个分块累加后按标准补位异或末尾余数。`ai_vfs::crc32` 使用惰性构建的 256 项查表，既保证流式增量与一次性全量的结果一致，也避免重复计算表项。

**本节来源**
- [lib.rs（ai-vfs）:25-31](file://engine/ai-vfs/src/lib.rs#L25-L31)
- [lib.rs（ai-vfs）:404-416](file://engine/ai-vfs/src/lib.rs#L404-L416)
- [crc32.rs:1-42](file://engine/ai-vfs/src/crc32.rs#L1-L42)
- [compare.rs:26-45](file://engine/ai-dir/src/compare.rs#L26-L45)
- [zip.rs:1-30](file://engine/ai-vfs/src/zip.rs#L1-L30)

## 两种打开方式示例

下面给出符合当前实现的用法骨架，但不包含仓库中的具体源码段落。

### 仅内存模式

适用于测试、单次批处理，或不需要进程间复用哈希的场景。代码只需导入 `HashCache` 并调用 `in_memory()`，然后把可变引用或借用传给 `file_crc32_cached`。

典型用法要点：

1. `let cache = HashCache::in_memory();`
2. 调用比较函数时把 `Some(&cache)` 或 `&cache` 传入；
3. 使用 `mem_len()` 观察容量利用；
4. 如需清理某路径，调用 `invalidate(path)`；
5. 进程结束时不再保留持久状态。

**本节来源**
- [cache.rs:102-110](file://engine/ai-dir/src/cache.rs#L102-L110)
- [cache.rs:201-205](file://engine/ai-dir/src/cache.rs#L201-L205)

### SQLite 持久模式

适用于希望跨会话复用 CRC32 的场景，例如大型目录树比较、引擎服务长期运行、或用户重复比较相同归档。

典型用法要点：

1. `let cache = HashCache::open_sqlite(db_path)?;`
2. 第一个会话写入后，即使程序退出并重新打开同一数据库，第二个会话仍能命中；
3. 同一路径的 `size` 或 `mtime_ms` 变化会产生新的主键行；
4. `invalidate(path)` 删除该路径的全部历史版本；
5. 若 SQLite 打开或建表失败，函数返回 `CacheError::Sqlite`；
6. 一旦打开成功，普通 `put` 失败不会向上抛出异常。

**本节来源**
- [cache.rs:112-134](file://engine/ai-dir/src/cache.rs#L112-L134)
- [cache.rs:171-203](file://engine/ai-dir/src/cache.rs#L171-L203)
- [cache.rs:223-264](file://engine/ai-dir/src/cache.rs#L223-L264)

## 为什么缓存丢失不影响正确性

可以从三个层面说明这一结论。

第一层是语义：缓存只回答“这个快照的 CRC32 是多少”，不回答“这两个文件是否真的相同”。真正的相等判定发生在 `content_same` / `content_same_stats` 的比较分支中，包括零大小特判、size 前置检查、二进制逐块比对、以及 CRC 两端独立计算后再比较。

第二层是链路：如果缓存返回 `None`，`file_crc32_cached` 会回到 `file_crc32`，从头按 64KB 分块读取并累计。即使内存 LRU 与 SQLite 都被清空，也不会影响返回值。

第三层是 SQLite 写入：`put` 对数据库写错误采用静默忽略，保证缓存副作用不会污染正常比较流程。唯一会向上抛错的点是 `open_sqlite`，它代表无法建立持久缓存，而不是内容比较失败。

```mermaid
flowchart TD
    ReadMeta["读取 size 与 mtime"] --> TryCache{"缓存命中？"}
    TryCache -->|是| UseCrc["使用缓存 CRC32"]
    TryCache -->|否| CalcCrc["分块读取并累计 CRC32"]
    CalcCrc --> FillCache["写入内存和可选 SQLite"]
    FillCache --> ComputeSideA["分别得到 a、b 的 CRC32"]
    UseCrc --> ComputeSideA
    ComputeSideA --> Equal{"crc_a == crc_b"}
    Equal -->|否| Different["标记差异"]
    Equal -->|是| Same["认为内容相同"]
```

**图表来源**
- [compare.rs:128-147](file://engine/ai-dir/src/compare.rs#L128-L147)
- [compare.rs:47-74](file://engine/ai-dir/src/compare.rs#L47-L74)
- [cache.rs:171-203](file://engine/ai-dir/src/cache.rs#L171-L203)

## LRU_CAPACITY=4096 的选择理由

`LRU_CAPACITY` 定义为一个硬编码常量，值为 `4096`。这一选择可从容量、复杂度、成本三方面解释。

| 关注点 | 选择理由 |
|---|---|
| 内存占用 | 每个 `Entry` 只有 4 个数值字段；路径键由 `HashMap` 额外持有。4096 条平均短路径条目处于“足够覆盖常见子集、又不会长期驻留大目录”的范围 |
| 驱逐代价 | `MemLru::put` 在最坏情况下对所有条目扫描一次，时间复杂度 O(n)。n = 4096 时均摊开销可接受，且避免了 `BTreeMap` 或双端队列的额外复杂度 |
| 命中率与滚动 | 目录扫描会大量重复访问同一路径；`get` 更新 `used`，`put` 只在超容量时扫描淘汰，因此热点路径可长期保留 |
| 测试收敛 | 测试通过写入 4106 条路径断言 `mem_len <= 4096`，并用 `/f0` 被驱逐、最后一个路径命中验证驱逐边界 |
| 稳定性 | 常量不参与运行时配置，简化了进程间共享状态、序列化与部署参数 |

若未来出现持续扩容压力，可行的演进方向包括：改用 `BTreeMap` 按 `used` 有序、增加容量自适应逻辑、或引入阈值触发的懒驱逐，但这些改变都会增加实现与维护成本。

**本节来源**
- [cache.rs:13](file://engine/ai-dir/src/cache.rs#L13)
- [cache.rs:45-74](file://engine/ai-dir/src/cache.rs#L45-L74)
- [cache.rs:206-221](file://engine/ai-dir/src/cache.rs#L206-L221)

## 性能特征与诊断

### 时间与空间特征

| 操作 | 时间复杂度 | 主要成本 |
|---|---|---|
| `MemLru::get` | 命中 O(1)，未命中 O(1) | 哈希查找 + 两次数值比较 |
| `MemLru::put` | 通常 O(1)；容量满时为 O(n) | 一次线性扫描选 `used` 最小条目 |
| `MemLru::invalidate` | O(1) | 单键删除 |
| `HashCache::get` | 命中 O(1)；SQLite 兜底为 O(log n) 索引查询加一次内存回填 | 互斥锁竞争与 SQL 往返 |
| `HashCache::put` | 通常 O(1)；SQLite 写入受 WAL 影响 | 内存插入 + 一次 INSERT OR UPDATE |
| `file_crc32` | O(file_bytes / 64 KB) | I/O 与 CRC32 查表 |

`MemLru` 的 `used` 时钟是单调递增的 `u64`，不会溢出到负值；每次 `get` 或 `put` 都推进它，保证驱逐顺序稳定。

### 诊断方法

- `mem_len()` 显示当前内存条目数。若持续接近 4096，说明工作集超过容量，应预期更多磁盘回溯。
- `debug` 输出能确认当前实例是否打开 SQLite 后端。
- 若 SQLite 打不开，`open_sqlite` 返回 `CacheError::Sqlite(rusqlite::Error)`；其他写路径错误不会传播。
- 要观察“命中 → 未命中 → 回填”的完整效果，可用两个进程依次打开同一数据库，或在测试中交替调用 `get`/`put`/`invalidate`。

**本节来源**
- [cache.rs:69-83](file://engine/ai-dir/src/cache.rs#L69-L83)
- [cache.rs:85-97](file://engine/ai-dir/src/cache.rs#L85-L97)
- [cache.rs:201-219](file://engine/ai-dir/src/cache.rs#L201-L219)

## 故障排查

| 现象 | 可能原因 | 处理方式 |
|---|---|---|
| 频繁重新计算 CRC32 | 工作集超过 4096，或 `size`/`mtime_ms` 每次都变化 | 查看 `mem_len()`；确认 stat 值是否稳定 |
| 同名路径比较结果异常 | 外部修改但未重新扫描，且 `mtime` 未更新 | 按 ADR-004 一致性语义处理：重新扫描或使用 `invalidate(path)` |
| 进程重启后缓存消失 | 使用的是 `in_memory()` | 如需跨会话复用，改称 `open_sqlite` |
| 数据库无法创建 | 目标路径无写权限、磁盘满或路径无效 | 捕获 `CacheError::Sqlite` 并降级为仅内存模式 |
| SQLite 写入失败但未报错 | `put` 故意静默忽略写错误 | 检查存储层；比较结果仍然正确 |
| `get` 返回 `None` | 路径、`size`、`mtime_ms` 或 `algo` 任一不匹配 | 属于预期失效；不会中断比较流程 |
| 历史版本残留 | 只删除了内存条目 | 调用 `invalidate(path)` 同时清除 SQLite 全部版本 |

**本节来源**
- [cache.rs:1-3](file://engine/ai-dir/src/cache.rs#L1-L3)
- [cache.rs:26-78](file://engine/ai-dir/src/cache.rs#L26-L78)
- [cache.rs:112-215](file://engine/ai-dir/src/cache.rs#L112-L215)

## 总结

持久 stat/hash 缓存子系统以清晰的键契约为核心：`(path, size, mtime_ms, algo)` 映射到 `CRC32`。`HashCache` 把热路径放在 `MemLru`，把冷路径交给 WAL 模式的 `hash_cache` 表，并通过 `stored_crc32` 与 `compare` 配合，让 zip 等 Provider 可以直接返回中心目录的预计算值，跳过文件内容读取。

它的健壮性来自三个设计选择：

1. 键中的 `size` 和 `mtime_ms` 使新旧 stat 版本天然分离；
2. `get` 中精确校验并删除不匹配条目；
3. 所有持久化副作用都可以退化，而不会影响内容比较结果。

若需要进一步优化，建议从观测 `mem_len()`、评估工作集规模、以及在重扫描路径上显式调用 `invalidate(path)` 开始，而不是立即调整容量或引入复杂的数据结构。