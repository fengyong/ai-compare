import { describe, expect, it } from 'vitest';
import { buildPatchRows, parseUnifiedPatch, patchFileTitle } from './patchModel';

const SAMPLE = `diff --git a/src/a.ts b/src/a.ts
index 1111111..2222222 100644
--- a/src/a.ts
+++ b/src/a.ts
@@ -2,3 +2,4 @@
 keep
-old line
+new line
+added line
 tail
\\ No newline at end of file
diff --git a/src/new.ts b/src/new.ts
new file mode 100644
--- /dev/null
+++ b/src/new.ts
@@ -0,0 +1,2 @@
+hello
+world
`;

describe('patchModel', () => {
  it('解析多文件 git 补丁与 /dev/null 新文件', () => {
    const files = parseUnifiedPatch(SAMPLE);
    expect(files).toHaveLength(2);
    expect(patchFileTitle(files[0])).toBe('src/a.ts');
    expect(patchFileTitle(files[1])).toBe('src/new.ts');
    expect(files[0].hunks).toHaveLength(1);
    expect(files[0].hunks[0]).toMatchObject({ oldStart: 2, oldCount: 3, newStart: 2, newCount: 4 });
    expect(files[1].oldPath).toBe('/dev/null');
    expect(files[1].hunks[0].lines).toEqual(['+hello', '+world']);
  });

  it('解析非 git 普通 unified diff 并容错空行结束 hunk', () => {
    const files = parseUnifiedPatch(
      '--- x.txt\t2026-01-01\n+++ y.txt\n@@ -1 +1 @@\n-a\n+b\n\nnot part\n',
    );
    expect(files).toHaveLength(1);
    expect(files[0].oldPath).toBe('x.txt');
    expect(files[0].newPath).toBe('y.txt');
    expect(files[0].hunks[0].lines).toEqual(['-a', '+b']);
  });

  it('有磁盘原文件时按 oldStart 对齐上下文并配对增删行', () => {
    const files = parseUnifiedPatch(SAMPLE);
    const rows = buildPatchRows(['l1', 'keep', 'old line', 'tail', 'after'], files[0].hunks);
    const kinds = rows.map((r) => r.kind);
    expect(kinds[0]).toBe('equal');
    expect(kinds[1]).toBe('equal');
    // -old / +new / +added 相邻运行：第 1 对 change，第 2 行纯 insert
    const changeIdx = rows.findIndex((r) => r.kind === 'change');
    expect(rows[changeIdx]).toMatchObject({
      leftText: 'old line',
      rightText: 'new line',
      leftLine: 3,
      rightLine: 3,
    });
    expect(rows[changeIdx + 1]).toMatchObject({
      kind: 'insert',
      rightText: 'added line',
      rightLine: 4,
    });
    expect(rows[rows.length - 1]).toMatchObject({
      kind: 'equal',
      leftText: 'after',
      leftLine: 5,
      rightLine: 6,
    });
  });

  it('无磁盘原文件时回退前像并在多 hunk 间插入 gap 分隔', () => {
    const files = parseUnifiedPatch(`@@ -1,1 +1,1 @@\n-a\n+b\n@@ -10,1 +10,1 @@\n-c\n+d\n`);
    const rows = buildPatchRows(null, files[0].hunks);
    expect(rows.some((r) => r.kind === 'gap')).toBe(true);
    expect(rows.filter((r) => r.kind === 'change')).toHaveLength(2);
  });
});

describe('patchModel 引号路径与上下文不一致标记', () => {
  it('带引号/空格的 git 路径与 --- +++ 引号路径正确解析（与引擎 unquote 一致）', () => {
    const text = [
      'diff --git "a/my dir/a.txt" "b/my dir/a.txt"',
      '--- "a/my dir/a.txt"\t2026-01-01 10:00:00',
      '+++ "b/my dir/a.txt"',
      '@@ -1 +1 @@',
      '-x',
      '+y',
    ].join('\n');
    const files = parseUnifiedPatch(text);
    expect(files).toHaveLength(1);
    expect(files[0].oldPath).toBe('my dir/a.txt');
    expect(files[0].newPath).toBe('my dir/a.txt');
  });

  it('磁盘上下文/删除行与补丁不符时标 contextMismatch 而不伪装 equal', () => {
    const f = parseUnifiedPatch('@@ -1,3 +1,3 @@\n ctx\n-old\n+new\n tail\n')[0];
    const clean = buildPatchRows(['ctx', 'old', 'tail'], f.hunks);
    expect(clean.every((r) => r.kind === 'equal' || r.kind === 'change')).toBe(true);
    const dirty = buildPatchRows(['DIFFERENT', 'changed-on-disk', 'tail'], f.hunks);
    expect(dirty.some((r) => r.kind === 'contextMismatch')).toBe(true);
    expect(dirty.find((r) => r.kind === 'contextMismatch')).toMatchObject({
      leftText: 'DIFFERENT',
      rightText: 'ctx',
    });
  });
});

describe('L-5 hunk 体内的 --- / +++ 行识别', () => {
  it('被删 SQL 注释 --- header 与新增 +++ note 留在 hunk 内，不覆盖文件路径、不截断 hunk', () => {
    const text = [
      '--- a/a.sql',
      '+++ b/a.sql',
      '@@ -1,4 +1,3 @@',
      ' select 1',
      '--- header',
      '--- old2',
      '-drop table t',
      '+++ note',
      '+select 2',
      '--- a/b.sql',
      '+++ b/b.sql',
      '@@ -1 +1 @@',
      '-b1',
      '+b2',
    ].join('\n');
    const files = parseUnifiedPatch(text);
    expect(files).toHaveLength(2);
    expect(files[0].oldPath).toBe('a.sql');
    expect(files[0].newPath).toBe('a.sql');
    expect(files[0].hunks).toHaveLength(1);
    expect(files[0].hunks[0].lines).toHaveLength(6);
    expect(files[0].hunks[0].lines).toContain('--- header');
    expect(files[0].hunks[0].lines).toContain('+++ note');
    expect(files[1].oldPath).toBe('b.sql');
    expect(files[1].hunks[0].lines).toEqual(['-b1', '+b2']);
  });

  it('新增文件 @@ -0,0 +2,2 @@（oldCount 显式 0）不误判提前闭合', () => {
    const files = parseUnifiedPatch('--- /dev/null\n+++ b/n.txt\n@@ -0,0 +2,2 @@\n+one\n+two\n');
    expect(files).toHaveLength(1);
    expect(files[0].hunks[0].lines).toEqual(['+one', '+two']);
  });
});
