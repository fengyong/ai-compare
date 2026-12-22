import type { HexAlignMode } from '../../protocol/generated/HexAlignMode';

export type HexDisplayFilter = 'all' | 'diff' | 'same';

export interface HexFilterLine {
  addr: number;
  hex: string;
  ascii: string;
  status: string;
}

export function hexLineHasDiff(status: string): boolean {
  for (const ch of status) {
    if (ch !== '=') return true;
  }
  return false;
}

export function filterHexLines<T extends HexFilterLine>(
  lines: readonly T[],
  mode: HexDisplayFilter,
): T[] {
  if (mode === 'diff') return lines.filter((l) => hexLineHasDiff(l.status));
  if (mode === 'same') return lines.filter((l) => !hexLineHasDiff(l.status));
  return [...lines];
}

export function hexAlignModeLabel(mode: HexAlignMode): string {
  return mode === 'full' ? '完全对齐' : mode === 'fast' ? '快速对齐' : '无对齐';
}
