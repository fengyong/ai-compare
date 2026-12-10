// @vitest-environment jsdom
import { cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { usePaneDrop } from './usePaneDrop';

/**
 * 窗格拖放接线的 DOM 通道回归（浏览器 mock 模式）。
 *
 * 真机上系统文件拖放走 Tauri 原生通道（DOM drop 不派发），浏览器 mock 模式
 * 只有 DOM 事件可用——两条通道最终都归一到同一个「落到哪一侧」的判定，这里
 * 盯住 DOM 通道这一半：落点元素上的 data-side 决定换哪一侧；判定不出侧时
 * 绝不瞎猜（交给 onDropOutside）。
 */

interface HarnessProps {
  onDropOnPane(side: 'left' | 'right', path: string): void;
  onDropOutside?(path: string): void;
}

function Harness({ onDropOnPane, onDropOutside }: HarnessProps) {
  const { hoverSide } = usePaneDrop({ onDropOnPane, onDropOutside });
  return (
    <div>
      <div data-testid="left" data-side="left" className={hoverSide === 'left' ? 'hover' : ''} />
      <div data-testid="right" data-side="right" className={hoverSide === 'right' ? 'hover' : ''} />
      <div data-testid="outside" />
    </div>
  );
}

/** 造一个带 dataTransfer 的 drop/dragover 事件（jsdom 不实现 DataTransfer 构造） */
function dragEvent(type: string, target: Element, uriList: string): Event {
  const ev = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(ev, 'dataTransfer', {
    value: {
      types: ['Files'],
      getData: (t: string) => (t === 'text/uri-list' ? uriList : ''),
    },
  });
  Object.defineProperty(ev, 'target', { value: target, enumerable: true });
  return ev;
}

describe('usePaneDrop DOM 通道', () => {
  afterEach(() => cleanup());

  it('拖到哪一侧就回调哪一侧（file:// URI 解码成绝对路径）', () => {
    const onDropOnPane = vi.fn();
    const { getByTestId } = render(<Harness onDropOnPane={onDropOnPane} />);
    fireEvent(
      getByTestId('right'),
      dragEvent('drop', getByTestId('right'), 'file:///tmp/right-dir'),
    );
    expect(onDropOnPane).toHaveBeenCalledWith('right', '/tmp/right-dir');
  });

  it('落在子元素上时按最近的带 data-side 祖先判定', () => {
    const onDropOnPane = vi.fn();
    const { getByTestId } = render(<Harness onDropOnPane={onDropOnPane} />);
    const pane = getByTestId('left');
    const child = document.createElement('span');
    pane.appendChild(child);
    fireEvent(child, dragEvent('drop', child, '/tmp/left-dir'));
    expect(onDropOnPane).toHaveBeenCalledWith('left', '/tmp/left-dir');
  });

  it('落点判定不出侧时交给 onDropOutside，绝不瞎换一侧', () => {
    const onDropOnPane = vi.fn();
    const onDropOutside = vi.fn();
    const { getByTestId } = render(
      <Harness onDropOnPane={onDropOnPane} onDropOutside={onDropOutside} />,
    );
    fireEvent(getByTestId('outside'), dragEvent('drop', getByTestId('outside'), '/tmp/x'));
    expect(onDropOnPane).not.toHaveBeenCalled();
    expect(onDropOutside).toHaveBeenCalledWith('/tmp/x');
  });

  it('拖动经过窗格时高亮该侧', () => {
    const { getByTestId } = render(<Harness onDropOnPane={vi.fn()} />);
    fireEvent(getByTestId('left'), dragEvent('dragover', getByTestId('left'), ''));
    expect(getByTestId('left').className).toBe('hover');
    expect(getByTestId('right').className).toBe('');
  });

  it('没有路径就不处理', () => {
    const onDropOnPane = vi.fn();
    const onDropOutside = vi.fn();
    const { getByTestId } = render(
      <Harness onDropOnPane={onDropOnPane} onDropOutside={onDropOutside} />,
    );
    fireEvent(getByTestId('left'), dragEvent('drop', getByTestId('left'), ''));
    expect(onDropOnPane).not.toHaveBeenCalled();
    expect(onDropOutside).not.toHaveBeenCalled();
  });
});
