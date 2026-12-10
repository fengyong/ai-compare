# 会话模型、设置作用域树与 MRU

<cite>
**本文档引用的文件**   
- [model.ts](file://ui/src/session/model.ts)
- [scopes.ts](file://ui/src/session/scopes.ts)
- [storage.ts](file://ui/src/session/storage.ts)
- [storageAdapter.ts](file://ui/src/session/storageAdapter.ts)
- [service.ts](file://ui/src/session/service.ts)
- [03-架构设计文档.md](file://docs/03-架构设计文档.md)
- [model.test.ts](file://ui/src/session/model.test.ts)
- [scopes.test.ts](file://ui/src/session/scopes.test.ts)
- [storage.test.ts](file://ui/src/session/storage.test.ts)
</cite>

## 目录
1. [简介](#简介)
2. [项目结构](#项目结构)
3. [核心组件](#核心组件)
4. [架构总览](#架构总览)
5. [详细组件分析](#详细组件分析)
6. [依赖关系分析](#依赖关系分析)
7. [性能考虑](#性能考虑)
8. [故障排查指南](#故障排查指南)
9. [结论](#结论)

## 简介

本文件为 `ui` 模块的会话层（session）子模块撰写领域模型说明，覆盖会话模型、设置作用域树与最近使用记录三个主题。该模型对齐架构设计文档第 3.3 节“会话层”与第 4.3 节“会话树与作用域”，并对应需求编号 FR-SES-001 ~ FR-SES-006。

需要特别强调的是：会话层的持久化不存储全量设置，而是将“仅当前层级存在的覆盖项”写入四个 JSON 文件。读取时再按 `global → kind → parent-kind → parent-pair → session` 的顺序逐层合并。这一约定是理解 MRU 与 UI 状态的前提。

**章节来源**
- [model.ts:1-30](file://ui/src/session/model.ts#L1-L30)
- [03-架构设计文档.md:130-200](file://docs/03-架构设计文档.md#L130-L200)

## 项目结构

会话模型由五个紧密协作的文件组成：模型定义在 `model.ts`；作用域合并工具在 `scopes.ts`；持久化恢复协议在 `storage.ts`；后端适配与原子写计划在 `storageAdapter.ts`；对外 API 与四份文档的生命周期集中在 `service.ts`。

```mermaid
graph TB
    Model["model.ts<br/>会话类型、会话树、四份文档结构"]
    Scopes["scopes.ts<br/>作用域标签、层顺序、读取端合并"]
    Storage["storage.ts<br/>文件名、备份回滚、MRU 去重截断"]
    Adapter["storageAdapter.ts<br/>内存 / 浏览器 / Tauri 三种后端"]
    Service["service.ts<br/>会话 CRUD、MRU、设置写回、初始化报告"]

    Service --> Model
    Service --> Scopes
    Service --> Storage
    Service --> Adapter
    Scopes --> Model
    Storage --> Model
    Adapter --> Storage
```

**图表来源**
- [model.ts:1-356](file://ui/src/session/model.ts#L1-L356)
- [scopes.ts:1-119](file://ui/src/session/scopes.ts#L1-L119)
- [storage.ts:1-114](file://ui/src/session/storage.ts#L1-L114)
- [storageAdapter.ts:1-203](file://ui/src/session/storageAdapter.ts#L1-L203)
- [service.ts:1-495](file://ui/src/session/service.ts#L1-L495)

**章节来源**
- [model.ts:1-356](file://ui/src/session/model.ts#L1-L356)
- [scopes.ts:1-119](file://ui/src/session/scopes.ts#L1-L119)
- [storage.ts:1-114](file://ui/src/session/storage.ts#L1-L114)
- [storageAdapter.ts:1-203](file://ui/src/session/storageAdapter.ts#L1-L203)
- [service.ts:1-495](file://ui/src/session/service.ts#L1-L495)

## 核心组件

### 领域模型总览：四个持久化文件

| 文件 | 文档类型 | 版本字段 | 主要职责 |
| --- | --- | --- | --- |
| `sessions.json` | `SessionsDoc` | `version: 1` | 会话树（`folders`、`rootFolderIds`）与所有 `SessionNode`；每个会话另持自身的 `overrides` |
| `session-defaults.json` | `KindDefaultsDoc` | `version: 1` | 每种 `SessionKind` 的默认设置映射，键为会话类型 |
| `settings.json` | `GlobalSettingsDoc` | `version: 1` | 全局程序选项，作用于所有会话类型 |
| `state.json` | `StateDoc` | `version: 1` | MRU、最近路径列表与会话面板开关等 UI 状态 |

四个文件采用同一规范：顶层均为包含 `version` 字段的对象；解析器先反序列化 JSON，再校验顶层是否为对象且 `version` 等于 `1`，否则抛出 `ParseError`。错误传播到加载流程后，由 `recoverWithBackup` 判定主文件是否可解析，再决定是否回滚 `.bak` 或进入“全新安装”分支。

`serializeDoc` 统一以两空格缩进输出并以换行结尾，保证编辑器 diff 稳定。

**章节来源**
- [model.ts:90-180](file://ui/src/session/model.ts#L90-L180)
- [model.ts:220-356](file://ui/src/session/model.ts#L220-L356)
- [storage.ts:19-29](file://ui/src/session/storage.ts#L19-L29)
- [storage.test.ts:14-21](file://ui/src/session/storage.test.ts#L14-L21)

### SessionKind 联合类型与 SESSION_KINDS 枚举值

`SessionKind` 是以字符串字面量构成的联合类型，当前共九类：

| 会话类型 | 阶段标注 | 是否已实现 |
| --- | --- | --- |
| `folder-compare` | P0 | 是 |
| `text-compare` | P0/P5 | 是 |
| `table-compare` | P0/P14 | 是 |
| `hex-compare` | P0/P14 | 是 |
| `picture-compare` | P0/P14 | 是 |
| `folder-sync` | P8 | 是 |
| `folder-merge` | P8 | 是 |
| `text-merge` | P7/P14 | 是 |
| `text-edit` | D2/FR-EDIT-001 | 是 |

`SESSION_KINDS` 是与联合类型保持同步的只读数组，用于主页大按钮渲染、设置分页筛选和 MRU `paths` 的键集合。`isSessionKind` 通过类型检查 + 数组成员判断作为守卫函数，既能被类型收窄，也可安全处理运行时未知值（如旧文件或未知 `kind`）。

**章节来源**
- [model.ts:24-57](file://ui/src/session/model.ts#L24-L57)
- [model.test.ts:14-46](file://ui/src/session/model.test.ts#L14-L46)

### KindMeta 元信息与 KIND_META 映射表

`KindMeta` 由标题、图标、阶段代码和 `implemented` 标志组成。其中 `phase` 承担双重角色：对已有功能标注里程碑代号，对未上线功能标注预期交付位，从而让主页视图用同一数据源同时决定按钮显示与 tooltip。

`KIND_META` 的类型签名约束了每个 `SessionKind` 都对应一条元信息，新增会话类型必须补充条目，否则 TS 编译期即报错。这是控制“主页大按钮口径”的关键契约。

**章节来源**
- [model.ts:44-57](file://ui/src/session/model.ts#L44-L57)
- [model.test.ts:14-46](file://ui/src/session/model.test.ts#L14-L46)

### SettingsScope 五层覆盖

`SettingsScope` 表示用户选择设置保存位置时的显式语义：

| 作用域 | 含义 | 目标写入文档 |
| --- | --- | --- |
| `session` | 仅用于此会话 | `sessions.json` 中该会话的 `overrides` |
| `parent-pair` | 仅用于父会话中的这对文件 | 调用方以父会话 overrides 承载，此处抛错提示 |
| `parent-kind` | 用于父会话中的所有文件 | 调用方以父会话 overrides 承载，此处抛错提示 |
| `kind` | 更新此类会话的默认值 | `session-defaults.json` 的 `kinds[k]` |
| `global` | 全局默认 | `settings.json` 的 `settings` |

只存覆盖项的设计意味着：如果用户从未修改某项，文件中不会留下空占位。因此 `parse*` 解析器会把缺失分组归并为空对象，避免 UI 因缺少键而报错。

FR-SES-006 要求只保存覆盖项，但当前 `writeOverride` 的实现会整体覆写目标层分组内容；因此新增分组时必须走 `applyPatchToLayer` 合并语义，而不能直接赋值。这一点在下文的“完整链路示例”中再次强调。

**章节来源**
- [model.ts:59-63](file://ui/src/session/model.ts#L59-L63)
- [service.ts:343-396](file://ui/src/session/service.ts#L343-L396)
- [scopes.test.ts:75-96](file://ui/src/session/scopes.test.ts#L75-L96)

### SettingsTree 嵌套浅树

`SettingsTree` 定义为两组嵌套映射：外层键是设置组名，内层键是组内设置名。常用组包括 `compare`、`sync`、`general`、`display` 等，名称与设置对话框的分页标签严格对齐。

`SettingsTree` 的值可以是任意类型。由于合并是“浅两层”策略——只对组级做浅拷贝，同组内按键逐一对齐——当用户在 UI 中选中某组时会看到完整的键值集合，未出现的键由更低层提供。这一假设在 `resolveEffective` 中通过 `{ ...values[g], ...group }` 逐键合并来保证。

**章节来源**
- [model.ts:64-67](file://ui/src/session/model.ts#L64-L67)
- [scopes.ts:31-52](file://ui/src/session/scopes.ts#L31-L52)
- [scopes.test.ts:40-55](file://ui/src/session/scopes.test.ts#L40-L55)

### SessionSpecs：三路与会话的两路路径

`SessionSpecs` 固定包含 `left` 与 `right`；`base` 为可选，仅在 `folder-merge`、`text-merge` 等三路会话中表示公共祖先。

解析逻辑遵循三条规则：

1. `left`、`right` 非字符串时归约为空串，保存前由 UI 负责强制非空。
2. `base` 必须为字符串且非空才保留；空串、数字、`null` 均被视为无基线。
3. 两路会话不写入 `base` 字段，解析后也不应凭空补出。

第三点在回归测试中明确覆盖了 `undefined` 语义，防止后续误改把 `base` 降级为空串后再被误判为存在。

**章节来源**
- [model.ts:69-76](file://ui/src/session/model.ts#L69-L76)
- [model.ts:206-218](file://ui/src/session/model.ts#L206-L218)
- [model.test.ts:150-171](file://ui/src/session/model.test.ts#L150-L171)

### SessionNode 与会话状态

`SessionNode` 是当前会话的核心数据载体，字段可分为四组：

| 分组 | 字段 | 说明 |
| --- | --- | --- |
| 标识 | `id` | `newSessionId()` 生成，`s-<序号>-<时间基数>` 前缀 |
| 描述 | `kind`、`name`、`locked`、`createdAt`、`updatedAt` | 类型、显示名、锁定标记、创建与更新时间 |
| 输入 | `specs` | `SessionSpecs`，左侧/右侧/（可选）基线路径 |
| 配置 | `overrides`、`state` | 覆盖层设置与实例显示状态 |
| 树归属 | `folderId` | 所属文件夹 id；`null` 表示根级 |

`SessionState` 额外包含 display filter、排序和展开节点集合，并以扩展索引允许视图插件注册自己的运行态。锁定会话仍允许读取，但 `saveSessionState`、`renameSession`、`setLocked` 与 `writeOverride`（`session` 作用域）都会拒绝写入并抛出 `LockedSessionError`。

**章节来源**
- [model.ts:78-99](file://ui/src/session/model.ts#L78-L99)
- [service.ts:264-326](file://ui/src/session/service.ts#L264-L326)
- [service.ts:481-489](file://ui/src/session/service.ts#L481-L489)

### SessionFolder 与混合 children 列表

`SessionFolder` 表示会话树中的分组容器，包含 `id`、`name` 与 `children`。`children` 是字符串数组，同时容纳子文件夹 id 与真实会话 id，因此必须依靠 id 前缀区分：

- `f-<...>`：文件夹节点。
- `s-<...>`：会话节点。

解析时对 `children` 中的非字符串项执行过滤，避免手改 JSON 或下游扩展导致整条会话失效。根节点由 `rootFolderIds` 显式列出；若该数组为空或丢失，解析器会退化为“未被任何文件夹持有的文件夹即为根”，避免旧版本或手动编辑后的节点静默消失。

**章节来源**
- [model.ts:101-106](file://ui/src/session/model.ts#L101-L106)
- [model.ts:248-263](file://ui/src/session/model.ts#L248-L263)
- [model.test.ts:79-103](file://ui/src/session/model.test.ts#L79-L103)

### 四份文档的版本结构

| 文档 | 字段 | 语义 |
| --- | --- | --- |
| `SessionsDoc` | `version` | 固定为 `1` |
| | `folders` | 会话文件夹 |
| | `rootFolderIds` | 根级文件夹 |
| | `sessions` | 会话节点数组 |
| `KindDefaultsDoc` | `version` | 固定为 `1` |
| | `kinds` | `SessionKind → SettingsTree` 映射 |
| `GlobalSettingsDoc` | `version` | 固定为 `1` |
| | `settings` | 全局设置树 |
| `StateDoc` | `version` | 固定为 `1` |
| | `mru.sessions` | 最近命名会话 id |
| | `mru.paths` | 每类会话左右最近路径 |
| | `mru.max` | MRU 上限，默认 `10` |
| | `ui.showSessionPanel` | 会话侧面板可见性 |
| | `ui[扩展键]` | 各视图自管的状态扩展区 |

**章节来源**
- [model.ts:108-180](file://ui/src/session/model.ts#L108-L180)
- [model.test.ts:104-148](file://ui/src/session/model.test.ts#L104-L148)

### MRU 语义

MRU 分为两部分：

1. `mru.sessions` 保存最近打开的命名会话 id，新增元素置于首位，重复项去重。
2. `mru.paths[kind]` 按会话类型分列左右路径；`max` 控制每条路径列表长度。

`pushMru` 的实现先构造 `[item, ...list.filter(x => x !== item)]`，再通过 `slice(0, max)` 截断。这意味着：

- “先进在前”由前置操作完成；
- “去重”由过滤完成；
- “上限”由截断完成；
- 默认值为 `10`，传入 `null`、负数或非数字时会被忽略，`parseStateDoc` 回落到默认值。

`normalizePathInput` 只做首尾空白清理，相对路径原样保留，以兼容便携模式与本地开发目录。

**章节来源**
- [storage.ts:104-114](file://ui/src/session/storage.ts#L104-L114)
- [model.ts:150-170](file://ui/src/session/model.ts#L150-L170)
- [storage.test.ts:98-109](file://ui/src/session/storage.test.ts#L98-L109)

### ID 生成器规则

会话 id 形如 `s-<n>-<时间基数36进制>`，文件夹 id 形如 `f-<n>-<时间基数36进制>`。相同递增序列号由模块级变量 `seq` 承担，`resetIdSeqForTest()` 将其归零，使单测可预测 id 序列。

前缀之所以不可省略，是因为 `SessionFolder.children` 是混合数组。`deleteFolder` 删除文件夹时依赖 id 前缀才能正确识别子节点类型，因此 `service.ts` 中 `createFolder` 使用了另一套更粗糙的前缀组合方式，与 `model.ts` 的确定性生成器并不完全一致；两者都是字符串前缀，只是稳定性不同。新增 id 生成处时应优先改用 `newFolderId`。

**章节来源**
- [model.ts:186-204](file://ui/src/session/model.ts#L186-L204)
- [model.test.ts:48-56](file://ui/src/session/model.ts#L48-L56)
- [service.ts:226-252](file://ui/src/session/service.ts#L226-L252)

### 容错解析体系

解析入口统一抛出 `ParseError`，携带人类可读的错误原因。异常分类如下：

| 异常情形 | 结果 |
| --- | --- |
| JSON 语法错误 | `ParseError` |
| 顶层不是对象 | `ParseError` |
| `version` 不为 `1` | `ParseError` |
| 子字段类型不符 | 使用默认值，不抛错 |
| 未知会话类型 | 跳过该节点 |
| `folderId` 指向不存在文件夹 | 置为 `null` |

`empty*Doc` 工厂返回最小可用文档，保证“主备皆缺失”时也始终有一棵合法树，避免上层出现二次空引用。

**章节来源**
- [model.ts:186-204](file://ui/src/session/model.ts#L186-L204)
- [model.ts:220-356](file://ui/src/session/model.ts#L220-L356)
- [storage.test.ts:111-118](file://ui/src/session/storage.test.ts#L111-L118)

## 架构总览

```mermaid
sequenceDiagram
    participant UI as "界面与命令层"
    participant Svc as "SessionService"
    participant Sc as "scopes.ts"
    participant Sto as "storage.ts"
    participant Adp as "storageAdapter.ts"
    participant Fsp as "文件系统或后端"

    UI->>Svc: init()
    loop 四份设置文件
        Svc->>Adp: resolveSettingPaths()
        Adp-->>Svc: 桌面绝对路径或浏览器密钥
        Svc->>Adp: readFile(path), readFile(path + ".bak")
        Adp->>Fsp: 读取文件
        Fsp-->>Adp: 原始文本
        Adp-->>Svc: primary / backup
        Svc->>Sto: recoverWithBackup(primary, backup, parse)
        alt 主文件可解析
            Sto-->>Svc: source = "primary"
        else 主损坏且 .bak 可解析
            Sto-->>Svc: source = "backup", primaryError
            Svc->>Svc: 记录 recoveredFromBackup 并重新写回
        else 均不可用
            Sto-->>Svc: source = "lost"
            Svc->>Svc: 使用 empty 文档并记录 lost
        end
    end

    UI->>Svc: getGlobalSettings() 或 getKindDefaults(kind)
    Svc->>Sc: resolveEffective(layers)
    Sc-->>Svc: values 与 origin 图
    UI->>Svc: writeOverride(scope, kind, sessionId, patch)
    Svc->>Svc: applyPatchToLayer 合并新层
    Svc->>Adp: writeFile(path, serialize(doc))
    Adp->>Fsp: 原子写 .tmp → rename 目标
```

**图表来源**
- [service.ts:80-200](file://ui/src/session/service.ts#L80-L200)
- [scopes.ts:54-100](file://ui/src/session/scopes.ts#L54-L100)
- [storage.ts:67-102](file://ui/src/session/storage.ts#L67-L102)
- [storageAdapter.ts:201-203](file://ui/src/session/storageAdapter.ts#L201-L203)

## 详细组件分析

### 设置作用域树：读取端的逐层合并算法

读取端的核心由 `resolveEffective` 承担。它以 `LAYER_ORDER` 中的低优先级层开始迭代，逐步用高层同组键覆盖底层同名键，并把每个组的最终定义层记录到 `origin`。

```mermaid
flowchart TD
    Start(["开始：layers 含 global / kind / parentKind / parentPair / session"])
    Init["初始化 values 与 origin 为空树"]
    Loop{"遍历 LAYER_ORDER 中的每一层"} --> Find["取出该层 SettingsTree"]
    Find --> CheckLayer{"tree 是否为 null 或 undefined？"}
    CheckLayer -->|是| Skip["跳过本层"]
    CheckLayer -->|否| GroupLoop{"遍历该树的每个 group"}
    Skip --> NextLayer["进入下一层"]
    GroupLoop --> Exists{"group 是否为 undefined？"}
    Exists -->|是| GroupLoop
    Exists -->|否| Merge["values[group] = { ...values[group], ...group }"]
    Merge --> Origin["origin[group] = 当前层 EffectiveLayer"]
    Origin --> GroupLoop
    GroupLoop --> NextLayer
    NextLayer --> Done(["返回 { values, origin }"])
```

**图表来源**
- [scopes.ts:34-70](file://ui/src/session/scopes.ts#L34-L70)

关键性质：

1. **高优先级覆盖低优先级**：`session` 最终胜出。
2. **只覆盖同名键**：不同组之间互不影响。
3. **undefined 层被安全跳过**：UI 可以安全地只传入存在的层。
4. **origin 始终反映最高优先级定义层**：便于 UI 显示该项来自“全局默认”还是“当前会话”。

`availableScopes(hasParent)` 根据是否存在父会话决定是否显示 `parent-pair` 与 `parent-kind`，因此下拉菜单在根级会话下只显示三项。

**章节来源**
- [scopes.ts:34-100](file://ui/src/session/scopes.ts#L34-L100)
- [scopes.test.ts:20-73](file://ui/src/session/scopes.test.ts#L20-L73)

### storage.ts 与 storageAdapter.ts：读写抽象与备份恢复

`storage.ts` 不负责跨平台 I/O，只定义：

- `SETTINGS_FILES`：四份文件的稳定名称常量。
- `AtomicWritePlan`：`backupContent`、`backupPathSuffix`、`tmpPathSuffix`、`finalContent`。
- `createAtomicWritePlan(existing, incoming)`：新旧内容相同时不产生备份。
- `recoverWithBackup(primary, backup, parse)`：三态返回值 `primary` / `backup` / `lost`。
- `pushMru(list, item, max)`：去重 + 置前 + 截断。
- `normalizePathInput`：空白清理。

`AtomicWritePlan` 由所有后端共同遵守：

| 后端 | 写过程 |
| --- | --- |
| MemoryFileStore | 内存 Map 依次写入临时键、`.bak` 与目标键，最后删除临时键，可用于中断状态断言 |
| BrowserFileStore | localStorage 的虚拟键加 `aic:` 前缀，扁平化处理路径分隔符；`writeFile` 先写 `.bak` 再覆盖主键 |
| TauriFileStore | `invoke('settings_write', ...)` 交由 Rust 实现真正的 temp 文件与 `rename` 原子替换 |

`recoverWithBackup` 的健壮性体现在多种边界：主文件不存在而 `.bak` 存在属于上次写入中断的异常情况；主、备均可解析时仍取主文件；二者都抛异常时同时记录 `primaryError` 与 `backupError`，供 UI 区分“自动恢复失败”和“从备份恢复成功”两类提示。

```mermaid
stateDiagram-v2
    [*] --> 读取主文件
    读取主文件 --> 解析主文件
    解析主文件 --> 主文件可用 : "JSON 有效且 version 为 1"
    解析主文件 --> 尝试备份 : "解析抛出 ParseError 或版本不支持"
    尝试备份 --> 备份可用 : ".bak 解析成功"
    尝试备份 --> 全新安装 : "备份也无法解析"
    备份可用 --> 使用备份
    全新安装 --> 新建空文档
    主文件可用 --> 直接使用主文件
    使用备份 --> 记录 recoveredFromBackup
    直接使用主文件 --> [*]
    记录 recoveredFromBackup --> 重新落盘修复主文件
    重新落盘修复主文件 --> [*]
    新建空文档 --> [*]
```

**图表来源**
- [storage.ts:67-102](file://ui/src/session/storage.ts#L67-L102)

服务启动时，`SessionService.init()` 依次加载四个文件，并把 `recoveredFromBackup` 中的文件名收集起来，在全部加载完成后回写修复主文件，这样下次启动就不会再触发恢复流程。`InitReport` 则把 `baseDir`、便携模式标志与两份恢复清单暴露给调用方。

**章节来源**
- [storage.ts:1-114](file://ui/src/session/storage.ts#L1-L114)
- [storageAdapter.ts:1-203](file://ui/src/session/storageAdapter.ts#L1-L203)
- [service.ts:80-199](file://ui/src/session/service.ts#L80-L199)
- [storage.test.ts:23-96](file://ui/src/session/storage.test.ts#L23-L96)

### service.ts 提供的关键方法

| 方法 | 作用 | 副作用 |
| --- | --- | --- |
| `getTree()` | 返回文件夹映射、会话映射与根文件夹 id 副本 | 无 |
| `getSession(id)` | 查找单个会话 | 无 |
| `listSessions()` | 导出全部会话副本 | 无 |
| `createFolder(name, parentId)` | 新建文件夹并挂到父文件夹或根 | 写 `sessions.json` |
| `deleteFolder(id)` | 非空文件夹拒绝删除 | 写 `sessions.json` |
| `saveSession(input, id?)` | 新增或更新会话 | 写 `sessions.json` |
| `saveAsSession(sourceId, name?, folderId?)` | 以现有会话为模板另存 | 写 `sessions.json` |
| `renameSession(id, name)` | 改名 | 写 `sessions.json` |
| `deleteSession(id)` | 删除会话并从 MRU 清除 | 写 `sessions.json` 与 `state.json` |
| `setLocked(id, locked)` | 切换锁定状态 | 写 `sessions.json` |
| `saveSessionState(id, patch)` | 保存实例状态，锁定会话静默返回 | 写 `sessions.json` |
| `recordOpened(kind, specs, sessionId?)` | 登记命名与会话路径 MRU | 写 `state.json` |
| `getGlobalSettings()` | 克隆全局设置 | 无 |
| `getKindDefaults(kind)` | 克隆该类默认设置 | 无 |
| `resolveSessionEffective(kind, sessionOverrides?)` | 三层生效设置（不含父链） | 无 |
| `writeOverride(scope, kind, sessionId, patch)` | 按作用域写入覆盖项 | 分别写入 `sessions` / `kindDefaults` / `settings` |
| `getUiState()` / `setUiState(patch)` | 管理 `state.json.ui` | 写 `state.json` |

`writeOverride` 的验证链为：

1. `parent-pair` 与 `parent-kind` 抛错，要求调用方持有父会话上下文自行写父会话 `overrides`。
2. `session` 作用域要求提供有效会话 id，且不能是锁定会话。
3. `kind` 作用域直接写入 `kindDefaults.kinds[kind]`。
4. `global` 作用域直接写入 `globalSettings.settings`。
5. 每次写回后立即 `emit()`，使订阅者刷新 UI。

**章节来源**
- [service.ts:201-495](file://ui/src/session/service.ts#L201-L495)
- [scopes.test.ts:60-96](file://ui/src/session/scopes.test.ts#L60-L96)

### 典型读取生效设置的流程

以下流程说明一个会话如何拿到最终可用的比较设置。实际实现位于 `service.ts` 的 `resolveSessionEffective` 与 `scopes.ts` 的 `resolveEffective`。

```mermaid
sequenceDiagram
    participant View as "会话视图"
    participant Svc as "SessionService"
    participant Sc as "scopes.ts"
    participant Doc as "内存文档"

    View->>Svc: getGlobalSettings()
    Svc->>Doc: this.globalSettings.settings
    Svc-->>View: 全局设置

    View->>Svc: getKindDefaults(kind)
    Svc->>Doc: this.kindDefaults.kinds[kind]
    Svc-->>View: 该类默认设置

    View->>Svc: getSession(sessionId)
    Svc->>Doc: this.sessionsDoc.sessions
    Svc-->>View: SessionNode.overrides

    View->>Svc: resolveSessionEffective(kind, session.overrides)
    Svc->>Sc: resolveEffective({ global, kind, session })
    Sc->>Sc: 按 LAYER_ORDER 逐层合并
    Sc-->>Svc: values 与 origin
    Svc-->>View: 生效设置及继承来源
```

**图表来源**
- [service.ts:304-341](file://ui/src/session/service.ts#L304-L341)
- [scopes.ts:54-70](file://ui/src/session/scopes.ts#L54-L70)

### 新增 session-scoped 设置字段的全链路示例

假设要为“比较差异颜色阈值”新增一个会话级选项，建议按以下步骤贯穿四层：

1. 在 UI 设置表单中确定分组名，例如 `compare`。
2. 确认该分组已在 `SettingsTree` 中被消费，确保 `mergeTrees` 与 `applyPatchToLayer` 能正常处理。
3. 通过 `SessionService.writeOverride('session', kind, sessionId, { compare: { 新键: 值 } })` 写入。
4. 不要直接把整个 `compare` 分组赋给 `s.overrides`，否则会导致其他键丢失。应依赖 `applyPatchToLayer` 的同组合并行为。
5. 如需在别处读取，使用 `resolveSessionEffective(kind, session.overrides).values`，而不是直接拼合 JSON。
6. 如果需要取消该覆盖，写入 `{ compare: { 新键: undefined } }`，`applyPatchToLayer` 会将其从该层移除。
7. 如果该字段应在某类会话初始时就存在，则在 `session-defaults.json` 的 `kinds[kind][组名]` 中补充；若希望影响所有会话，则放入 `settings.json`。

注意：`session-defaults.json` 中的 `kinds` 键必须是已知 `SessionKind`。解析器对未知键执行过滤，因此新增会话类型若忘记添加默认映射，不会导致文档加载失败，但也会静默得不到默认值——这正好解释了本章常见问题第 2 条。

**章节来源**
- [service.ts:343-396](file://ui/src/session/service.ts#L343-L396)
- [scopes.ts:72-100](file://ui/src/session/scopes.ts#L72-L100)
- [model.ts:288-303](file://ui/src/session/model.ts#L288-L303)
- [model.test.ts:141-149](file://ui/src/session/model.test.ts#L141-L149)

## 依赖关系分析

```mermaid
classDiagram
    class SessionNode {
        +string id
        +SessionKind kind
        +string name
        +boolean locked
        +string createdAt
        +string updatedAt
        +SessionSpecs specs
        +SettingsTree overrides
        +SessionState state
        +string folderId
    }

    class SessionFolder {
        +string id
        +string name
        +string[] children
    }

    class SessionsDoc {
        +number version
        +SessionFolder[] folders
        +string[] rootFolderIds
        +SessionNode[] sessions
    }

    class KindDefaultsDoc {
        +number version
        +SettingsTree kinds
    }

    class GlobalSettingsDoc {
        +number version
        +SettingsTree settings
    }

    class StateDoc {
        +number version
        +MRU mru
        +object ui
    }

    class SettingsScope {
        <<type>>
    }

    class SettingsTree {
        <<type>>
    }

    class SessionKind {
        <<type>>
    }

    SessionsDoc --> SessionFolder : "包含"
    SessionsDoc --> SessionNode : "包含"
    SessionFolder --> SessionFolder : "children 引用同级 id"
    SessionNode --> SessionSpecs : "持有 specs"
    SessionNode --> SettingsTree : "覆盖层"
    SessionNode --> SessionState : "实例状态"
    KindDefaultsDoc --> SettingsTree : "每类默认"
    GlobalSettingsDoc --> SettingsTree : "全局默认"
    StateDoc --> SettingsTree : "MRU 与 UI 扩展"
```

**图表来源**
- [model.ts:69-180](file://ui/src/session/model.ts#L69-L180)

### 模块间耦合关系

- `scopes.ts` 仅依赖 `model.ts` 中的类型。
- `storage.ts` 仅依赖 `model.ts` 的 `ParseError`，不反向依赖 `scopes.ts`。
- `service.ts` 同时依赖模型、作用域工具、持久化协议与后端适配器，是整个会话层的装配中心。
- `storageAdapter.ts` 是唯一接触 Tauri IPC 的部分，对测试层通过 `MemoryFileStore` 暴露 `applyPlan` 和 `peek`。

`Scope` 的显示名称、层顺序与作用域→层映射集中在 `scopes.ts`，使得新增作用域只需改动一处，`SCOPE_LABELS`、`LAYER_ORDER`、`scopeToLayer` 和 `availableScopes` 即可协同变化。回归测试已经覆盖了这四项一致性。

**章节来源**
- [scopes.ts:1-119](file://ui/src/session/scopes.ts#L1-L119)
- [service.ts:1-79](file://ui/src/session/service.ts#L1-L79)
- [storageAdapter.ts:1-25](file://ui/src/session/storageAdapter.ts#L1-L25)
- [scopes.test.ts:1-96](file://ui/src/session/scopes.test.ts#L1-L96)

## 性能考虑

会话层不是热路径，但对它的高频调用仍值得注意以下几点。

1. **解析复杂度**。`parseSessionsDoc` 需要对 `folders`、`sessions` 遍历一次，并用 `Set` 收集 id 与 `held` 集合做归属检测。设文件夹数为 F、会话数为 S，则为 O(F + S)；根推导阶段的嵌套判断理论上可达 O(F·S)，但在常规会话规模下开销有限。若会话树超过数千级别，应考虑先把 `folders` 建为 id 到节点的字典。
2. **序列化代价**。`serializeDoc` 每次保存都会对整个文档执行深 JSON 化。`sessions.json` 若持续累积大型 `state.expanded` 数组，可能显著增加磁盘 IO；视图应避免缓存过长的展开列表。
3. **读取端合并成本**。`resolveEffective` 对每层做浅拷贝，时间复杂度和输出树中键的数量成线性关系。它不应被放在高频滚动或动画循环中。
4. **MRU 插入成本**。`pushMru` 对每条路径做一次过滤，时间为 O(n)；`max` 通常为 `10`，因此实际非常轻。
5. **事件广播粒度**。`SessionService.emit()` 会调用全部订阅者。如果为每个会话状态变更都触发全局重组，UI 层应做好自身 diff 保护。目前只有少数写方法触发 emit，避免了无差别轮询。
6. **二进制资产**。`BinaryFileStore` 只在演示数据写入场景使用，不在会话设置路径上。

[本节为通用指导，不直接分析具体文件]

## 故障排查指南

### 覆盖层丢失导致设置不生效

**症状**：用户在界面中保存了一项设置，重启后回到默认值；或在某个会话里看不到另一个会话已有的设置。

**可能原因**：

| 原因 | 定位方法 | 修复方向 |
| --- | --- | --- |
| 未走 `applyPatchToLayer`，直接覆盖了整个分组 | 审查对 `s.overrides` 或 `this.kindDefaults.kinds[kind]` 的直接赋值语句 | 改为补丁合并 |
| 选择了 `parent-pair` / `parent-kind` 却未传入父会话上下文 | 调用 `writeOverride` 后立刻抛出 | 由调用方取得父会话 id 后向父会话写 `overrides` |
| 会话已锁定 | 抛出 `LockedSessionError` | 先解锁 |
| 作用域选成了 `kind` 或 `global` | 查看写入后对应的 `session-defaults.json` 或 `settings.json` | 确认保存目标与界面选择一致 |
| 组名与设置对话框分页不一致 | 对比 `SettingsTree` 中的键与页面 schema | 保持单一来源 |

**章节来源**
- [service.ts:343-396](file://ui/src/session/service.ts#L343-L396)
- [scopes.ts:72-100](file://ui/src/session/scopes.ts#L72-L100)
- [model.ts:78-99](file://ui/src/session/model.ts#L78-L99)

### session-defaults.json 与全局设置的分组名冲突

**症状**：某类会话的默认值没有覆盖全局默认。

**可能原因**：

1. `session-defaults.json` 中使用了未知 `SessionKind`，`parseKindDefaultsDoc` 对该键执行过滤，导致 `doc.kinds[k]` 为 `undefined`。
2. 默认设置只写了新分组，但读取路径期望的是另一分组名。
3. 两个文件都定义了同一分组时，`global` 先参与合并，`kind` 再覆盖同名键；若期望结果是 `kind` 获胜，则需要确认作用域顺序没有被自定义层打乱。

**建议**：始终以 `SESSION_KINDS` 与 `KIND_META` 为唯一来源，新增会话类型时同时补齐默认映射和主页元信息，避免在业务层散落散落的类型字面量。

**章节来源**
- [model.ts:305-318](file://ui/src/session/model.ts#L305-L318)
- [model.test.ts:141-149](file://ui/src/session/model.test.ts#L141-L149)

### MRU 超限未 trim

**症状**：最近路径不断增多，下拉菜单超出合理长度。

**排查要点**：

- 所有新增路径都必须经过 `normalizePathInput`，再由 `pushMru(list, item, max)` 处理。
- 直接从 `this.stateDoc.mru.sessions` 或 `paths[kind].left` 进行 `unshift` 或 `splice` 都会绕过截断。
- `parseStateDoc` 的 `max` 回退为 `10`；如果历史文件中的 `max` 是 `0`、负数或非数字，会以 `10` 替代，而非原样写入。
- 删除会话时只从 `mru.sessions` 清除了 id；若视图还自己维护了其它 MRU 副本，需一并清理。

**章节来源**
- [storage.ts:104-114](file://ui/src/session/storage.ts#L104-L114)
- [service.ts:327-342](file://ui/src/session/service.ts#L327-L342)
- [model.ts:150-170](file://ui/src/session/model.ts#L150-L170)
- [storage.test.ts:98-109](file://ui/src/session/storage.test.ts#L98-L109)

### 主文件损坏但数据还能救回

**症状**：首次启动弹出“已从备份恢复”。

**行为说明**：`recoverWithBackup` 发现主文件无法解析后会尝试解析 `.bak`；成功时把 `source` 设为 `backup`、附带 `primaryError`，并在 `SessionService.init` 结束后立即用 `.bak` 的内容重新写回主文件。下次启动即变为 `primary` 分支。

若主、备都无法解析，则返回 `source = 'lost'`，此时 `InitReport.lost` 中包含 `file`、`primaryError` 与可选的 `backupError`。UI 应当提示用户备份也损坏，并建议重新打开最近会话或使用外部备份。

**章节来源**
- [storage.ts:67-102](file://ui/src/session/storage.ts#L67-L102)
- [service.ts:80-199](file://ui/src/session/service.ts#L80-L199)
- [storage.test.ts:45-96](file://ui/src/session/storage.test.ts#L45-L96)

## 结论

会话层把“领域模型”“作用域覆盖”“持久化恢复”三者清晰分离：

- `model.ts` 负责数据契约与最严格的容错解析；
- `scopes.ts` 专注读取端的多层覆盖计算与作用域元数据；
- `storage.ts` 负责原子写计划、备份回滚与 MRU 基本操作；
- `storageAdapter.ts` 隐藏 Tauri、浏览器与内存后端的差异；
- `service.ts` 聚合上述能力，提供带事件通知的会话服务 API。

这套设计对普通用户的最大收益是设置可按会话、按类型、按全局灵活分层，而磁盘空间不被重复的全量设置撑满。对开发者的主要风险集中在三点：覆盖层写入路径容易越界、默认映射与会话类型易滞后于 `SESSION_KINDS`，以及手写修改 JSON 后可能破坏 `children` id 前缀约定。当前测试覆盖了解析回环、作用域优先级、备份恢复与 MRU 截断，新增涉及这四处的变动时应优先补充对应用例。

[本节为总结，不直接分析具体文件]