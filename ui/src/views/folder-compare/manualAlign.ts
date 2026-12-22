import type { DirRow } from '../../protocol/types';

export type AlignPaneSide = 'left' | 'right';

/** 手动对齐两步点选状态：已点选的源行所在侧与索引 rel 键 */
export interface ManualAlignPick {
  side: AlignPaneSide;
  key: string;
  label: string;
}

/**
 * 引擎 DirSessionModel::align/unalign 的 st.index 以 rel 相对路径为键（不是平铺消歧 id）。
 * 左行优先 leftPath，右行优先 rightPath；回退 id（树形非平铺时 id === rel）。
 */
export function rowKeyForSide(row: DirRow, side: AlignPaneSide): string {
  const p = side === 'left' ? row.leftPath : row.rightPath;
  return p ?? row.id;
}

/** 解除对齐可传任一侧真实 rel（引擎 pair_roles 自动定位配对双方） */
export function unalignKeyForRow(row: DirRow): string {
  return row.leftPath ?? row.rightPath ?? row.id;
}

/**
 * 由源起点与当前点击行构造 dir/align 参数；跨侧/参数合法性在客户端先行提示，
 * 同父/孤立文件等业务约束由引擎 merge_pair 校验并返回具体中文错误。
 */
export function buildManualAlignParams(
  pick: ManualAlignPick,
  targetSide: AlignPaneSide,
  targetRow: DirRow,
): { left: string; right: string } | { error: string } {
  if (pick.side === targetSide) {
    return { error: '请点击另一侧窗格中的目标行（或按 Esc 取消手动对齐）' };
  }
  if (targetRow.kind !== 'file') {
    return { error: '手动对齐仅支持文件项（目录请保持同名树形对齐）' };
  }
  const targetKey = rowKeyForSide(targetRow, targetSide);
  const left = pick.side === 'left' ? pick.key : targetKey;
  const right = pick.side === 'right' ? pick.key : targetKey;
  if (left === right) {
    return { error: '不能将同一行与自身手动对齐' };
  }
  return { left, right };
}

/** 构造只含 left/right（供 RPC 使用）的干净参数 */
