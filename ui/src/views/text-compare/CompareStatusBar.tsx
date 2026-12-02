import type { AlignedRow } from './alignment';
import type { LineDetailsCursor } from './LineDetailsPanel';

export interface CompareStatusBarProps {
  cursor: LineDetailsCursor;
  aligned: AlignedRow | null;
  left: string;
  right: string;
  diffCount: number;
  /** 当前行是否重要差异（用于右侧当前状态） */
  important: boolean;
  /** 整个比较是否含重要差异（用于底部统计） */
  hasImportantDiff: boolean;
  loadMs: number | null;
}

export function currentLineState(row: AlignedRow | null, important: boolean): string {
  if (!row) return '就绪';
  if (row.status === 'inserted') return '插入';
  if (row.status === 'deleted') return '删除';
  if (row.status === 'absent') return '单侧缺行';
  if (row.status === 'changed') return important ? '重要差异' : '次要差异';
  return '相同';
}

/** BC 文本比较底部常驻栏：左右当前行 + 差异统计 + 当前行状态。 */
export function CompareStatusBar({
  cursor,
  aligned,
  left,
  right,
  diffCount,
  important,
  hasImportantDiff,
  loadMs,
}: CompareStatusBarProps) {
  const state = currentLineState(aligned, important);
  return (
    <div className="aic-compare-statusbar" role="status" aria-label="比较状态">
      <div className="aic-compare-current-lines">
        <div className="aic-compare-current-line" data-side="left">
          <span className="line-no">
            {aligned?.leftLine === undefined ? '—' : aligned.leftLine + 1}
          </span>
          <code>{left || ' '}</code>
        </div>
        <div className="aic-compare-current-line" data-side="right">
          <span className="line-no">
            {aligned?.rightLine === undefined ? '—' : aligned.rightLine + 1}
          </span>
          <code>{right || ' '}</code>
        </div>
      </div>
      <div className="aic-compare-summary">
        <span>
          <b>{diffCount}</b> 个差异部分
        </span>
        <span className={hasImportantDiff ? 'important' : ''}>
          {hasImportantDiff ? '重要差异' : diffCount > 0 ? '次要差异' : '无差异'}
        </span>
        {loadMs !== null && <span>加载时间： {(loadMs / 1000).toFixed(2)} 秒</span>}
        <span className="spacer" />
        <span className={`aic-compare-state state-${aligned?.status ?? 'equal'}`}>{state}</span>
        <span className="aic-compare-cursor">
          {cursor.side === 'left' ? '左' : '右'} {cursor.row + 1}:{cursor.col + 1}
        </span>
      </div>
    </div>
  );
}
