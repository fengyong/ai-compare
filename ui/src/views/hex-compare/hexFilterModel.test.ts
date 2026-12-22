import { describe, expect, it } from 'vitest';
import { filterHexLines, hexLineHasDiff } from './hexFilterModel';

describe('hexFilterModel', () => {
  it('按行内状态字符筛选差异/相同行', () => {
    const lines = [
      { addr: 0, hex: '', ascii: '', status: '================' },
      { addr: 16, hex: '', ascii: '', status: '===x============' },
      { addr: 32, hex: '', ascii: '', status: '===+============' },
    ];
    expect(hexLineHasDiff('================')).toBe(false);
    expect(filterHexLines(lines, 'diff').map((l) => l.addr)).toEqual([16, 32]);
    expect(filterHexLines(lines, 'same').map((l) => l.addr)).toEqual([0]);
    expect(filterHexLines(lines, 'all')).toHaveLength(3);
  });
});
