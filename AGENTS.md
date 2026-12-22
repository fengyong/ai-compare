# AGENTS.md —— ai-compare 开发与交付硬约束

> 本文件是给后续所有 AI 助手/协作者的工作契约。以下规则均来自真实事故复盘（含 2026-12-22 多轮 review 与远端 CI 失败教训），不是风格建议。
> **只修改当前工作区，不要改 `.qoder/worktrees/` 下的副本；未经用户明确要求不要 `git commit` / `git push`；提交前必读下文「交付前对账」。**

## 一、四条最高优先级硬规则（违反任何一条都直接产生过 P0/S1 缺陷）

### 1. 批量改代码禁止“裸 `.replace()`”
- 用脚本改文件时，每一次替换必须有命中断言（如 Python `assert old in s` 或校验替换前后差异非空），且每次调用单独保证落盘后再改下一个文件。
- 严禁让“脚本中途 assert 失败 / 字符串没匹配静默跳过”掩盖“代码根本没改”。写完后不要只看 `git status` 文件清单就以为改了——**要看 `git diff` 里的具体行**。

### 2. commit message ↔ diff 双向对账（推送前必做）
- 提交说明里**每写一条修复声明**，当场指到 `git diff` 中对应的实现代码行，以及**一条“如果没实现这条修复就会失败”的新测试或实测证据**。
- 绝不允许按“计划清单”写提交说明后再发现代码没写（2026-12-22 曾因 2 条计划项未落代码却进了 commit message，被迫追加补丁提交）。
- 推送后仍做一次最终 diff 自检；若发现漏项，如实追加说明并立即补修，不要掩盖。

### 3. 调任何已有接口前，先读被调函数的实现（不许只看名字/签名）
接线前必须确认三件事：**参数坐标系/路径语义、失败返回形态、内部副作用**。

| 函数/接口 | 已证实的真实契约（调用错就出事） |
|---|---|
| `AlignedPane.cursorPos().line` | 返回**对齐后 CM 文档行号**（含插入/删除产生的空白占位行），**不是原始文件行号**；要映射 `derived.rows[row].leftLine/rightLine` 或按 `row.sectionId` 定位 section。引擎 `alignAnchors`/`isolate` 与 `Section.left/right.start` 全是**原始行号**（0 起）。 |
| `idempotentOpen`（`openTableIdempotent` 等） | 首次 `open` 若引擎返回 `411 SESSION_EXISTS`，会执行 `closeSession` 再重开。重挂载传默认 `options: null` 会把会话已有选项**重置为默认**。持久选项存到 `tab.table.options` 并在重挂时沿用。 |
| `SideInfo` 的 `attribute` / `uid` / `gid` | **仅在比较判据 `compare_attributes` / `unix_meta` 开启时由扫描填充**。报告或 UI 要显示这些字段时不能默认它们存在——需用 `ai_dir::enrich_side_info` / `enrich_dir_rows_meta` 按需 `vfs.stat` 补齐。 |
| `DirModel::unalign` / `rejudge_solo` | `unalign` 只对 `merge_pair` 的手动配对拆分；普通配对/孤立行走非配对分支时严禁误调 `rejudge_solo`（它对 `(Some,Some)` 硬编码判 `Same`，不做内容比较）。 |
| `parseStateDoc`（`ui/src/session/model.ts`） | `state.json` 解析若按白名单重建 `ui` 会丢扩展键（曾把 `openWorkspace` 丢掉导致工作区恢复 100% 失效）。新增 `ui` 持久化键必须走真实 `serializeDoc → parseStateDoc` 往返测试，并保留未知键。 |
| `Session::Dir`（`ai-engine`） | 会话数据可能是 `data.model`（P2 模型）也可能是 `data.scan`（同步扫描）；`dir/align` 要求 P2 模型已启用（`lazyScan`/过滤/平铺/手动对齐任一开启）。测试别硬 unwrap `d.model`。 |

### 4. 新增/修改任何安全守卫，必填“四格自检表”并写进测试
改守卫前逐项回答并给出对应测试，不许只测标准合法值：

1. **取值矩阵**：`Some(yes)` / `Some(no)` / 大小写变体 / `true` / 数字 / 空串 / `None`（省略）/ 重复参数（如 `recyclebin=yes recyclebin=no`）各走哪条路径？
2. **解析兜底**：解析器遇到未知 token、拼错键名、分隔符不符时，**会不会静默忽略并落到最危险默认行为（如永久删除）**？——未知参数必须报错，危险默认绝不可因解析失败而触发。
3. **调用方信号**：拒绝后调用方看到什么？退出码是不是非零？后续命令还会不会继续执行？UI 状态是“真实成功”还是只改了本地 state？
   - 本仓库现行约定：普通脚本 `Runtime` 错误遵守 `option stop-on-error`；**安全拒绝**统一用 `ScriptError::SafetyRefusal`（立即中止、返回 `EXIT_ERROR`=2）；顶层语法错误由全量语法预检在执行任何命令前返回 106。
4. **所有入口同步**：功能/修复是否覆盖了**全部入口**（引擎 RPC / `cli/aic` CLI / 脚本 `script.rs` / UI 直接路径）？优先把公共逻辑下沉到共享函数（如 `ai_dir::enrich_side_info`），不要复制粘贴两份（已发生过只修引擎漏 CLI 的 L-2）。

## 二、测试与声明校准规则

- **关键链路必须有“不打 mock 穿过边界”的测试**：纯函数模型测试只能辅助，不能替代跨边界验证。
  - 持久化 → 走 `serializeDoc → parseStateDoc`；
  - 快照格式 → 写盘后从磁盘读回、挂载并做内容/CRC 比较（含相对路径写入与非标扩展名）；
  - 坐标映射 → 用真实 `buildAlignedDocs` 构造含占位行的错位场景；
  - 外部输入转换 → 用真实上游函数输出（如 `buildSyncPlanRows`）喂下游，不手造理想对象。
- **禁止不可能失败/恒过断言**：不许用不往 store 写东西的 no-op `vi.fn()` 去断言“成功打开 N 个”；断言数量/存在性要落到真实 store 数据或真实 DOM/CSV 单元格值。CSV/报告断言按**列下标精确比对单元格**（不许 `contains("0")`，CI 上 `uid=0` 会恒过）。
- **新枚举/新分支必须配核心行为测试**：例如 `LineAlignAlgo::None` 加了枚举就必须测“两个相同文件比较后全 Equal”，不能只改 match 分支过编译。
- **修代码前先查 `docs/` 的 ADR / SRS 约定**：
  - 快照自有格式是 **`.aicss`（zstd 压缩 JSON 行流，头含 `base/created/options`）**，见 `docs/03` ADR C4；`.bcss` 是 BC 专有二进制，**绝不拿自有格式伪装写 `.bcss`**。
  - 脚本参数分隔符以 SRS 原文为准（如 `recyclebin=(yes|no)` 用 `=`），不要自行扩展未记载语法却又在报错里写另一套。
  - 故意改变脚本/CLI 行为（含安全收紧）时，同步更新 `docs/01-需求规格说明书.md` 对应条款并在提交说明披露行为变更，不留文档漂移。
- **本地打包/测试 macOS 环境**：命令前加 `source "$HOME/.cargo/env"`；`PATH` 需含 `/opt/homebrew/bin`（`pnpm`/`node` 在 homebrew）。
- Rust 测试注意：`script.rs` 的 `ScriptError` **没有实现 `Debug`**，测试里对它不能直接 `.unwrap()`/`.expect()`（会报 E0277），用 `.unwrap_or_else(|_| panic!("..."))` 或断言 `.is_err()`。

## 三、协议与前后端联动检查点

- 改 `engine/ai-protocol/src/types.rs` 后：
  1. 跑 `cargo test -p ai-protocol --offline -- --ignored regenerate_ui_bindings` 重新生成 `ui/src/protocol/generated/`；
  2. 跑 `cargo test -p ai-protocol --offline`（含 ts-rs 形状与 golden 漂移测试）；
  3. 跑 `cd ui && npx tsc -b`。
- `ts-rs` 12 序列化/TS 一致性规则：
  - `Option<T>` + `skip_serializing_if` 必须同时加 `#[cfg_attr(feature = "ts", ts(optional))]`；
  - 非 `Option` 零值省略（如 `bool`）用 `#[serde(default, skip_serializing_if = "std::ops::Not::not")]`，**不加** `ts(optional)`；
  - `i64` 线上是 JSON number，加 `ts(type = "number")` 与 TS `number` 对齐。
- 菜单/命令单一事实源（有测试强制校验）：
  - `ui/src-tauri/src/native_menu.rs` 里每个 `item(app, ..., "<id>", ...)` 必须在前端 `commandRegistry` 注册且 `when` 一致；
  - 前端新注册的每条命令必须有原生菜单入口（`commandBehavior.test.ts` 覆盖检查，或在测试 `equivalent` 集合明确等价理由）；
  - 改 `Tab['kind']` 联合类型后必须全局同步穷举映射（`LAYOUTS_BY_KIND`、`tabKinds` 数组、`sessionKindOfTab` 等）并跑全量 `tsc -b` 与 `commandBehavior.test.ts`。

## 四、交付前门禁（与 `.github/workflows/ci.yml` 完全一致，不能只跑自己挑的几项）

修改代码后、声明完成前，本地必须跑齐（离线可加 `--offline`，但 CI 参数 `--locked` 必须一并带上）：

```bash
source "$HOME/.cargo/env"
# 1. CLI 二进制必须显式预构建：集成测试会直接执行 target/debug/aic/aicc，cargo test 不保证链接普通 bin
cargo build --locked --offline -p aic
cargo build --locked --offline -p ai-engine   # e2e:engine 与 verify:demo 用最新引擎二进制
cargo test --locked --offline --workspace
cargo clippy --locked --offline --workspace --all-targets -- -D warnings
cargo test --locked --offline -p ai-protocol --features ts generated_bindings_match_ui
cargo fmt --all -- --check

# 2. Tauri 是独立 workspace，必须单独测/查格式（在 ui/src-tauri 下执行）
cd ui/src-tauri
cargo test --locked --offline
cargo clippy --locked --offline --all-targets -- -D warnings
cargo fmt --all -- --check
cd ../..

# 3. 前端全量检查：含全量 format:check（历史 P0：只 prettier 自己改的文件漏了存量格式漂移导致 CI 红）
cd ui
pnpm format:check
pnpm lint
pnpm test
pnpm build
pnpm e2e:engine
pnpm verify:demo
```

- 改了 `Cargo.toml` 依赖后确认 `Cargo.lock` 已同步提交，`--locked` 不能报 lock 过期；有条件再跑 `cargo deny check`。
- `prettier`：只格式化本次改动的非生成文件（排除 `ui/src/protocol/generated/`），但**交付门禁 `pnpm format:check` 必须全量绿**。若动了存量未格式化文件导致超出本次 scope，如实说明。
- 推送后用 `gh run watch <run_id> --exit-status` 盯远端 CI 四个 job 全绿，不把“本地绿”说成“CI 绿”。
