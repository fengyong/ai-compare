import type { DirRow } from '../../protocol/types';

/** BC 目录“下一个/上一个差异”：相同项跳过，其余可见状态参与遍历。 */
export function isDirDiffRow(row: DirRow): boolean {
  return row.status !== 'same' && row.status !== 'dirSame';
}

export function nextDirDiffIndex(
  rows: readonly DirRow[],
  currentId: string | null,
  direction: 1 | -1,
): number {
  if (rows.length === 0) return -1;
  const diffs = rows.map((row, index) => ({ row, index })).filter(({ row }) => isDirDiffRow(row));
  if (diffs.length === 0) return -1;
  const current = currentId === null ? -1 : rows.findIndex((row) => row.id === currentId);
  if (direction === 1) {
    return diffs.find(({ index }) => index > current)?.index ?? diffs[0].index;
  }
  return (
    [...diffs].reverse().find(({ index }) => index < current)?.index ??
    diffs[diffs.length - 1].index
  );
}
