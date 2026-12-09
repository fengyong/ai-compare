# 孤立项“存在侧 vs 空侧”修复交接

日期：2026-12-09

## 最新进展：显式 `emptySide` 方案已完成开发

以下状态优先于后文第 4～6 节的第一版实现记录：

- 四类 open 参数均已增加可选 `emptySide: "left" | "right"`：文本、表格、十六进制、图片。
- 引擎只有收到显式 `emptySide` 才把对应侧按空内容处理；未传时恢复并保持普通缺失路径报错，不再全局吞掉 `NotFound`。
- UI 已从孤立行计算并传递 `emptySide`，贯通标签数据、四类视图、`trackSession` 崩溃重放、编码切换、命名会话保存与重开。
- 文本空侧保存成真实文件后会清除 `emptySide`，后续重开读取落盘内容；保存后的重放参数也同步更新。
- 图片空侧不再尝试加载不存在的 `<img>`，显示为空白画布。
- 浏览器 mock 的文本、表格、十六进制、图片比较均已对齐空侧语义，包括统计、分页行/字节状态和图片尺寸。
- 编码切换已从 store 读取最新 `emptySide`，避免空侧保存后仍被旧闭包当成空侧。
- 缺侧路径判断同时覆盖 `null/undefined` 和空字符串；无用的旧孤立项提示文案已删除。
- 本次明确记录产品决策：孤立文件允许打开子会话，另一侧按空内容比较；孤立目录仍展开。
- 生成类型 `ui/src/protocol/generated/*OpenParams.ts` 已同步；后续仍应通过 ts-rs 测试/生成流程复核。

按用户要求，此阶段未运行测试。仅完成编译检查：

```bash
cargo check --workspace   # 通过
cd ui && npm run build   # 通过
cd ui && npm run lint    # 通过
git diff --check         # 通过
```

当前改动仍未提交、未打包安装。后续需要运行时，优先执行完整测试，再构建安装给用户实测。

## 1. 用户需求

文件夹比较中的孤立项（另一侧不存在）目前无法打开子会话，并提示：

> 孤立项（另一侧不存在），无法打开子会话

用户认为该设计不符合 Beyond Compare：孤立文件也应能打开，另一侧按空值比较，以便直接查看存在侧多出的全部内容。需要修复。

## 2. 已完成的上一项工作（与本次改动无关）

原生菜单导致输入框无法复制、粘贴的问题已修复、安装、实测并推送：

- 提交：`4d42662ad786b3f1b5b640bf0645c32637b6776b`
- 标题：`kimi/Kimi fix(ui): 修复原生菜单导致输入框无法粘贴`
- 远端：`fengyong/ai-compare` 的 `main`
- 最终实现只新增原生剪切、复制、粘贴，不增加原生撤销、重做、全选，避免抢占 CodeMirror 快捷键。
- 用户已实测粘贴正常。

当前 `/Applications/ai-compare.app` 是这个已安装版本，不包含本次孤立项修复。

## 3. 本次已定位的根因

有两层拦截：

1. `ui/src/views/folder-compare/FolderCompareView.tsx`
   - `openRow()` 原先对 `leftOnly/rightOnly` 直接弹提示并返回，不调用 `openChild`。
2. `ui/src/shell/sliceWindowsTabs.ts`
   - `openChild()` 原先要求 `row.leftPath` 和 `row.rightPath` 同时存在，缺任意一侧就提示无法打开。

此外，即使绕过 UI 拦截，引擎原先用真实路径读取两侧文件；不存在的一侧会返回 `NotFound`，子会话仍会打开失败。

目录行当前双击语义是展开/折叠，应保持不变。孤立目录中的文件展开后，也应能以空侧打开。

## 4. 当前工作区状态（重要）

本次孤立项修改尚未提交，也尚未打包安装。

当前修改文件：

- `engine/ai-core/src/picture.rs`
- `engine/ai-engine/src/handlers.rs`
- `ui/src/shell/openChildFlow.test.ts`
- `ui/src/shell/sliceWindowsTabs.ts`
- `ui/src/views/folder-compare/FolderCompareView.tsx`

工作区还有大量与本次无关的未跟踪文件，不要纳入提交。

### 当前已实现但“不能直接交付”的内容

UI：

- 删除了 `openRow()` 对孤立项的直接拦截。
- `openChild()` 在一侧缺路径时，沿用存在侧的相对路径构造另一侧对应位置。
- 新增左孤立文本、右孤立表格、双侧都无路径三个壳层测试。

引擎：

- 新增 `read_bytes_or_empty`、`read_text_or_empty`、`read_decoded_or_empty`。
- 当前实现把所有 `NotFound` 都读成空内容。
- 图片核心新增 `diff_bytes_or_empty`，空字节侧按 `0×0` 画布比较。
- 新增一个综合测试 `orphan_file_opens_against_empty_side_in_all_file_views`，覆盖文本、表格、十六进制、图片；该定向测试已通过。

### 为什么当前实现不能直接交付

完整工作区回归发现：当前“所有 NotFound 都按空侧”的实现改变了普通 `text/open` 的旧语义。

失败测试：

```bash
cargo test --workspace
# tests/protocol_fixtures/replay_test.rs::record_then_replay_is_identical 失败
```

协议 fixture 明确要求：普通打开 `<LEFT>/nope.txt` 必须返回：

```json
{"error":{"code":412,"message":"路径不存在: <LEFT>/nope.txt"}}
```

当前实现却返回“左侧空、右侧 3 行”的成功结果。

结论：不要用更新 golden 的方式掩盖这个失败。普通用户输入错误路径仍应报错；只有从目录孤立项打开的子会话才能显式使用空侧语义。

## 5. 已验证结果

通过：

```bash
cargo test -p ai-engine orphan_file_opens_against_empty_side_in_all_file_views -- --nocapture
# 1 passed
```

```bash
cd ui
npm test -- --run
# 94 files / 985 tests 全部通过
npm run build
# 通过
```

未通过：

```bash
cargo test --workspace
# 仅上述 protocol replay golden 因普通 NotFound 语义被改变而失败；
# 输出中其余已执行测试均通过，但完整命令不能视为通过。
```

曾尝试增加虚拟列表 DOM 双击测试，但 jsdom 零布局导致行不渲染。该临时测试已删除，`FolderCompareView.dom.test.tsx` 最终无本次改动。不要把这个测试环境问题误当成产品缺陷。

## 6. 建议的正式实施方案（尚未实施）

采用“显式空侧参数”，不要全局吞掉 `NotFound`。

建议在四类 open 参数中增加可选字段，例如：

```text
emptySide?: "left" | "right"
```

涉及：

- `TextOpenParams`
- `TableOpenParams`
- `HexOpenParams`
- `PictureOpenParams`

语义：

- 未传 `emptySide`：完全保持旧行为，任何缺失文件仍返回原有错误。
- `emptySide = "left"`：仅左侧按空内容；右侧仍正常读取并保留错误。
- `emptySide = "right"`：仅右侧按空内容；左侧仍正常读取并保留错误。
- 最好由 `openChild` 已知的孤立状态决定，不要盲目把任意后续 I/O 错误当成空侧。
- 权限、非法路径、损坏编码、损坏图片等错误仍需返回，不得吞掉。

读取辅助函数应接收“哪一侧允许为空”或“当前侧是否为空侧”，而不是对所有 `NotFound` 一律返回空。

### UI 数据链路

需要把 `emptySide` 从 `openChild` 传到实际发起 open 的位置：

1. `openChild` 根据 `row.status` 或 `leftPath/rightPath` 缺失情况计算 `emptySide`。
2. 两侧显示路径仍沿用存在侧相对路径构造，保留真实对应位置。
3. 将 `emptySide` 保存到对应标签数据（text/table/hex/picture）。
4. 各视图调用 open 时传递该字段。
5. `trackSession`、幂等 open、崩溃重连/resync 重放也必须带同一字段，否则首次能开、重连会失败或语义变化。
6. 文本保存路径仍指向对应但尚不存在的另一侧，便于后续按 BC 语义创建/写回；保存行为需要单独回归确认。

相关视图入口：

- `ui/src/views/text-compare/TextCompareView.tsx`（或其 open 封装）
- `ui/src/views/table-compare/TableCompareView.tsx`
- `ui/src/views/hex-compare/HexCompareView.tsx`
- `ui/src/views/picture-compare/PictureCompareView.tsx`
- `ui/src/ipc/engineProcess.ts` 中各 open 及 idempotent/trackSession 参数链路

协议 Rust 类型变化后，需要通过项目既有 ts-rs 生成流程更新 `ui/src/protocol/generated/*OpenParams.ts`，不要只手改生成文件。`ai-protocol` 的测试会触发生成，UI 还有 `mirrorGuard.test.ts` 检查生成物一致性。

## 7. 必须补的回归

1. 左孤立文本：右为空，存在侧所有行显示为删除/孤立差异。
2. 右孤立文本：左为空，存在侧所有行显示为新增/孤立差异。
3. 表格、十六进制、图片分别验证空侧形状与统计。
4. 孤立目录仍能展开，内部孤立文件能打开。
5. 普通 `text/open` 缺失路径继续返回 412，原 protocol replay golden 不变。
6. 普通 table/hex/picture 缺失路径也继续返回原错误。
7. 权限错误、非法编码、损坏图片不得被当成空侧。
8. 子会话关闭、重连重放后空侧参数保持一致。
9. 完整执行：

```bash
cargo test --workspace
cd ui && npm test -- --run && npm run build
```

10. 全部通过后，再运行：

```bash
bash scripts/build-app.sh
```

退出旧版、替换 `/Applications/ai-compare.app`、启动新版，让用户实测双击孤立文件。

## 8. 提交注意事项

当前孤立项改动不要与已推送的菜单提交混淆。最终提交只包含本次相关文件，遵守仓库提交规范：

```text
kimi/Kimi fix(...): 修复孤立项按空侧打开子会话
```

推送命令：

```bash
git push git@github-fengyong:fengyong/ai-compare.git HEAD:refs/heads/main
```
