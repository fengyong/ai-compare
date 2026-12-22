import type { AlignedRow } from './alignment';
import { computeFolds, equalRuns, runCollapsible, type FoldRange } from './folding';

export type TextDisplayFilterMode = 'context' | 'all' | 'diff' | 'same';

/** 非等值连续段（用于“仅相同”隐藏差异块；runKey 取负值避免与等值 runKey 冲突） */
function diffRuns(rows: AlignedRow[]): Array<{ firstRow: number; lastRow: number; key: number }> {
  const out: Array<{ firstRow: number; lastRow: number; key: number }> = [];
  let start = -1;
  for (let i = 0; i <= rows.length; i++) {
    const isDiff = i < rows.length && rows[i].status !== 'equal';
    if (isDiff && start < 0) start = i;
    if (!isDiff && start >= 0) {
      out.push({ firstRow: start, lastRow: i - 1, key: -1 - start });
      start = -1;
    }
  }
  return out;
}

/** 切换显示过滤预设时的默认折叠键集合（与折叠按钮共用 collapsedKeys 通道） */
export function seedCollapsedForMode(
  rows: AlignedRow[],
  mode: TextDisplayFilterMode,
  contextRows: number,
): Set<number> {
  if (mode === 'all') return new Set();
  if (mode === 'context') {
    const s = new Set<number>();
    for (const r of equalRuns(rows)) if (runCollapsible(r, contextRows)) s.add(r.key);
    return s;
  }
  if (mode === 'diff') return new Set(equalRuns(rows).map((r) => r.key));
  return new Set(diffRuns(rows).map((r) => r.key));
}

/** 显示过滤 + 手动折叠统一计算隐藏区间（FoldRange 与 cmDecorations 完全兼容） */
export function computeDisplayFolds(
  rows: AlignedRow[],
  mode: TextDisplayFilterMode,
  contextRows: number,
  collapsedKeys: Set<number>,
): FoldRange[] {
  if (mode === 'all') return [];
  if (mode === 'context') return computeFolds(rows, contextRows, collapsedKeys);
  if (mode === 'diff') {
    const out: FoldRange[] = [];
    for (const r of equalRuns(rows)) {
      if (!collapsedKeys.has(r.key)) continue;
      const fromRow = r.firstRow + contextRows;
      const toRow = r.lastRow - contextRows;
      if (fromRow <= toRow) out.push({ fromRow, toRow, runKey: r.key });
    }
    return out;
  }
  const out: FoldRange[] = [];
  for (const r of diffRuns(rows)) {
    if (collapsedKeys.has(r.key))
      out.push({ fromRow: r.firstRow, toRow: r.lastRow, runKey: r.key });
  }
  return out;
}

export type TextLineTransformKind = 'stripTrailing' | 'spacesToTabs' | 'tabsToSpaces';

/** 行内容转换（纯函数，保持行数不变，保证行补丁映射与撤销安全） */
export function transformLines(
  lines: readonly string[],
  kind: TextLineTransformKind,
  tabSize = 4,
): string[] {
  const unit = ' '.repeat(Math.max(1, tabSize));
  switch (kind) {
    case 'stripTrailing':
      return lines.map((l) => l.replace(/[ \t]+$/g, ''));
    case 'spacesToTabs':
      return lines.map((l) => {
        const m = /^[ \t]+/.exec(l);
        if (!m) return l;
        const prefix = m[0].replace(/\t/g, unit);
        const count = Math.floor(prefix.length / tabSize);
        const rem = prefix.length % tabSize;
        return '\t'.repeat(count) + ' '.repeat(rem) + l.slice(m[0].length);
      });
    case 'tabsToSpaces':
      return lines.map((l) => l.replace(/\t/g, unit));
  }
}
