/**
 * 系统文件拖放（Tauri 原生通道）。
 *
 * 为什么需要它：在 Tauri WebView 里，浏览器 DOM 的 onDrop / onDragOver 对
 * **操作系统级文件拖放**不触发——原生窗口层在 WebView 看到事件之前就把拖放
 * 截走了。Tauri 官方因此提供 Webview.onDragDropEvent，其 payload 直接给出
 * **文件系统绝对路径**（不是 File 对象、没有字节内容）。
 *
 * 落点判定：原生事件带 position，用 document.elementFromPoint(x, y) 反查
 * 落点元素，再由元素上的 data-side 等属性判定归属（哪一侧窗格 / 哪种会话
 * 类型）。position 的单位随平台而异（见 nativePositionDivisor），换算错了
 * 会把落点判到别的窗格。elementFromPoint 落空时**不猜**——判不出侧就交给
 * 调用方决定兜底，绝不把目录换到错误的一侧。
 *
 * 浏览器 mock 模式（pnpm dev，无 Tauri）：原生事件不存在，只有 DOM 事件可用，
 * 因此两条通道并存，由 isTauriRuntime() 决定走哪条。
 */

import { isTauriRuntime } from './env';

/** 原生拖放事件负载（与 Tauri webview.d.ts 的 DragDropEvent 对齐） */
export interface NativeDragDropPayload {
  type: 'enter' | 'over' | 'drop' | 'leave';
  paths?: string[];
  position?: { x: number; y: number };
}

/** 落点归属：元素上标记的属性值 */
export interface DropTarget {
  /** 落点元素的 data-side（left/right）或其它业务标记 */
  side?: string;
  /** 落点元素上的 data-drop-kind（用于首页按类型打开） */
  kind?: string;
  /** 落点元素本身（用于自定义判定） */
  element: Element | null;
}

/**
 * 原生 position 的**单位随平台而异**（wry 各平台实现不同；Tauri 的类型名
 * PhysicalPosition 在 macOS/Linux 上与实际单位并不一致）：
 * - macOS：wry 取 NSView 的**点坐标**（逻辑像素），并按视图高度翻转 y →
 *   与 CSS 像素 1:1，**不能**再除以 devicePixelRatio（否则落点会偏到左上半屏）；
 * - Linux(GTK)：GTK 控件坐标（逻辑像素）→ 1:1；
 * - Windows：ScreenToClient 给的是**设备像素**（物理像素）→ 要除以缩放比。
 */
export function nativePositionDivisor(): number {
  if (typeof navigator === 'undefined') return 1;
  const ua = navigator.userAgent ?? '';
  if (/Windows/i.test(ua)) {
    const dpr = typeof window !== 'undefined' ? window.devicePixelRatio : 1;
    return dpr > 0 ? dpr : 1;
  }
  return 1;
}

/**
 * 物理像素 → CSS 像素（elementFromPoint 的坐标系）。
 *
 * divisor 是「除数」：macOS/Linux 传 1（原生坐标已是 CSS 像素），
 * Windows 传 devicePixelRatio（原生坐标是设备像素）。
 */
export function toCssPosition(
  position: { x: number; y: number } | undefined,
  divisor = nativePositionDivisor(),
): { x: number; y: number } | null {
  if (!position) return null;
  const { x, y } = position;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  const d = divisor > 0 ? divisor : 1;
  return { x: x / d, y: y / d };
}

/**
 * 落点坐标 → 落点元素。
 *
 * 注意：原生事件的 position 单位随平台而异，须先经 toCssPosition 换算，
 * 才能与 document.elementFromPoint 的坐标系对齐。
 */
export function elementAtPosition(
  position: { x: number; y: number } | undefined,
  divisor?: number,
): Element | null {
  const css = toCssPosition(position, divisor);
  if (!css) return null;
  if (typeof document === 'undefined') return null;
  try {
    return document.elementFromPoint(css.x, css.y);
  } catch {
    return null;
  }
}

/**
 * 落点元素 → 归属信息。
 *
 * 优先读元素自身的 data-side / data-drop-kind；落在子元素上时向上冒泡
 * 找最近的带标记祖先（落点通常是文字/图标等子节点）。
 */
export function resolveDropTarget(element: Element | null): DropTarget {
  if (!element) return { element: null };
  let cur: Element | null = element;
  let side: string | undefined;
  let kind: string | undefined;
  while (cur) {
    if (side === undefined) {
      const s = cur.getAttribute('data-side');
      if (s) side = s;
    }
    if (kind === undefined) {
      const k = cur.getAttribute('data-drop-kind');
      if (k) kind = k;
    }
    if (side !== undefined && kind !== undefined) break;
    cur = cur.parentElement;
  }
  return { side, kind, element };
}

/**
 * 落点归属的纯判定（便于单测）：左右侧窗格。
 *
 * side 必须是 'left' / 'right'，其它值（含 undefined）视为「不属任何一侧」，
 * 由调用方决定兜底策略——不能瞎猜，否则会把目录换到错误的一侧。
 */
export function paneSideOf(target: DropTarget): 'left' | 'right' | null {
  return target.side === 'left' || target.side === 'right' ? target.side : null;
}

/** 另一种单位解释的除数（主规则失效时的兜底探测用） */
function alternativeDivisor(primary: number): number {
  const dpr = typeof window !== 'undefined' ? window.devicePixelRatio : 1;
  const ratio = dpr > 0 ? dpr : 1;
  if (primary === 1) return ratio > 1 ? ratio : 1;
  return 1;
}

/**
 * 原生坐标 → 落点归属（含「另一种单位」的兜底探测）。
 *
 * 主规则按平台换算；若按主规则没命中任何带标记的元素，再试另一种单位
 * （÷dpr / 不除）。**只在另一种解释命中带标记元素时**才采纳——落点判不出侧
 * 时必须「不猜」，否则会把目录换到错误的一侧。
 */
export function resolveDropTargetAt(position: { x: number; y: number } | undefined): DropTarget {
  const divisor = nativePositionDivisor();
  const primary = resolveDropTarget(elementAtPosition(position, divisor));
  if (primary.side !== undefined || primary.kind !== undefined) return primary;
  const alt = alternativeDivisor(divisor);
  if (alt === divisor) return primary;
  const altTarget = resolveDropTarget(elementAtPosition(position, alt));
  if (altTarget.side !== undefined || altTarget.kind !== undefined) return altTarget;
  return primary;
}

/** 拖入的路径列表 → 第一个路径（目录拖放场景只取一个；多拖取第一个） */
export function firstPathOf(paths: string[] | undefined): string | null {
  if (!paths || paths.length === 0) return null;
  const p = paths.find((x) => typeof x === 'string' && x.trim() !== '');
  return p ? p.trim() : null;
}

/** 路径类型（与 Rust 侧 drop_probe_path 的返回值对齐） */
export type DropPathKind = 'dir' | 'file' | 'other' | 'missing';

/**
 * 探测拖入路径的类型（仅 Tauri 运行时可用）。
 *
 * 系统拖放只给路径不给类型，而拖放换比较对象必须先判类型：目录才能当基文件
 * 夹，普通文件才能作文本比较的一侧。判错会把会话换成一个跑不起来的路径。
 *
 * 浏览器 mock 模式没有该通道 → 返回 null（调用方按「不校验」处理）。
 */
export async function probePathKind(path: string): Promise<DropPathKind | null> {
  if (!isTauriRuntime()) return null;
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    const kind = await invoke<string>('drop_probe_path', { path });
    if (kind === 'dir' || kind === 'file' || kind === 'other' || kind === 'missing') return kind;
    return null;
  } catch {
    return null;
  }
}

/**
 * 挂载原生拖放监听（仅 Tauri 运行时）。
 *
 * @param onDrop 落点处理：收到路径列表与落点归属
 * @param onHover 悬停变化：用于拖放高亮
 * @param onLeave 拖出窗口：用于撤掉拖放高亮
 * @returns 取消监听函数
 */
export async function subscribeNativeDragDrop(
  onDrop: (paths: string[], target: DropTarget) => void,
  onHover?: (paths: string[], target: DropTarget) => void,
  onLeave?: () => void,
): Promise<() => void> {
  if (!isTauriRuntime()) return () => {};

  let dispose: (() => void) | null = null;
  let cancelled = false;

  const { getCurrentWebview } = await import('@tauri-apps/api/webview');
  // 只有「enter」事件带路径（over 只带坐标）：用这个标志区分「拖的是文件」
  // 与「拖的是别的东西」（拖文本等也会触发原生 drag 事件，不该高亮窗格）。
  let fileDrag = false;
  const unlisten = await getCurrentWebview().onDragDropEvent((event) => {
    const payload = event.payload as NativeDragDropPayload;
    const paths = payload.paths ?? [];
    const target = resolveDropTargetAt(payload.position);
    if (payload.type === 'drop') {
      fileDrag = false;
      onDrop(paths, target);
    } else if (payload.type === 'leave') {
      fileDrag = false;
      onLeave?.();
    } else if (payload.type === 'enter') {
      fileDrag = paths.length > 0;
      if (fileDrag) onHover?.(paths, target);
    } else if (payload.type === 'over') {
      if (fileDrag) onHover?.(paths, target);
    }
  });
  dispose = unlisten;
  if (cancelled) dispose();

  return () => {
    cancelled = true;
    dispose?.();
    dispose = null;
  };
}
