import { describe, expect, it } from 'vitest';
import type { DirRow } from '../../protocol/types';
import { buildManualAlignParams, rowKeyForSide, unalignKeyForRow } from './manualAlign';

function row(over: Partial<DirRow>): DirRow {
  return {
    id: 'x',
    name: 'x',
    kind: 'file',
    hasChildren: false,
    status: 'leftOnly' as never,
    ...over,
  };
}

describe('manualAlign', () => {
  it('rowKeyForSide 优先取真实相对路径而非消歧 id', () => {
    const r = row({ id: 'a.txt#1', leftPath: 'sub/a.txt' });
    expect(rowKeyForSide(r, 'left')).toBe('sub/a.txt');
    expect(rowKeyForSide(r, 'right')).toBe('a.txt#1');
    expect(unalignKeyForRow(r)).toBe('sub/a.txt');
    expect(unalignKeyForRow(row({ id: 'b', rightPath: 'rb' }))).toBe('rb');
  });

  it('同侧点击返回提示，跨侧构造 left/right 参数', () => {
    const pick = { side: 'left' as const, key: 'old.txt', label: 'old.txt' };
    expect(buildManualAlignParams(pick, 'left', row({}))).toHaveProperty('error');
    expect(buildManualAlignParams(pick, 'right', row({ kind: 'dir' }))).toHaveProperty('error');
    const got = buildManualAlignParams(pick, 'right', row({ id: 'n', rightPath: 'new.txt' }));
    expect(got).toEqual({ left: 'old.txt', right: 'new.txt' });

    const rPick = { side: 'right' as const, key: 'new.txt', label: 'new.txt' };
    expect(buildManualAlignParams(rPick, 'left', row({ id: 'o', leftPath: 'old.txt' }))).toEqual({
      left: 'old.txt',
      right: 'new.txt',
    });
  });
});
