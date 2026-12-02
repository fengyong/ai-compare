import type { AlignedRow } from './alignment';
import { buildInlineMarks } from '../../lib/inlineDiffCore';

export type LineDetailsMode = 'text' | 'hex' | 'align';

export interface LineDetailsInput {
  row: number;
  col: number;
  side: 'left' | 'right';
  aligned: AlignedRow | null;
  left: string;
  right: string;
  important: boolean;
}

export interface HexByte {
  byte: number;
  offset: number;
  changed: boolean;
}

/** UTF-8 字节和字符列的关系：字符列 -> 字节列（越界钳制）。 */
export function byteOffsetAtColumn(text: string, column: number): number {
  const clamped = Math.max(0, Math.min(column, text.length));
  return new TextEncoder().encode(text.slice(0, clamped)).length;
}

/** 当前行 UTF-8 字节；changed 按左右当前字节是否不同计算。 */
export function lineHexBytes(left: string, right: string): { left: HexByte[]; right: HexByte[] } {
  const l = [...new TextEncoder().encode(left)];
  const r = [...new TextEncoder().encode(right)];
  const make = (bytes: number[], other: number[]): HexByte[] =>
    bytes.map((byte, offset) => ({ byte, offset, changed: byte !== other[offset] }));
  return { left: make(l, r), right: make(r, l) };
}

export function formatHexByte(byte: number): string {
  return byte.toString(16).padStart(2, '0').toUpperCase();
}

export function formatAsciiByte(byte: number): string {
  return byte >= 0x20 && byte <= 0x7e ? String.fromCharCode(byte) : '.';
}

export function lineDetailsLabel(mode: LineDetailsMode): string {
  return mode === 'hex' ? '十六进制详细信息' : mode === 'align' ? '对齐详细信息' : '文本详细信息';
}

/** 文本/对齐模式共用的行内差异区间。 */
export function detailInlineMarks(left: string, right: string) {
  return buildInlineMarks([left], [right], 0, 0, 1);
}
