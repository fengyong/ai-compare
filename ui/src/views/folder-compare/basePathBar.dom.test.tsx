// @vitest-environment jsdom
/**
 * BC 式基路径 combo（每侧一个，放在自己那侧窗格的正上方）：
 * 可编辑输入 + 最近使用下拉 + 上一级；交换按钮（中间内容列上方）。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { S } from '../../strings';
import { PathCombo, SwapSidesButton } from './BasePathBar';

afterEach(cleanup);

const setup = (over: Partial<React.ComponentProps<typeof PathCombo>> = {}) => {
  const props = {
    side: 'left' as const,
    value: '/Users/me/project',
    entries: ['/Users/me/project', '/Users/me/old'],
    onCommit: vi.fn(),
    ...over,
  };
  render(<PathCombo {...props} />);
  return props;
};

it('输入框显示当前基路径', () => {
  setup();
  const input = screen.getByRole('textbox') as HTMLInputElement;
  expect(input.value).toBe('/Users/me/project');
});

it('输入路径后回车 → 提交该侧路径（trim）', () => {
  const props = setup();
  const input = screen.getByRole('textbox');
  fireEvent.change(input, { target: { value: '  /tmp/new  ' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  expect(props.onCommit).toHaveBeenCalledWith('/tmp/new');
});

it('▼ 展开最近使用列表；点条目 → 提交该路径', () => {
  const props = setup();
  fireEvent.click(screen.getByLabelText(`${S.folder.pathLeft}${S.folder.pathHistory}`));
  expect(screen.getByText(S.folder.pathHistory)).toBeTruthy();
  const items = screen.getAllByRole('option') as HTMLElement[];
  // 文本前带 LRM（U+200E，bidi 截断用），比较时去掉
  expect(items.map((i) => i.textContent?.replace('‎', ''))).toEqual([
    '/Users/me/project',
    '/Users/me/old',
  ]);
  fireEvent.click(items[1]);
  expect(props.onCommit).toHaveBeenCalledWith('/Users/me/old');
});

it('历史为空时给出空态文案', () => {
  setup({ entries: [] });
  fireEvent.click(screen.getByLabelText(`${S.folder.pathLeft}${S.folder.pathHistory}`));
  expect(screen.getByText(S.folder.pathHistoryEmpty)).toBeTruthy();
});

it('「上一级」→ 提交父目录', () => {
  const props = setup();
  fireEvent.click(screen.getByLabelText(`${S.folder.pathLeft}${S.folder.pathUp}`));
  expect(props.onCommit).toHaveBeenCalledWith('/Users/me');
});

it('右侧 combo 用「右」标签，标题与查询独立', () => {
  setup({ side: 'right' });
  expect(screen.getByLabelText(S.folder.pathRight)).toBeTruthy();
  fireEvent.click(screen.getByLabelText(`${S.folder.pathRight}${S.folder.pathHistory}`));
  expect(screen.getByLabelText(S.folder.pathHistory)).toBeTruthy();
});

it('Escape 放弃编辑：草稿还原为当前路径', () => {
  setup();
  const input = screen.getByRole('textbox') as HTMLInputElement;
  fireEvent.change(input, { target: { value: '/tmp/typo' } });
  fireEvent.keyDown(input, { key: 'Escape' });
  expect(input.value).toBe('/Users/me/project');
});

it('交换按钮 → 回调 onSwap', () => {
  const onSwap = vi.fn();
  render(<SwapSidesButton onSwap={onSwap} />);
  fireEvent.click(screen.getByLabelText(S.folder.pathSwap));
  expect(onSwap).toHaveBeenCalledTimes(1);
});
