/**
 * @vitest-environment jsdom
 */
import { describe, expect, it, vi } from 'vitest';
import {
  elementAtPosition,
  firstPathOf,
  paneSideOf,
  resolveDropTarget,
  resolveDropTargetAt,
  toCssPosition,
} from './nativeDrop';

/**
 * 原生拖放通道的纯判定层。
 *
 * 真机上系统文件拖放只在 Tauri 原生通道里可见（DOM drop 不派发），因此这里的
 * 判定错了就是「拖到哪侧换哪侧」整体错位：物理像素没换算会判到偏右下的窗格，
 * 落点判定失败还瞎猜会把目录换到错误的一侧。
 */
describe('lib/nativeDrop 坐标换算', () => {
  it('按除数换算成 CSS 像素（macOS 除数=1，Windows 除数=缩放比）', () => {
    expect(toCssPosition({ x: 200, y: 100 }, 2)).toEqual({ x: 100, y: 50 });
    expect(toCssPosition({ x: 200, y: 100 }, 1)).toEqual({ x: 200, y: 100 });
    expect(toCssPosition({ x: 3, y: 5 }, 3)).toEqual({ x: 1, y: 5 / 3 });
  });

  it('位置缺失或非法 → null（不猜落点）', () => {
    expect(toCssPosition(undefined, 2)).toBeNull();
    expect(toCssPosition({ x: NaN, y: 0 }, 2)).toBeNull();
    expect(toCssPosition({ x: 0, y: Infinity }, 2)).toBeNull();
  });

  it('scaleFactor 非法（0/负）按 1 处理，避免整窗偏移', () => {
    expect(toCssPosition({ x: 10, y: 20 }, 0)).toEqual({ x: 10, y: 20 });
    expect(toCssPosition({ x: 10, y: 20 }, -2)).toEqual({ x: 10, y: 20 });
  });

  it('elementAtPosition 用换算后的 CSS 像素命中元素', () => {
    const el = document.createElement('div');
    const orig = (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
    const spy = vi.fn(() => el);
    (document as unknown as { elementFromPoint: unknown }).elementFromPoint = spy;
    try {
      expect(elementAtPosition({ x: 200, y: 100 }, 2)).toBe(el);
      expect(spy).toHaveBeenCalledWith(100, 50);
    } finally {
      (document as unknown as { elementFromPoint: unknown }).elementFromPoint = orig;
    }
  });

  it('elementFromPoint 不可用时返回 null（不猜落点）', () => {
    const orig = (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
    delete (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
    try {
      expect(elementAtPosition({ x: 10, y: 10 }, 1)).toBeNull();
    } finally {
      (document as unknown as { elementFromPoint: unknown }).elementFromPoint = orig;
    }
  });
});

describe('lib/nativeDrop 落点归属', () => {
  it('落点在子元素上时向上冒泡找到带 data-side 的祖先', () => {
    const pane = document.createElement('div');
    pane.setAttribute('data-side', 'right');
    const inner = document.createElement('span');
    pane.appendChild(inner);
    document.body.appendChild(pane);
    const target = resolveDropTarget(inner);
    expect(target.side).toBe('right');
    expect(paneSideOf(target)).toBe('right');
  });

  it('同时读 data-side 与 data-drop-kind（首页按类型大按钮落点）', () => {
    const btn = document.createElement('button');
    btn.setAttribute('data-drop-kind', 'text-compare');
    const inner = document.createElement('span');
    btn.appendChild(inner);
    document.body.appendChild(btn);
    const target = resolveDropTarget(inner);
    expect(target.kind).toBe('text-compare');
    expect(target.side).toBeUndefined();
  });

  it('无标记元素 → side/kind 均 undefined（不猜落点）', () => {
    const el = document.createElement('div');
    document.body.appendChild(el);
    const target = resolveDropTarget(el);
    expect(target.side).toBeUndefined();
    expect(target.kind).toBeUndefined();
    expect(paneSideOf(target)).toBeNull();
  });

  it('paneSideOf 只认 left/right，其它值一律 null', () => {
    expect(paneSideOf({ side: 'left', element: null })).toBe('left');
    expect(paneSideOf({ side: 'right', element: null })).toBe('right');
    expect(paneSideOf({ side: 'top', element: null })).toBeNull();
    expect(paneSideOf({ element: null })).toBeNull();
  });

  it('resolveDropTarget(null) → 空归属', () => {
    expect(resolveDropTarget(null)).toEqual({ element: null });
  });
});

describe('lib/nativeDrop 落点归属（原生坐标入口）', () => {
  const withElementFromPoint = (
    fn: (x: number, y: number) => Element | null,
    body: () => void,
  ): void => {
    const orig = (document as unknown as { elementFromPoint?: unknown }).elementFromPoint;
    (document as unknown as { elementFromPoint: unknown }).elementFromPoint = vi.fn(fn);
    try {
      body();
    } finally {
      (document as unknown as { elementFromPoint: unknown }).elementFromPoint = orig;
    }
  };

  it('主规则命中带标记元素时直接采纳', () => {
    const pane = document.createElement('div');
    pane.setAttribute('data-side', 'left');
    document.body.appendChild(pane);
    withElementFromPoint(
      () => pane,
      () => {
        const target = resolveDropTargetAt({ x: 100, y: 100 });
        expect(target.side).toBe('left');
      },
    );
  });

  it('主规则落空、另一种单位命中带标记元素时才采纳（单位判错的自愈）', () => {
    const pane = document.createElement('div');
    pane.setAttribute('data-side', 'right');
    document.body.appendChild(pane);
    // 主规则（除数=1）落在空白处；另一种解释（÷dpr）才命中窗格
    withElementFromPoint(
      (x) => (x >= 100 ? pane : null),
      () => {
        const target = resolveDropTargetAt({ x: 200, y: 100 });
        expect(target.side).toBe('right');
      },
    );
  });

  it('两种解释都落空 → 不猜（side 为空）', () => {
    withElementFromPoint(
      () => null,
      () => {
        const target = resolveDropTargetAt({ x: 200, y: 100 });
        expect(target.side).toBeUndefined();
        expect(paneSideOf(target)).toBeNull();
      },
    );
  });
});

describe('lib/nativeDrop 路径提取', () => {
  it('空列表 → null', () => {
    expect(firstPathOf(undefined)).toBeNull();
    expect(firstPathOf([])).toBeNull();
  });

  it('取第一个非空路径并去空白', () => {
    expect(firstPathOf(['  ', '/tmp/a', '/tmp/b'])).toBe('/tmp/a');
    expect(firstPathOf(['/tmp/a '])).toBe('/tmp/a');
  });

  it('全部为空 → null', () => {
    expect(firstPathOf(['', '   '])).toBeNull();
  });
});
