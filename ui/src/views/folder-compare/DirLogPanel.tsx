/**
 * 文件夹比较的底部操作日志（BC 版式对齐）。
 *
 * BC5 的文件夹比较窗口底部有一块带边框的**操作日志**区，逐行记录带时间戳的
 * 事件（加载比较 / 快速刷新 / 「成功比较 13,612 个项目。在 3.48 秒内完成。」），
 * 左侧还有一个齿轮按钮。本项目原先只有一行状态栏，扫描过程与结果无处可查。
 */

import { S } from '../../strings';

export interface DirLogEntry {
  id: number;
  /** 显示用时间戳（YYYY/M/D HH:mm:ss） */
  time: string;
  text: string;
}

/** 本地时间戳（BC 同款格式：2026/12/9 18:24:35） */
export function formatLogTime(d: Date): string {
  const m = d.getMonth() + 1;
  const day = d.getDate();
  const pad = (n: number): string => (n < 10 ? `0${n}` : String(n));
  return `${d.getFullYear()}/${m}/${day} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(
    d.getSeconds(),
  )}`;
}

export function DirLogPanel({
  entries,
  onClear,
  onSettings,
}: {
  entries: readonly DirLogEntry[];
  onClear(): void;
  onSettings?(): void;
}) {
  return (
    <div className="aic-dir-log">
      <div className="aic-dir-log-head">
        {onSettings && (
          <button
            type="button"
            className="aic-dir-log-gear"
            title={S.folder.logSettings}
            onClick={onSettings}
            aria-label={S.folder.logSettings}
          >
            ⚙
          </button>
        )}
        <button type="button" className="aic-dir-log-clear" onClick={onClear}>
          {S.folder.logClear}
        </button>
      </div>
      <div className="aic-dir-log-body">
        {entries.length === 0 ? (
          <div className="aic-dir-log-line dim">{S.folder.logEmpty}</div>
        ) : (
          entries.map((e) => (
            <div key={e.id} className="aic-dir-log-line">
              <span className="aic-dir-log-time">{e.time}</span>
              <span className="aic-dir-log-text">{e.text}</span>
            </div>
          ))
        )}
      </div>
    </div>
  );
}
