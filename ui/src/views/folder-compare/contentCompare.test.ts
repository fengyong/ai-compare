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

  it('同时选中目录和它的子目录：后代文件只出一次（不重复送引擎）', () => {
    const rows = [
      row('a', { kind: 'dir', hasChildren: true }),
      row('a/x.txt'),
      row('a/sub', { kind: 'dir', hasChildren: true }),
      row('a/sub/y.txt'),
      row('b.txt'),
    ];
    expect(
      compareTargetIdsWithOptions(rows, new Set(['a', 'a/sub']), { expandDirs: true }),
    ).toEqual(['a/x.txt', 'a/sub/y.txt']);
    // 选中的文件本身与「作为选中目录的后代」命中两次也只出一次
    expect(
      compareTargetIdsWithOptions(rows, new Set(['a', 'a/x.txt']), { expandDirs: true }),
    ).toEqual(['a/x.txt', 'a/sub/y.txt']);
  });

  it('被显示过滤器隐藏的选中目录：不勾「包含隐藏的项目」时它（连同后代）都不参与', () => {
    const rows = [row('h', { kind: 'dir', hidden: true }), row('h/x.txt')];
    expect(compareTargetIdsWithOptions(rows, new Set(['h']), { expandDirs: true })).toEqual([]);
    expect(
      compareTargetIdsWithOptions(rows, new Set(['h']), { expandDirs: true, includeHidden: true }),
    ).toEqual(['h/x.txt']);
  });

  it('真实相对路径下嵌套选中同样只出一次；异名手动对齐按右侧路径也认得出后代', () => {
    const real = (
      id: string,
      lp: string | undefined,
      rp: string | undefined,
      over: Partial<DirRow> = {},
    ): DirRow => ({
      ...row(id, over),
      leftPath: lp,
      rightPath: rp,
    });
    const rows = [
      real('sub', 'src/sub', 'dst/renamed-sub', { kind: 'dir' }),
      real('sub-inner', 'src/sub/inner', 'dst/renamed-sub/inner', { kind: 'dir' }),
      real('f1', 'src/sub/f1.txt', 'dst/renamed-sub/f1.txt'),
      // 左侧路径在别处、只有右侧在选中目录之下（手动对齐）→ 也是后代
      real('f2', 'other/f2.txt', 'dst/renamed-sub/f2.txt'),
      real('f3', 'src/sub/inner/f3.txt', 'dst/renamed-sub/inner/f3.txt'),
      real('g', 'src/other/g.txt', 'dst/other/g.txt'),
    ];
    expect(
      compareTargetIdsWithOptions(rows, new Set(['sub', 'sub-inner']), { expandDirs: true }),
    ).toEqual(['f1', 'f2', 'f3']);
  });

  it('目录路径带尾斜杠时也认得出后代（与 startsWith(dir + "/") 同口径）', () => {
    const rows = [
      row('d', { kind: 'dir', leftPath: 'a/', rightPath: 'b/' }),
      row('x', { leftPath: 'a/x.txt', rightPath: 'b/x.txt' }),
    ];
    expect(compareTargetIdsWithOptions(rows, new Set(['d']), { expandDirs: true })).toEqual(['x']);
  });

  it('后代判定与「逐个目录扫全表」的口径一致（含没有真实路径的行 / 随机选择集）', () => {
    // 对照实现：重构前的做法 —— 每个选中的目录各自到全表里找后代
    const refIsDescendant = (dir: DirRow, cand: DirRow): boolean => {
      const dirPath = dir.leftPath ?? dir.rightPath;
      const candPath = cand.leftPath ?? cand.rightPath;
      if (dirPath && candPath && dirPath !== candPath) {
        const under = (d: string | undefined, c: string | undefined): boolean =>
          !!d && !!c && c.startsWith(d.endsWith('/') ? d : `${d}/`);
        return under(dir.leftPath, cand.leftPath) || under(dir.rightPath, cand.rightPath);
      }
      const prefix = dir.id.endsWith('/') ? dir.id : `${dir.id}/`;
      return cand.id.startsWith(prefix);
    };
    const refTargets = (
      rows: DirRow[],
      selected: ReadonlySet<string>,
      includeHidden: boolean,
    ): string[] => {
      const out: string[] = [];
      for (const r of rows) {
        if (!selected.has(r.id)) continue;
        if (!includeHidden && r.hidden) continue;
        if (r.kind === 'dir') {
          if (r.left == null || r.right == null) continue;
          for (const c of rows) {
            if (c.kind !== 'file' || !isContentComparable(c)) continue;
            if (c.id === r.id || !refIsDescendant(r, c)) continue;
            if (!includeHidden && c.hidden) continue;
            out.push(c.id);
          }
          continue;
        }
        if (isContentComparable(r)) out.push(r.id);
      }
      return out;
    };
    const refScope = (rows: DirRow[], selected: ReadonlySet<string>): DirRow[] =>
      rows.filter(
        (c) =>
          selected.has(c.id) ||
          rows.some((d) => d.kind === 'dir' && selected.has(d.id) && refIsDescendant(d, c)),
      );

    // 确定性伪随机：三层树，混入隐藏项、单侧行、异名对齐、没有真实路径的行
    let seed = 20261210;
    const rnd = (): number => (seed = (seed * 1103515245 + 12345) % 2147483648) / 2147483648;
    const rows: DirRow[] = [];
    const dirs: string[] = ['', 'd1', 'd2', 'd1/e1', 'd1/e2', 'd2/e1'];
    for (const d of dirs.slice(1)) {
      rows.push(row(d, { kind: 'dir', hidden: rnd() < 0.2 }));
    }
    for (let i = 0; i < 70; i++) {
      const parent = dirs[Math.floor(rnd() * dirs.length)];
      const rel = parent ? `${parent}/f${i}.txt` : `f${i}.txt`;
      const over: Partial<DirRow> = {
        hidden: rnd() < 0.25,
        leftPath: rel,
        rightPath: rnd() < 0.3 ? rel.replace('d1', 'r1') : rel,
      };
      if (rnd() < 0.1) over.right = undefined; // 单侧文件
      if (rnd() < 0.15) {
        over.leftPath = undefined; // 老数据/夹具：没有真实路径
        over.rightPath = undefined;
      }
      rows.push(row(rel, over));
    }
    for (let round = 0; round < 300; round++) {
      const selected = new Set(rows.filter(() => rnd() < 0.35).map((r) => r.id));
      const includeHidden = rnd() < 0.5;
      const actual = compareTargetIdsWithOptions(rows, selected, {
        expandDirs: true,
        includeHidden,
      });
      // 每个 id 只出一次
      expect(new Set(actual).size).toBe(actual.length);
      // 与对照实现是同一批目标（顺序按行序，与对照的「按目录分组」不同，只比集合）
      expect([...actual].sort()).toEqual(
        [...new Set(refTargets(rows, selected, includeHidden))].sort(),
      );
      const summary = compareSideSummary(rows, selected);
      const scope = refScope(rows, selected);
      const count = (side: 'left' | 'right'): { files: number; folders: number; bytes: number } => {
        const acc = { files: 0, folders: 0, bytes: 0 };
        for (const r of scope) {
          if (r[side] == null) continue;
          if (r.kind === 'dir') acc.folders += 1;
          else {
            acc.files += 1;
            acc.bytes += r[side]!.size ?? 0;
          }
        }
        return acc;
      };
      expect(summary.left).toEqual(count('left'));
      expect(summary.right).toEqual(count('right'));
    }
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
      row('a.txt', {
        left: { size: 10, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 },
        right: { size: 20, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 },
      }),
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
      row('sub/a.txt', {
        left: { size: 5, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 },
        right: { size: 5, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 },
      }),
      row('other.txt', {
        left: { size: 99, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 },
        right: { size: 99, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 },
      }),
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
