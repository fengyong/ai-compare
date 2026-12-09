/**
 * 基文件夹路径栏（BC 版式对齐）：每侧一个「可编辑下拉框（combo）」。
 *
 * BC5 的文件夹比较把两侧基路径放在工具栏上，每个都是 combo box：
 * - 框内**直接输入**路径，回车提交；
 * - 右侧 ▼ 列出**最近使用过的路径**（目录与文件都在同一份历史里），点选即用；
 * - 旁边的 ↑ = 上一级目录。
 *
 * 提交语义对齐 BC：**就地重比较**（换这一侧的基文件夹并重开比较），
 * 不新开标签 —— 新开标签是 BC 的「新建会话」，不是改路径。
 *
 * 路径是否存在/是否为目录由调用方校验（引擎要求基路径必须是目录），
 * 本组件只负责输入与历史选择。
 */

import { useEffect, useRef, useState } from 'react';
import { S } from '../../strings';
import { probePathKind } from '../../lib/nativeDrop';
import { PathIcon, type PathIconKind } from './rowIcons';

export interface BasePathBarProps {
  left: string;
  right: string;
  /** 最近使用过的路径（按侧）：目录与文件都可能出现在同一列表里 */
  history: { left: string[]; right: string[] };
  /** 提交某一侧的新路径（就地重比较）；实现方负责存在性/目录校验 */
  onSetPath(side: 'left' | 'right', path: string): void;
  /** 交换左右基文件夹（就地） */
  onSwap(): void;
}

export function parentPath(p: string): string {
  const root = p.startsWith('/') || p.startsWith('\\');
  const segs = p.split(/[\\/]+/).filter((s) => s.length > 0);
  if (segs.length === 0) return p;
  const rest = segs.slice(0, -1);
  if (root) return rest.length === 0 ? '/' : `/${rest.join('/')}`;
  return rest.join('/');
}

/** 路径类型探测（浏览器 mock 环境下返回 null = 不校验） */
function toIconKind(kind: Awaited<ReturnType<typeof probePathKind>>): PathIconKind {
  if (kind === 'dir') return 'dir';
  if (kind === 'file') return 'file';
  if (kind === 'other') return 'other';
  if (kind === 'missing') return 'missing';
  return 'unknown';
}

/** 某一侧的 combo（输入框 + 历史下拉） */
function PathCombo({
  side,
  value,
  entries,
  onCommit,
}: {
  side: 'left' | 'right';
  value: string;
  entries: string[];
  onCommit(path: string): void;
}) {
  const [draft, setDraft] = useState(value);
  const [open, setOpen] = useState(false);
  const [kinds, setKinds] = useState<Record<string, PathIconKind>>({});
  const wrapRef = useRef<HTMLSpanElement>(null);

  // 外部路径变化（换了基文件夹 / 交换侧）→ 草稿跟随
  useEffect(() => {
    setDraft(value);
  }, [value]);

  // 下拉打开时探测每个历史条目的类型（目录/文件），供图标区分
  useEffect(() => {
    if (!open || entries.length === 0) return;
    let cancelled = false;
    void (async () => {
      const probed = await Promise.all(
        entries.map(async (p) => {
          const kind = await probePathKind(p);
          return [p, toIconKind(kind)] as const;
        }),
      );
      if (cancelled) return;
      setKinds((prev) => {
        const next = { ...prev };
        for (const [p, k] of probed) next[p] = k;
        return next;
      });
    })();
    return () => {
      cancelled = true;
    };
  }, [open, entries]);

  // 点击别处关闭下拉
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      if (wrapRef.current && !wrapRef.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open]);

  const commit = (): void => {
    const v = draft.trim();
    if (!v) {
      setDraft(value);
      return;
    }
    onCommit(v);
  };

  const sideLabel = side === 'left' ? S.folder.pathLeft : S.folder.pathRight;

  return (
    <span className="aic-path-combo" ref={wrapRef}>
      <span className="aic-path-combo-tag">{sideLabel}</span>
      <input
        className="aic-path-combo-input"
        value={draft}
        aria-label={sideLabel}
        placeholder={S.folder.pathPlaceholder}
        spellCheck={false}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            setOpen(false);
            commit();
          } else if (e.key === 'Escape') {
            setDraft(value);
            setOpen(false);
          }
        }}
        onFocus={() => setOpen(false)}
        onBlur={() => setDraft(value)}
      />
      <button
        type="button"
        className={`aic-path-combo-btn${open ? ' on' : ''}`}
        title={S.folder.pathHistory}
        aria-label={`${sideLabel}${S.folder.pathHistory}`}
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M3.4 6.2 8 10.6l4.6-4.4" />
        </svg>
      </button>
      <button
        type="button"
        className="aic-path-combo-btn"
        title={S.folder.pathUp}
        aria-label={`${sideLabel}${S.folder.pathUp}`}
        onClick={() => onCommit(parentPath(value))}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M8 12.6V3.8M4.2 7.4 8 3.6l3.8 3.8" />
        </svg>
      </button>
      {open && (
        <span className="aic-path-combo-menu" role="listbox" aria-label={S.folder.pathHistory}>
          <span className="aic-path-combo-menu-title">{S.folder.pathHistory}</span>
          {entries.length === 0 ? (
            <span className="aic-path-combo-menu-empty">{S.folder.pathHistoryEmpty}</span>
          ) : (
            entries.map((p) => (
              <button
                key={p}
                type="button"
                role="option"
                aria-selected={p === value}
                className={`aic-path-combo-item${p === value ? ' current' : ''}`}
                title={p}
                onClick={() => {
                  setOpen(false);
                  setDraft(p);
                  onCommit(p);
                }}
              >
                <PathIcon kind={kinds[p] ?? 'unknown'} />
                {/* LRM（U+200E）：CSS 用 direction:rtl 让长路径从尾部截断，
                    没有它时开头的 "/" 会被 bidi 挪到行尾 */}
                <span className="p">{`\u200e${p}`}</span>
              </button>
            ))
          )}
        </span>
      )}
    </span>
  );
}

export function BasePathBar({ left, right, history, onSetPath, onSwap }: BasePathBarProps) {
  return (
    <span className="aic-path-bar">
      <PathCombo
        side="left"
        value={left}
        entries={history.left}
        onCommit={(p) => onSetPath('left', p)}
      />
      <PathCombo
        side="right"
        value={right}
        entries={history.right}
        onCommit={(p) => onSetPath('right', p)}
      />
      <button
        type="button"
        className="aic-path-combo-btn"
        title={S.folder.pathSwap}
        aria-label={S.folder.pathSwap}
        onClick={onSwap}
      >
        <svg viewBox="0 0 16 16" aria-hidden="true">
          <path d="M2.8 5.4h8.6M9.2 3.2l2.2 2.2-2.2 2.2M13.2 10.6H4.6M6.8 8.4 4.6 10.6l2.2 2.2" />
        </svg>
      </button>
    </span>
  );
}
