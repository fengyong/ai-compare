// @vitest-environment jsdom
/**
 * BC 式基路径栏（可编辑 combo + 最近使用下拉 + 上一级 + 交换左右）。
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { S } from '../../strings';
import { BasePathBar } from './BasePathBar';

afterEach(cleanup);

const setup = (over: Partial<React.ComponentProps<typeof BasePathBar>> = {}) => {
  const props = {
    left: '/Users/me/project',
    right: '/Users/me/project2',
    history: { left: ['/Users/me/project', '/Users/me/old'], right: ['/Users/me/project2'] },
    onSetPath: vi.fn(),
    onSwap: vi.fn(),
    ...over,
  };
  render(<BasePathBar {...props} />);
  return props;
};

it('两侧各一个可编辑输入框，默认显示当前基路径', () => {
  setup();
  const inputs = screen.getAllByRole('textbox') as HTMLInputElement[];
  expect(inputs).toHaveLength(2);
  expect(inputs[0].value).toBe('/Users/me/project');
  expect(inputs[1].value).toBe('/Users/me/project2');
});

it('输入路径后回车 → 提交该侧路径（trim）', () => {
  const props = setup();
  const inputs = screen.getAllByRole('textbox') as HTMLInputElement[];
  fireEvent.change(inputs[0], { target: { value: '  /tmp/new  ' } });
  fireEvent.keyDown(inputs[0], { key: 'Enter' });
  expect(props.onSetPath).toHaveBeenCalledWith('left', '/tmp/new');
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
  expect(props.onSetPath).toHaveBeenCalledWith('left', '/Users/me/old');
});

it('历史为空时给出空态文案', () => {
  setup({ history: { left: [], right: [] } });
  fireEvent.click(screen.getByLabelText(`${S.folder.pathLeft}${S.folder.pathHistory}`));
  expect(screen.getByText(S.folder.pathHistoryEmpty)).toBeTruthy();
});

it('「上一级」→ 提交父目录', () => {
  const props = setup();
  fireEvent.click(screen.getByLabelText(`${S.folder.pathLeft}${S.folder.pathUp}`));
  expect(props.onSetPath).toHaveBeenCalledWith('left', '/Users/me');
});

it('「交换左右」→ 回调 onSwap', () => {
  const props = setup();
  fireEvent.click(screen.getByLabelText(S.folder.pathSwap));
  expect(props.onSwap).toHaveBeenCalledTimes(1);
});

it('Escape 放弃编辑：草稿还原为当前路径', () => {
  setup();
  const inputs = screen.getAllByRole('textbox') as HTMLInputElement[];
  fireEvent.change(inputs[0], { target: { value: '/tmp/typo' } });
  fireEvent.keyDown(inputs[0], { key: 'Escape' });
  expect(inputs[0].value).toBe('/Users/me/project');
});
