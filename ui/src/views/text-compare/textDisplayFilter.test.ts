import { describe, expect, it } from 'vitest';
import type { AlignedRow } from './alignment';
import { computeDisplayFolds, seedCollapsedForMode, transformLines } from './textDisplayFilter';
import { hiddenRowCount } from './folding';

function rowsOf(statuses: string[]): AlignedRow[] {
  return statuses.map((s, i) => ({
    status: s,
    leftRow: i,
    rightRow: i,
  })) as unknown as AlignedRow[];
}

describe('textDisplayFilter', () => {
  const rows = rowsOf([
    ...Array(10).fill('equal'),
    'change',
    ...Array(10).fill('equal'),
    'insert',
    ...Array(10).fill('equal'),
  ]);

  it('all 模式不隐藏任何行', () => {
    expect(computeDisplayFolds(rows, 'all', 2, new Set())).toEqual([]);
  });

  it('diff 模式保留上下文并隐藏其余等值行，种子键展开后恢复', () => {
    const seed = seedCollapsedForMode(rows, 'diff', 1);
    const folds = computeDisplayFolds(rows, 'diff', 1, seed);
    // 隐藏：行 1..8，行 12..19，行 23..29（行 10 change 与上下文保留）
    expect(hiddenRowCount(folds)).toBe(8 + 8 + 8);
    for (const f of folds) {
      expect(rows[f.fromRow].status).toBe('equal');
    }
    // 移除一个 key 即展开该段（与手动展开通道一致）
    seed.delete(folds[0].runKey);
    expect(computeDisplayFolds(rows, 'diff', 1, seed).length).toBe(2);
  });

  it('same 模式隐藏全部非等值段且 key 为负', () => {
    const seed = seedCollapsedForMode(rows, 'same', 1);
    const folds = computeDisplayFolds(rows, 'same', 1, seed);
    expect(folds).toEqual([
      { fromRow: 10, toRow: 10, runKey: -11 },
      { fromRow: 21, toRow: 21, runKey: -22 },
    ]);
  });

  it('三种行转换保持行数且内容符合预期', () => {
    const src = ['a   ', '\tfoo', '        bar', '    '];
    expect(transformLines(src, 'stripTrailing')).toEqual(['a', '\tfoo', '        bar', '']);
    expect(transformLines(src, 'spacesToTabs', 4)).toEqual(['a   ', '\tfoo', '\t\tbar', '\t']);
    expect(transformLines(src, 'tabsToSpaces', 4)[1]).toBe('    foo');
    expect(transformLines(src, 'tabsToSpaces', 4)).toHaveLength(src.length);
  });
});
