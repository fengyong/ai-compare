import { describe, expect, it } from 'vitest';
import type { DirContentCompareRow, DirRow, EngineCapabilities } from '../../protocol/types';
import { F } from './localStrings';
import {
  buildCompareContentParams,
  compareSideSummary,
  compareTargetIds,
  compareTargetIdsWithOptions,
  contentCompareSupported,
  descendantFileIds,
  isContentComparable,
  summarizeContentCompare,
} from './contentCompare';

const row = (id: string, over: Partial<DirRow> = {}): DirRow => ({
  id,
  name: id,
  kind: 'file',
  left: { size: 1, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 },
  right: { size: 1, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 },
  status: 'same',
  hasChildren: false,
  hidden: false,
  suppressed: false,
  ...over,
});

const caps = (v: boolean | undefined): EngineCapabilities =>
  ({ dirCompareContent: v }) as EngineCapabilities;

const result = (id: string, r: DirContentCompareRow['result']): DirContentCompareRow => ({
  id,
  result: r,
  status:
    r === 'binarySame' || r === 'rulesSame'
      ? 'same'
      : r === 'unimportantDiff'
        ? 'similar'
        : 'contentDiff',
});

describe('contentCompareSupported（能力位协商）', () => {
  it('旧引擎/未协商 → false，不得当成已比较', () => {
    expect(contentCompareSupported(null)).toBe(false);
    expect(contentCompareSupported(undefined)).toBe(false);
    expect(contentCompareSupported(caps(undefined))).toBe(false);
    expect(contentCompareSupported(caps(false))).toBe(false);
  });

  it('新引擎显式 true → 支持（新能力位默认 false，R3-22）', () => {
    expect(contentCompareSupported(caps(true))).toBe(true);
  });
});

describe('isContentComparable / compareTargetIds', () => {
  it('只有两侧都存在的文件行可比较（目录行与孤立项跳过）', () => {
    expect(isContentComparable(row('a.txt'))).toBe(true);
    expect(isContentComparable(row('d', { kind: 'dir' }))).toBe(false);
    expect(isContentComparable(row('l.txt', { right: undefined }))).toBe(false);
    expect(isContentComparable(row('r.txt', { left: undefined }))).toBe(false);
  });

  it('按选择集过滤，未选中的行不参与', () => {
    const rows = [
      row('a.txt'),
      row('b.txt'),
      row('d', { kind: 'dir' }),
      row('l.txt', { right: undefined }),
    ];
    // 目录也参与：引擎侧把目录 id 展开为其后代文件（BC 语义：选中文件夹 →
    // 递归比较其下所有文件）。单侧目录（右侧缺失）仍跳过。
    expect(compareTargetIds(rows, new Set(['a.txt', 'b.txt', 'd', 'l.txt']))).toEqual([
      'a.txt',
      'b.txt',
      'd',
    ]);
  });

  it('单侧目录不可比（缺侧目录没有配对文件）', () => {
    const rows = [
      row('d', { kind: 'dir' }),
      row('only-left-dir', { kind: 'dir', right: undefined }),
    ];
    expect(compareTargetIds(rows, new Set(['d', 'only-left-dir']))).toEqual(['d']);
  });

  it('空选择 → 空数组 = 交引擎比较全部已配对文件（FR-DIR-012）', () => {
    expect(compareTargetIds([row('a.txt')], new Set())).toEqual([]);
  });
});

describe('compareTargetIdsWithOptions（BC「选择内容」前置步骤的数据面）', () => {
  const tree = (): DirRow[] => [
    row('sub', { kind: 'dir', hasChildren: true }),
    row('sub/a.txt'),
    row('sub/b.txt'),
    row('sub/hidden.txt', { hidden: true }),
    row('other.txt'),
  ];

  it('默认：目录 id 原样送引擎（引擎侧展开后代）', () => {
    expect(compareTargetIdsWithOptions(tree(), new Set(['sub']))).toEqual(['sub']);
  });

  it('expandDirs：目录展开成后代**文件** id（不含目录自身）', () => {
    const ids = compareTargetIdsWithOptions(tree(), new Set(['sub']), { expandDirs: true });
    expect(ids).toContain('sub/a.txt');
    expect(ids).toContain('sub/b.txt');
    expect(ids).not.toContain('sub');
  });

  it('includeHidden=false：被显示过滤器隐藏的行不参与（BC「在操作中包含隐藏的项目」未勾选）', () => {
    const ids = compareTargetIdsWithOptions(tree(), new Set(['sub']), {
      expandDirs: true,
      includeHidden: false,
    });
    expect(ids).not.toContain('sub/hidden.txt');
  });

  it('includeHidden=true：隐藏行也参与比较', () => {
    const ids = compareTargetIdsWithOptions(tree(), new Set(['sub']), {
      expandDirs: true,
      includeHidden: true,
    });
    expect(ids).toContain('sub/hidden.txt');
  });

  it('descendantFileIds：只取后代文件，目录本身与孤儿子树排除', () => {
    const rows = [row('sub', { kind: 'dir' }), row('sub/x.txt'), row('sub/deep', { kind: 'dir' })];
    expect(descendantFileIds(rows, 'sub')).toEqual(['sub/x.txt']);
  });

  it('后代判定按**真实相对路径**，不用行 id（平铺模式 id 是显示消歧名）', () => {
    // 平铺模式：id = name / name#i（左上），真实地址在 leftPath/rightPath
    const flatRows: DirRow[] = [
      {
        ...row('sub', { kind: 'dir' }),
        id: 'sub',
        name: 'sub',
        leftPath: 'a/sub',
        rightPath: 'b/sub',
      },
      {
        ...row('x.txt'),
        id: 'x.txt',
        name: 'x.txt',
        leftPath: 'a/sub/x.txt',
        rightPath: 'b/sub/x.txt',
      },
      {
        ...row('y.txt'),
        id: 'y.txt',
        name: 'y.txt',
        leftPath: 'a/other/y.txt',
        rightPath: 'b/other/y.txt',
      },
    ];
    // 用 id 前缀匹配会一个都匹配不到（'x.txt' 不以 'sub/' 开头）
    expect(descendantFileIds(flatRows, 'sub')).toEqual(['x.txt']);
  });

  it('平铺模式下没有目录行 → 目录展开分支不触发（不会误比较）', () => {
    const flatRows = [row('a.txt', { id: 'a.txt' }), row('b.txt', { id: 'b.txt#1' })];
    expect(descendantFileIds(flatRows, 'a.txt')).toEqual([]);
    expect(compareTargetIdsWithOptions(flatRows, new Set(['a.txt']))).toEqual(['a.txt']);
  });
});

describe('compareSideSummary（BC「选择内容」对话框的左右摘要）', () => {
  it('分别统计两侧的文件数/文件夹数/字节数', () => {
    const rows = [
      row('a.txt', { left: { size: 10, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 }, right: { size: 20, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 } }),
      row('sub', { kind: 'dir' }),
      row('only-left.txt', { right: undefined }),
    ];
    const s = compareSideSummary(rows, new Set());
    expect(s.left.files).toBe(2); // a.txt + only-left.txt
    expect(s.right.files).toBe(1); // a.txt（only-left 右侧不存在）
    expect(s.left.folders).toBe(1);
    expect(s.right.folders).toBe(1);
    expect(s.left.bytes).toBe(11); // 10 + 1
    expect(s.right.bytes).toBe(20);
  });

  it('有选中项时只统计选中项及其后代（未选中的不计入）', () => {
    const rows = [
      row('sub', { kind: 'dir' }),
      row('sub/a.txt', { left: { size: 5, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 }, right: { size: 5, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 } }),
      row('other.txt', { left: { size: 99, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 }, right: { size: 99, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 } }),
    ];
    const s = compareSideSummary(rows, new Set(['sub']));
    expect(s.left.files).toBe(1); // 只有 sub/a.txt
    expect(s.left.folders).toBe(1); // sub
    expect(s.left.bytes).toBe(5);
  });
});

describe('buildCompareContentParams', () => {
  it('未指定方法 → 不传该键（R3-21：引擎按会话判据取默认）', () => {
    expect(buildCompareContentParams('s1', ['a.txt'])).toEqual({
      sessionId: 's1',
      ids: ['a.txt'],
      method: undefined,
    });
  });

  it('显式方法透传，且 ids 复制不共享调用方数组', () => {
    const ids = ['a.txt'];
    const p = buildCompareContentParams('s1', ids, 'rulesBased');
    expect(p.method).toBe('rulesBased');
    ids.push('b.txt');
    expect(p.ids).toEqual(['a.txt']);
  });
});

describe('summarizeContentCompare（五态结果）', () => {
  it('空结果 → 无可比较项文案', () => {
    const s = summarizeContentCompare([]);
    expect(s.total).toBe(0);
    expect(s.message).toBe(F.contentCompareEmpty);
  });

  it('五态各自计数，摘要只列非零态', () => {
    const s = summarizeContentCompare([
      result('a', 'binarySame'),
      result('b', 'binaryDiff'),
      result('c', 'rulesSame'),
      result('d', 'unimportantDiff'),
      result('e', 'importantDiff'),
      result('f', 'importantDiff'),
    ]);
    expect(s.total).toBe(6);
    expect(s.counts).toEqual({
      binarySame: 1,
      binaryDiff: 1,
      rulesSame: 1,
      unimportantDiff: 1,
      importantDiff: 2,
    });
    expect(s.message).toContain(`${F.contentCompareImportantDiff} 2`);
    expect(s.message).not.toContain('0');
  });

  it('CRC/二进制只产出前两态（不臆造规则结论）', () => {
    const s = summarizeContentCompare([result('a', 'binarySame'), result('b', 'binaryDiff')]);
    expect(s.counts.rulesSame).toBe(0);
    expect(s.counts.unimportantDiff).toBe(0);
    expect(s.counts.importantDiff).toBe(0);
    expect(s.message).toBe(`${F.contentCompareBinarySame} 1，${F.contentCompareBinaryDiff} 1`);
  });
});
