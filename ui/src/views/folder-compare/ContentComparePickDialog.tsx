/**
 * BC 式「选择内容」前置对话框（FR-DIR-012 的两步流程）。
 *
 * BC 的内容比较是**两步**：默认快速比较只按大小/时间显示明显差异；用户选中
 * 若干项后点「比较内容」，BC 先弹一个前置对话框——标题「选择内容:」，左右各
 * 一份摘要（文件数 / 文件夹数 / 体积），下面三个互斥选项（CRC 比较 / 二进制
 * 比较 / 基于规则的比较），再是过滤说明与「在操作中包含隐藏的项目」勾选，
 * 最后「取消 / 开始」。点「开始」才真正执行比较。
 *
 * 本项目此前一步到位（直接用会话判据里的方法调引擎），少了这一步；此处按
 * BC 的版式补齐，并让用户在开始前明确选择比较方法。
 */

import type { ContentCompareMethod } from '../../protocol/types';
import { S } from '../../strings';

export interface ContentComparePickSide {
  /** 文件数 */
  files: number;
  /** 文件夹数 */
  folders: number;
  /** 体积（已格式化） */
  size: string;
}

export interface ContentComparePickState {
  /** 当前选择的方法（默认来自会话判据） */
  method: ContentCompareMethod;
  /** 切换方法（单选） */
  onMethodChange(method: ContentCompareMethod): void;
  /** 左侧摘要 */
  left: ContentComparePickSide;
  /** 右侧摘要 */
  right: ContentComparePickSide;
  /** 范围说明（已选 N 项 / 全部已配对文件） */
  scopeLabel: string;
  /** 「在操作中包含隐藏的项目」 */
  includeHidden: boolean;
  onIncludeHiddenChange(v: boolean): void;
  /**
   * 「开始」。隐藏项开关由对话框按**它当前的值**传出来——调用方若在自己
   * 的闭包里读，拿到的是打开对话框那一刻的旧值，用户刚勾的并不生效。
   */
  onStart(method: ContentCompareMethod, includeHidden: boolean): void;
  onCancel(): void;
}

const METHODS: readonly { key: ContentCompareMethod; label: string }[] = [
  { key: 'crc', label: S.folder.contentPickMethodCrc },
  { key: 'binary', label: S.folder.contentPickMethodBinary },
  { key: 'rulesBased', label: S.folder.contentPickMethodRules },
];

const cell: React.CSSProperties = {
  padding: '2px 8px',
  whiteSpace: 'nowrap',
  verticalAlign: 'top',
};

export function ContentComparePickDialog({ state }: { state: ContentComparePickState }) {
  const side = (s: ContentComparePickSide, title: string) => (
    <td style={cell}>
      <div style={{ fontWeight: 600 }}>{title}</div>
      <div className="dim" style={{ fontSize: 12 }}>
        {S.folder.contentPickSummary(s.files, s.folders, s.size)}
      </div>
    </td>
  );
  return (
    <div className="aic-modal-mask">
      <div
        className="aic-modal aic-dialog"
        role="dialog"
        aria-label={S.folder.contentPickTitle}
        style={{ width: 560, maxWidth: '94vw' }}
      >
        <h3 style={{ margin: '0 0 6px' }}>{S.folder.contentPickTitle}</h3>
        <table style={{ borderCollapse: 'collapse', marginBottom: 8 }}>
          <tbody>
            <tr>
              {side(state.left, S.folder.leftTag)}
              {side(state.right, S.folder.rightTag)}
            </tr>
          </tbody>
        </table>
        <p className="dim" style={{ margin: '0 0 8px', fontSize: 12 }}>
          {S.folder.contentPickAction} · {state.scopeLabel}
        </p>
        <div
          role="radiogroup"
          aria-label={S.folder.contentPickTitle}
          style={{ display: 'flex', flexDirection: 'column', gap: 4, marginBottom: 8 }}
        >
          {METHODS.map((m) => (
            <label
              key={m.key}
              style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}
            >
              <input
                type="radio"
                name="aic-content-method"
                value={m.key}
                checked={state.method === m.key}
                onChange={() => state.onMethodChange(m.key)}
              />
              <span>{m.label}</span>
            </label>
          ))}
        </div>
        <p className="dim" style={{ margin: '0 0 6px', fontSize: 12 }}>
          {S.folder.contentPickFilterNote}
        </p>
        <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 13 }}>
          <input
            type="checkbox"
            checked={state.includeHidden}
            onChange={(e) => state.onIncludeHiddenChange(e.target.checked)}
          />
          <span>{S.folder.contentPickIncludeHidden}</span>
        </label>
        <div className="aic-dialog-actions">
          <button onClick={state.onCancel}>{S.folder.contentPickCancel}</button>
          <button
            className="primary"
            onClick={() => state.onStart(state.method, state.includeHidden)}
          >
            {S.folder.contentPickStart}
          </button>
        </div>
      </div>
    </div>
  );
}
