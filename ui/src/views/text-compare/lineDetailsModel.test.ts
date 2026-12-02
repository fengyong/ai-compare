import { describe, expect, it } from 'vitest';
import {
  byteOffsetAtColumn,
  formatAsciiByte,
  formatHexByte,
  lineDetailsLabel,
  lineHexBytes,
} from './lineDetailsModel';

describe('行详细信息数据面', () => {
  it('UTF-8 字符列映射到字节列，中文不会被当成一个字节', () => {
    expect(byteOffsetAtColumn('a中b', 0)).toBe(0);
    expect(byteOffsetAtColumn('a中b', 1)).toBe(1);
    expect(byteOffsetAtColumn('a中b', 2)).toBe(4);
    expect(byteOffsetAtColumn('a中b', 99)).toBe(5);
  });

  it('逐字节差异和 ASCII 表示正确', () => {
    const bytes = lineHexBytes('A中', 'A！');
    expect(bytes.left.map((b) => formatHexByte(b.byte))).toEqual(['41', 'E4', 'B8', 'AD']);
    expect(bytes.left.map((b) => b.changed)).toEqual([false, true, true, true]);
    expect(formatAsciiByte(0x41)).toBe('A');
    expect(formatAsciiByte(0x00)).toBe('.');
  });

  it('三种详细信息模式标签稳定', () => {
    expect(lineDetailsLabel('text')).toBe('文本详细信息');
    expect(lineDetailsLabel('hex')).toBe('十六进制详细信息');
    expect(lineDetailsLabel('align')).toBe('对齐详细信息');
  });
});
