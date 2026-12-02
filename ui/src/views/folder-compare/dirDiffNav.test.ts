import { describe, expect, it } from 'vitest';
import type { DirRow } from '../../protocol/types';
import { isDirDiffRow, nextDirDiffIndex } from './dirDiffNav';

const row = (id: string, status: DirRow['status']): DirRow =>
  ({ id, name: id, kind: 'file', status }) as DirRow;

describe('目录差异遍历', () => {
  const rows = [
    row('same', 'same'),
    row('a', 'contentDiff'),
    row('dir', 'dirSame'),
    row('b', 'leftOnly'),
    row('c', 'quickDiff'),
  ];

  it('相同文件与相同目录不参与差异遍历', () => {
    expect(isDirDiffRow(rows[0])).toBe(false);
    expect(isDirDiffRow(rows[2])).toBe(false);
    expect(isDirDiffRow(rows[1])).toBe(true);
  });

  it('下一处/上一处循环，并从当前选择之后继续', () => {
    expect(nextDirDiffIndex(rows, null, 1)).toBe(1);
    expect(nextDirDiffIndex(rows, 'a', 1)).toBe(3);
    expect(nextDirDiffIndex(rows, 'c', 1)).toBe(1);
    expect(nextDirDiffIndex(rows, null, -1)).toBe(4);
    expect(nextDirDiffIndex(rows, 'b', -1)).toBe(1);
  });

  it('空列表或全部相同时返回 -1', () => {
    expect(nextDirDiffIndex([], null, 1)).toBe(-1);
    expect(nextDirDiffIndex([row('x', 'same')], null, 1)).toBe(-1);
  });
});
