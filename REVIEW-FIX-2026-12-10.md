# Review 修复战报与剩余计划（2026-12-10）

来源：2026-12-09/10 对近两日 14 个代码提交（`ec21f85..87118ba` 等）的深度 review。
原则：一切对齐 Beyond Compare（[[bc-parity-first-principle]]），个性化后置。
本文记录：**已修复并入库的部分**（含验证方式）、**尚未完成的清单**（含具体改法与验收标准）。

---

## 一、已修复并已提交（7 个提交，均已 push）

| 提交 | 内容 | 对应 review 发现 |
|---|---|---|
| `74308e6` | 孤立项空侧改为「路径上确实没有文件」才按空内容处理 | B2 |
| `d0578ee` | 目录比较内容按序去重，同一文件不被比较两遍 | B3 |
| `01ba8ea` | 选中范围索引（O(k·n)→O(n+k·depth)）、扫描取消状态、隐藏项开关 | A1/A3/A4/A5 |
| `44a9c41` | 系统图标缓存按代数失效，文件被复制/替换后重取缩略图 | E-UI |
| `bf7027d` | 父目录会话换句柄时同步重绑文本子会话（`parentFolderSessionId`） | A2 |
| `693ed30` | native_menu 类型别名与 Default 派生收敛 | E-壳（顺手项） |
| `a83fdbe` | 修掉两个时间敏感的 flaky 用例 | 门禁 |
| （更早）`29f70a7` | 32×32 系统图标、异步化、ImageIO 缩略图（EXIF/HEIC） | E-壳（另一会话） |

### 修复内容与验证方式

**E 组（系统图标，macOS Finder 同款）**
- 图标缓存失效：`systemIcon.ts` 引入**缓存代数**（generation）——失效时未发出的请求以
  null 应答（等待方不会永远挂在回退态）、在途批次回来不写回缓存、已挂载行图标经
  `useSyncExternalStore` 收到通知按新代数重取；`SystemRowIcon` 把图标与「取它时的路径」
  绑定，路径变化不残留上一个路径的图标。
- 接线：视图挂载（前台切换后文件可能被别处改过）与 `doExecute` 成功后调
  `clearSystemIconCache()`。
- 验证：`systemIcon.test.ts` 8 例（合批/并发去重/失败记缓存/失效应答 null/过时结果不写回）、
  `rowIcons.dom.test.tsx` 9 例（首帧命中不闪回退态/失效重取/路径变化不残留）。
  **变异验证**：换回旧实现 8 例全挂。

**A 组（目录比较视图）**
- A1 隐藏项开关：`onIncludeHiddenChange` 同步写回 `pickState`；`onStart(method, includeHidden)`
  由对话框按**它当前的值**传出（此前读打开对话框那一刻的闭包旧值，勾了不生效）。
- A2 重新比较断链：`rebindTabSession` 除视图句柄外同步改指子会话的 `parentFolderSessionId`；
  `restartFolderCompare`/`retargetFolderSide`/`retargetFolderSides`/`rebindSession` 全走它；
  `navigateDiffFile` 额外以父标签**当前**句柄兜底（父链接万一没跟上也不去空缓存里找）。
  空旧句柄不重绑。
- A3 扫描中禁比较内容（行表只有已扫到的部分，直接比较会静默漏项）：`scanState==='running'`
  时提示 `contentCompareScanning` 不开对话框；零可比目标时不再发空 ids（引擎空 ids 语义
  = 比较全部，会放大范围），提示 `contentCompareNoComparable`。
- A4 O(k·n)→索引：`contentCompare.ts` 新增 `SelectedDirs`（选中目录两侧真实路径入 Set，
  每行沿自己的路径向上查 O(深度)）+ `underAny`；`compareTargetIdsWithOptions` 输出按行序
  去重；`compareSideSummary` 的 `scopeRows` 同步受益。
  实测（scratch 基准，全选）：5 万行旧 6.06s→新 1.6ms；6 万行旧 12.88s→新 2.5ms。
  验证：`contentCompare.test.ts` 25 例，含 **300 轮随机树对照旧口径**（含隐藏项/单侧/
  异名对齐/无真实路径行）。
- A5 日志与状态栏：`DirRowCache.scanCancelled`（cancelled 归 completed 但单独记）；
  取消的扫描记「已取消比较（已扫描 N 个项目）」而不是「成功比较 N 个项目」；状态栏
  显示「扫描已取消」；切回标签重挂视图不再补记「成功比较 … 在 0.00 秒内完成」
  （`isOpened()` + `openedHereRef`）；「停止」按钮仅扫描进行中可点（`FolderToolbar.scanning`）。
- 验证：`FolderCompareView.dom.test.tsx` 17 例（新增 7 条回归）。
  **变异验证**：逐处回退旧逻辑，7 条回归全挂、原有 10 条不受影响。
  另：`dirRowCache.test.ts` +4、`pathBarActions.test.ts` +3、`diffFileNavFlow.test.ts` +2、
  `sessionLifecycle.test.ts` +3，同样做了两处变异验证（去掉父链接改指→5 挂；遍历改回旧
  句柄→1 挂）。

**B 组（引擎，部分）**
- B2 空侧：`read_bytes_opt`/`read_text_or_empty`/`read_decoded_or_empty` 改为「先读盘，
  路径上确实没有文件（NotFound/NotAFile）且带空侧标记才按空内容」；有文件照常读——
  孤立项另一侧后来被复制/保存出真实文件后，沿用旧 emptySide 重开也不会把已存在的文件
  当空白。图片：`diff_bytes_with_empty_side(Option<&[u8]>, Option<&[u8]>)` 取代
  `diff_bytes_or_empty`（零字节判断改为 None 判断）——存在侧的 0 字节/损坏文件仍是解码
  错误，不再被伪装成空白画布。
  验证：`picture.rs` 新增 2 个核心测试（缺失侧=0×0 画布全差异；存在侧空文件/损坏是错误）。
- B3 去重：`ai-dir/src/session.rs compare_content` 展开目录后 `sort_unstable() + dedup()`
  （同时选中目录与子目录时同一文件只比较一次、结果不重复）。
- E-壳：`file_icon.rs` EXIF 方向回归测试（竖拍 JPEG Orientation=6 → 16×32 肖像缩略图）、
  clippy/fmt 清零；`native_menu.rs` `MenuItems` 类型别名、`MenuProfile` Default 派生。

---

## 二、尚未完成（按优先级）

### B 组残留（引擎测试侧；代码已提交但覆盖不足）

1. **depth「键缺失」测试真正覆盖（B1）**
   - 现状：`handlers.rs` `dir_open_without_depth_scans_recursively`（~L4420）经
     `open_cc(..., json!({"depth": null, "lazyScan": true}))` 打开——**显式给了 `depth: null`**，
     而 `dir_open` 的判据是 `params.get("depth").is_some()`（~L279）。显式 null 与「键缺失」
     走的不是同一分支：把 `if !depth_explicit { params.depth = None; }` 改掉，此测试仍绿
     （已用变异证明）。
   - 改法：`open_cc` 加一个变体（或参数）允许**完全不带 depth 键**发 `dir/open`；新测试
     用它打开（`lazyScan: true`），断言 delta 出现深层文件（`sub/deep/a.txt`）。
   - 验收：把 ~L281 的 `if !depth_explicit` 置为恒 false（变异）→ 新测试必须挂。
2. **compare_content 去重回归测试（B3）**
   - 现状：`d0578ee` 的 `files.dedup()` 没有专门测试。
   - 改法：在 `handlers.rs` compare_content 测试组（`compare_content_with_directory_id_recurses_into_descendants`
     ~L4372 旁）新增：树 `sub/deep/{a,b}.txt` + `sub` 是目录，`ids: ["sub", "sub/deep"]`
     （父目录与其子目录同时选中），断言 results 恰好 2 条、无重复 id。
   - 验收：去掉 `files.dedup()`（变异）→ 新测试必须挂。
3. **emptySide + 路径上实际有文件的 handler 级测试（B2 补强）**
   - 现状：核心层已有 `present_side_empty_or_corrupt_file_is_a_decode_error`；handler 层
     （`orphan_file_opens_against_empty_side_in_all_file_views` ~L6507）只测「路径不存在」。
   - 改法：补一例：`emptySide: "right"` 但右侧路径**存在且非空**（文本即可）→ 断言按真实
     内容比较（rightLineCount 为实际行数，而非 0）。
   - 验收：把 `read_text_or_empty` 改回「empty 即返回空」（变异）→ 新测试必须挂。
4. **引擎全套门禁在 HEAD 上重跑**：`cargo test --workspace`、
   `cargo clippy --workspace --all-targets`（repo 根，rsproxy 镜像 + `--offline`）。
   `a83fdbe` 只声明修 flaky，未确认全量绿。

### C 组（原生菜单，未动）

5. **主页不该有「文件」菜单（C1）**
   - 现状：`ui/src/shell/AppShell.tsx:143`
     `const profile = ctx.activeTabKind === 'folder' ? 'folder' : 'text';`
     home 标签落到 text profile → 显示带置灰项的原生「文件」菜单；BC 的非比较上下文
     （主页）没有「文件」菜单。`MenuProfile` 的 `folder` 档即「无『文件』菜单」档
     （目录比较与主页）。
   - 改法：`const profile: MenuProfile = ctx.activeTabKind === 'text' ? 'text' : 'folder';`
     （只有文本比较上下文给「文件」菜单；home/folder/其他都归 folder 档）。
   - 验收：`native_menu` 既有 profile 测试补 home 用例；手动在主页看菜单栏无「文件」。
6. **菜单顺序测试覆盖 MenuBuilder 链（C2）**
   - 现状：`ui/src-tauri` 的菜单测试只断言各 `SubmenuBuilder` 的构造顺序，未断言
     `MenuBuilder`（顶部菜单条）`.item(&xxx)` 的追加顺序。
   - 改法：把 `build_native_menu` 的顶部链重构为可枚举的有序步骤（或抽 `fn menu_order()`
     返回 id 序列），测试断言该序列（ai-compare/会话/操作/编辑/视图/搜索/窗口/帮助…按
     `native_menu.rs` 实际链）。
   - 验收：交换两个 `.item()` 追加顺序（变异）→ 测试挂。

### D 组（语法高亮兜底，未动；文件 `ui/src/views/text-compare/grammarLang.ts` / `syntaxExt.ts`）

7. **自定义格式 grammar 被 EXT_MAP 语言包遮蔽**：`app.conf`（自定义格式关联 .conf）
   命中 INI 语言包——`resolveLangId`/`resolveSyntax` 的优先级应为：**自定义格式（用户配置）
   > FORMAT_LANG 内建名 > EXT_MAP 扩展名**。修 `syntaxExt.ts` 的查找顺序 + 测试
   （`app.conf` + 自定义格式在前 → 用自定义 grammar）。
8. **`text` 正则未锚定**：前缀被吞（"abc 123" 整串落进 number token [0,7]）。给正则加
   `\b`（或 `(?![\w])` 左边界）+ 测试。
9. **`list` 缺左词边界**："untrue" 命中 keyword [2,6]。加左边界断言 + 测试。
10. **`column` 规则两处**：`from` 按 0-based 处理（第 1 列被丢，应 1-based）；
    `to` 不参与循环终止（`stream.column()` 是 token 起点列且被缓存，span [1,6] 覆盖了
    1..3 之外的内容）。改为：起点 ≥ from-1，且 token 起点 ≥ to 时终止返回 null + 测试
    （scratch 已复现，见 /tmp/ai-compare-review/main/t/syntax.test.ts）。
11. **`rowTitle` 行计数跳过空行**：`blankLine` 回调不计数，第 3 行的 TITLE 被当成第 2 行。
    `StreamLanguage` 的 `blankLine` 回调里也要推进行号 + 测试。

### 门禁收尾（全部改完后跑）

12. **prettier --write**（本轮 5 个文件有格式漂移，基线干净，直接写）：
    `ui/src/views/folder-compare/{rowIcons.tsx,FolderCompareView.tsx,contentCompare.ts,FolderCompareView.dom.test.tsx}`、
    `ui/src/shell/sliceWindowsTabs.ts`。
    然后 `npx tsc -b`、`npx eslint .`、`npx vitest run`（UI 根目录）。
13. **壳 crate**：`ui/src-tauri` 下 `cargo test`、`cargo clippy --all-targets`、
    `cargo fmt --check`（file_icon.rs / native_menu.rs 本轮动过；`693ed30` 提交后未确认）。
14. **引擎**：见第 4 条。

---

## 三、注意事项

- **并发会话**：另有会话在同仓工作并负责提交/推送（本轮我的未提交改动就是被并入
  `74308e6`~`a83fdbe` 推走的）。动手前先 `git pull` + 重读目标文件；不要主动 commit/push，
  改完留给用户/其他会话收口。
- **本机 BC 已卸载**：`/Applications/Beyond Compare.app` 已不存在（此前作为一手资料的
  234 篇中文帮助文档随之消失）。BC 语义问题改用 `guide/`、`docs/` 内既有调研记录。
- **测试基线**：UI vitest 上轮全量 1084/0；引擎 1170/0（本轮改动前）。新增回归后应保持
  全绿，且关键修复按上文验收标准做变异验证（本项目惯例：vitest 全绿 ≠ 类型安全，
  golden/replay 须重固化——见 ts-rs 纪律记忆）。
- **scratch 资产**：`/tmp/ai-compare-review/main/`（notes.md 全部发现、diffs/、变异脚本、
  vitest 复现壳）。D10 的 column/rowTitle 复现测试在 `t/syntax.test.ts`，可直接搬进
  `syntaxExt.test.ts`。

---

## 四、完成记录（2026-12-10 第二轮，未提交，在工作区）

第二节 14 条全部完成。改动未提交（并发会话负责收口），全部落在工作区。

**B 组残留（引擎）**
- B1：`open_cc` 抽出 `send_dir_open_and_start_pump` 样板，新增 `open_cc_depth_absent`
  （请求完全不带 depth 键）；新测试 `dir_open_depth_key_absent_scans_recursively`。
  变异验证：把「键缺失→清洗 depth」逻辑改坏 → 新测试挂，显式 `null` 的旧测试不受影响。
- B2：新测试 `empty_side_with_existing_file_compares_real_content`（emptySide=right 但
  右侧文件真实存在 → 按真实内容 3 行打开）。变异验证：`read_decoded_or_empty` 退回
  「带标记即读空」→ 新测试挂，orphan（路径真缺失）用例不受影响。
- B3：新测试 `compare_content_dedupes_dir_and_descendant_overlap`（同时选中
  `sub` 与 `sub/deep` → 恰好 2 条结果）。变异验证：去掉 `files.dedup()` →
  同一文件出现两条，测试挂。
- 引擎门禁：`cargo test --workspace` **1175/0**（原 1170 + 新增 5）、
  `cargo clippy --workspace --all-targets` 0 警告、rustfmt 干净
  （`tests/protocol_conformance/protocol_test.rs:30` 有一处 HEAD 既有的 fmt 漂移，非本轮，未动）。

**C 组**
- C1：新增 `ui/src/shell/menuProfile.ts` 的 `menuProfileForTabKind`（text/edit → text
  档案，其余含 home → folder 档案；与 `file.save` 的 when 门控同口径）；
  `AppShell.tsx` 改用之。4 例测试（主页/目录/图片等/null）。
- C2：`native_menu.rs` 顶部菜单条改为按 `top_menu_order(profile)` 装配（顺序的单一
  事实源），3 例测试。变异验证：交换「会话/操作」两项 → `top_menu_order_matches_bc5` 挂。
- 壳 crate 门禁：`cargo test` **42/0**、clippy 0 警告、`cargo fmt --check` 干净。

**D 组（grammar 兜底 5 处）**
- (a) `langDetect.ts resolveLangId`：命中的**用户自定义**格式带 grammar 且无专属语言包
  → 停在 null（走 grammar），不落扩展名语言包；内置格式豁免（`builtin-jsts` 刻意按
  扩展名分语言，兜底是它的设计路径）。
- (b) `text` 正则项：必须命中在当前位置（`m.index !== 0` 即不命中）——此前 "abc 123"
  整段吞进数字 token。
- (c) `list` 关键词：左右双向词边界——此前 "untrue" 命中下标 2..6 的 "true"。
- (d) `column`：1 起闭区间折成 0 起判（`col < from-1 || col >= to` 即不命中），终点按
  `to - col` 算死（`stream.column()` 是 token 起点的缓存列，循环内判 `<= to` 永不生效）；
  零宽命中返回 false（防 StreamLanguage 报错）。
- (e) `rowTitle`：StreamLanguage 补 `blankLine` 钩子推进行号——CM 不对空行调 token()，
  此前空行后所有行号偏小。
- 8 例新测试（grammarLang.test.ts +5、syntaxExt.test.ts +3）。六路变异验证全过
  （逐处回退旧逻辑，对应新测试各挂一条）。
- UI 门禁：`npx tsc -b` 干净、`npx eslint .` 干净、`npx vitest run` **1127/0**
  （105 文件，含存量 langDetect 测试无回归）；prettier 对本轮触碰的 15 个文件全部
  格式化完毕（目录里剩余 6 个漂移文件为更早提交的存量，未动）。

**说明**
- 变异验证脚本模式：/tmp 备份当前版 → 写入变异体 → 跑目标测试 → 恢复。所有恢复经
  diff 校验，工作区无残留变异体。
- 引擎 fmt 漂移中的 `protocol_test.rs` 为 HEAD 存量；prettier 漂移中的
  `usePaneDrop.dom.test.tsx`/`langDetect.test.ts`/`langPacks.ts`/`TextCompareView.tsx`/
  `commandBehavior.test.ts`/`menuModel.ts` 同为存量，为避免与并发会话冲突未处理。
