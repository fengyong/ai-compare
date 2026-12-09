/**
 * 系统文件拖放的视图接入（文件夹比较 / 文本比较共用）。
 *
 * 机制要点（Tauri WebView）：
 * - 浏览器 DOM 的 onDrop 对 **操作系统级文件拖放**不触发（原生窗口层先截走），
 *   因此真机必须走 Webview.onDragDropEvent（payload 直接给绝对路径）；
 * - 浏览器 mock 模式（pnpm dev）没有原生事件，只有 DOM 事件可用；
 *   故两条通道并存，由 isTauriRuntime() 决定走哪条。
 *
 * 落点归属：原生事件带 position，用 elementFromPoint 反查落点元素，
 * 再由元素的 data-side 判定是左窗格还是右窗格。elementFromPoint 落空
 * （落点在窗格外/元素已卸载）时**不猜**，由调用方决定兜底。
 */

import { useEffect, useRef, useState } from 'react';
import {
  firstPathOf,
  paneSideOf,
  subscribeNativeDragDrop,
  type DropTarget,
} from '../../lib/nativeDrop';
import { isTauriRuntime } from '../../lib/env';

export interface UsePaneDropOptions {
  /** 落点落在某侧窗格时的处理；side 为 left/right */
  onDropOnPane(side: 'left' | 'right', path: string): void;
  /** 落点未落在任何窗格时的处理（可省略＝忽略） */
  onDropOutside?(path: string): void;
  /** 拖放悬停状态变化（用于高亮） */
  onHoverChange?(side: 'left' | 'right' | null): void;
}

export interface PaneDropState {
  /** 当前悬停高亮的窗格（null＝不高亮） */
  hoverSide: 'left' | 'right' | null;
}

/**
 * 窗格拖放接入。
 *
 * 浏览器 mock 模式下的 DOM 通道靠 data-side 属性判定落点；原生通道用
 * elementFromPoint 反查——两者最终都归一到同一个「落到哪一侧」的判定。
 */
export function usePaneDrop(opts: UsePaneDropOptions): PaneDropState {
  const [hoverSide, setHoverSide] = useState<'left' | 'right' | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;

  // ---- 原生通道（Tauri 真机）----
  useEffect(() => {
    if (!isTauriRuntime()) return;
    let dispose: (() => void) | null = null;
    let cancelled = false;
    void subscribeNativeDragDrop(
      (paths, target) => {
        const path = firstPathOf(paths);
        if (!path) return;
        const side = paneSideOf(target);
        if (side) optsRef.current.onDropOnPane(side, path);
        else optsRef.current.onDropOutside?.(path);
        setHoverSide(null);
      },
      (_paths, target) => {
        setHoverSide(paneSideOf(target));
      },
    ).then((unlisten) => {
      if (cancelled) unlisten();
      else dispose = unlisten;
    });
    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  // ---- DOM 通道（浏览器 mock 模式）----
  useEffect(() => {
    if (isTauriRuntime()) return;
    const onDragOver = (e: DragEvent): void => {
      // 不阻止默认行为的话浏览器不会派发 drop
      if (e.dataTransfer?.types.includes('Files')) {
        e.preventDefault();
        const side = paneSideOf(readSideFromEvent(e));
        setHoverSide(side);
      }
    };
    const onDrop = (e: DragEvent): void => {
      const side = paneSideOf(readSideFromEvent(e));
      const path = firstPathOf(readPathsFromEvent(e));
      if (!path) return;
      e.preventDefault();
      if (side) optsRef.current.onDropOnPane(side, path);
      else optsRef.current.onDropOutside?.(path);
      setHoverSide(null);
    };
    const onDragLeave = (): void => setHoverSide(null);
    window.addEventListener('dragover', onDragOver);
    window.addEventListener('drop', onDrop);
    window.addEventListener('dragleave', onDragLeave);
    return () => {
      window.removeEventListener('dragover', onDragOver);
      window.removeEventListener('drop', onDrop);
      window.removeEventListener('dragleave', onDragLeave);
    };
  }, []);

  return { hoverSide };
}

/** DOM 事件 → 落点元素（浏览器 mock 通道） */
function readSideFromEvent(e: DragEvent): DropTarget {
  const el = e.target as Element | null;
  if (!el) return { element: null };
  let cur: Element | null = el;
  while (cur) {
    const s = cur.getAttribute('data-side');
    if (s) return { side: s, element: el };
    cur = cur.parentElement;
  }
  return { element: el };
}

/** DOM 事件 → 路径（浏览器 mock 通道：text/uri-list 或 text/plain） */
function readPathsFromEvent(e: DragEvent): string[] {
  const dt = e.dataTransfer;
  if (!dt) return [];
  const out: string[] = [];
  const uriList = safeGet(dt, 'text/uri-list');
  if (uriList) {
    for (const line of uriList.split('\n')) {
      const t = line.trim();
      if (!t || t.startsWith('#')) continue;
      out.push(toPath(t));
    }
  }
  if (out.length === 0) {
    const text = safeGet(dt, 'text/plain');
    if (text) {
      for (const line of text.split('\n')) {
        const t = line.trim();
        if (t) out.push(toPath(t));
      }
    }
  }
  return out;
}

function safeGet(dt: DataTransfer, type: string): string | undefined {
  try {
    const v = dt.getData(type);
    return v === '' ? undefined : v;
  } catch {
    return undefined;
  }
}

function toPath(raw: string): string {
  if (!raw.startsWith('file://')) return raw;
  try {
    let p = decodeURIComponent(raw.slice('file://'.length));
    if (p.startsWith('/') && /^\/[A-Za-z]:\//.test(p)) p = p.slice(1);
    return p;
  } catch {
    return raw;
  }
}
