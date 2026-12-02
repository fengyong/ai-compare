import { useMemo } from 'react';
import type { AlignedRow } from './alignment';
import {
  byteOffsetAtColumn,
  detailInlineMarks,
  formatAsciiByte,
  formatHexByte,
  lineDetailsLabel,
  lineHexBytes,
  type LineDetailsMode,
} from './lineDetailsModel';

export interface LineDetailsCursor {
  side: 'left' | 'right';
  row: number;
  col: number;
}

interface Props {
  cursor: LineDetailsCursor;
  aligned: AlignedRow | null;
  left: string;
  right: string;
  important: boolean;
  mode: LineDetailsMode;
  open: boolean;
  onMode(mode: LineDetailsMode): void;
  onToggle(): void;
}

function MarkedText({ text, marks }: { text: string; marks: Array<{ from: number; to: number }> }) {
  if (marks.length === 0) return <>{text || ' '}</>;
  const parts: React.ReactNode[] = [];
  let at = 0;
  marks.forEach((m, i) => {
    if (m.from > at) parts.push(text.slice(at, m.from));
    parts.push(
      <mark key={i} className="aic-line-detail-diff">
        {text.slice(m.from, m.to)}
      </mark>,
    );
    at = m.to;
  });
  if (at < text.length) parts.push(text.slice(at));
  return <>{parts.length > 0 ? parts : ' '}</>;
}

export function LineDetailsPanel({
  cursor,
  aligned,
  left,
  right,
  important,
  mode,
  open,
  onMode,
  onToggle,
}: Props) {
  const bytes = useMemo(() => lineHexBytes(left, right), [left, right]);
  const marks = useMemo(() => detailInlineMarks(left, right), [left, right]);
  const leftNo = aligned?.leftLine;
  const rightNo = aligned?.rightLine;
  const leftCol = cursor.side === 'left' ? cursor.col : 0;
  const rightCol = cursor.side === 'right' ? cursor.col : 0;
  const leftByte = byteOffsetAtColumn(left, leftCol);
  const rightByte = byteOffsetAtColumn(right, rightCol);

  return (
    <section className={`aic-line-details${open ? ' open' : ''}`} aria-label="行详细信息">
      <div className="aic-line-details-head">
        <button className="aic-line-details-toggle" onClick={onToggle} aria-expanded={open}>
          {open ? '▾' : '▸'} 行详细信息
        </button>
        {(['text', 'hex', 'align'] as const).map((m) => (
          <button
            key={m}
            className={`aic-line-details-tab${mode === m ? ' active' : ''}`}
            onClick={() => {
              onMode(m);
              if (!open) onToggle();
            }}
          >
            {lineDetailsLabel(m)}
          </button>
        ))}
        <span className="aic-line-details-position">
          {cursor.side === 'left' ? '左' : '右'} 行 {cursor.row + 1}，列 {cursor.col + 1}
        </span>
        <span className="spacer" />
        {aligned && (
          <span className={`aic-line-details-state${aligned.status !== 'equal' ? ' diff' : ''}`}>
            {aligned.status === 'equal'
              ? '相同'
              : aligned.status === 'changed'
                ? important
                  ? '重要差异'
                  : '不重要差异'
                : aligned.status === 'inserted'
                  ? '右侧新增'
                  : aligned.status === 'deleted'
                    ? '左侧删除'
                    : '单侧缺行'}
          </span>
        )}
      </div>
      {open && (
        <div className={`aic-line-details-body mode-${mode}`}>
          {mode === 'text' && (
            <div className="aic-line-detail-columns">
              <div className="aic-line-detail-line">
                <span className="line-no">{leftNo === undefined ? '—' : leftNo + 1}</span>
                <code>
                  <MarkedText text={left} marks={marks.left} />
                </code>
              </div>
              <div className="aic-line-detail-line">
                <span className="line-no">{rightNo === undefined ? '—' : rightNo + 1}</span>
                <code>
                  <MarkedText text={right} marks={marks.right} />
                </code>
              </div>
            </div>
          )}
          {mode === 'hex' && (
            <div className="aic-line-detail-columns hex">
              {(['left', 'right'] as const).map((side) => (
                <div className="aic-line-detail-line" key={side}>
                  <span className="line-no">{side === 'left' ? '左' : '右'}</span>
                  <code>
                    {bytes[side].map((b) => (
                      <span
                        key={b.offset}
                        className={`${b.changed ? 'changed' : ''}${b.offset === (side === 'left' ? leftByte : rightByte) ? ' current' : ''}`}
                        title={`偏移 0x${b.offset.toString(16).toUpperCase()}`}
                      >
                        {formatHexByte(b.byte)}
                      </span>
                    ))}
                  </code>
                  <code className="ascii">
                    {bytes[side].map((b) => (
                      <span key={b.offset} className={b.changed ? 'changed' : ''}>
                        {formatAsciiByte(b.byte)}
                      </span>
                    ))}
                  </code>
                </div>
              ))}
            </div>
          )}
          {mode === 'align' && (
            <div className="aic-line-detail-align">
              <div>
                <b>对齐状态</b>：{aligned?.status ?? '无'} · 段 {aligned?.sectionId ?? '—'}
              </div>
              <div>
                <b>左侧</b>：行 {leftNo === undefined ? '—' : leftNo + 1}，UTF-8 字节 {leftByte}
              </div>
              <div>
                <b>右侧</b>：行 {rightNo === undefined ? '—' : rightNo + 1}，UTF-8 字节 {rightByte}
              </div>
              <div>
                <b>重要性</b>：{important ? '重要' : '不重要'} · 字符位置按行内差异区间标记
              </div>
            </div>
          )}
        </div>
      )}
    </section>
  );
}
