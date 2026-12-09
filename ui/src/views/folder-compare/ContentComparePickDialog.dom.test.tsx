// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { S } from '../../strings';
import {
  ContentComparePickDialog,
  type ContentComparePickState,
} from './ContentComparePickDialog';

afterEach(cleanup);

const baseState = (): ContentComparePickState => ({
  method: 'crc',
  onMethodChange: vi.fn(),
  left: { files: 169, folders: 73, size: '3.79 MB' },
  right: { files: 173, folders: 73, size: '3.85 MB' },
  scopeLabel: '已选择 2 项',
  includeHidden: false,
  onIncludeHiddenChange: vi.fn(),
  onStart: vi.fn(),
  onCancel: vi.fn(),
});

it('BC 版式：标题 + 两侧摘要 + 三个方法单选 + 隐藏项勾选 + 取消/开始', () => {
  const state = baseState();
  render(<ContentComparePickDialog state={state} />);

  // 标题
  expect(screen.getByRole('dialog', { name: S.folder.contentPickTitle })).toBeTruthy();
  // 两侧摘要（BC：169 个文件 / 73 个文件夹 / 3.79 MB）
  expect(
    screen.getByText(S.folder.contentPickSummary(169, 73, '3.79 MB')),
  ).toBeTruthy();
  expect(
    screen.getByText(S.folder.contentPickSummary(173, 73, '3.85 MB')),
  ).toBeTruthy();
  // 三个方法单选
  const radios = screen.getAllByRole('radio') as HTMLInputElement[];
  expect(radios).toHaveLength(3);
  expect(radios.map((r) => r.value)).toEqual(['crc', 'binary', 'rulesBased']);
  // 过滤说明 + 隐藏项勾选
  expect(screen.getByText(S.folder.contentPickFilterNote)).toBeTruthy();
  expect(screen.getByText(S.folder.contentPickIncludeHidden)).toBeTruthy();
  // 取消 / 开始
  expect(screen.getByText(S.folder.contentPickCancel)).toBeTruthy();
  expect(screen.getByText(S.folder.contentPickStart)).toBeTruthy();
});

it('选方法 → 回调 onMethodChange；点开始 → 回调 onStart(当前方法)', () => {
  const state = baseState();
  render(<ContentComparePickDialog state={state} />);

  const radios = screen.getAllByRole('radio') as HTMLInputElement[];
  fireEvent.click(radios[2]);
  expect(state.onMethodChange).toHaveBeenCalledWith('rulesBased');

  fireEvent.click(screen.getByText(S.folder.contentPickStart));
  expect(state.onStart).toHaveBeenCalledWith('crc');
});

it('勾选「在操作中包含隐藏的项目」→ onIncludeHiddenChange(true)', () => {
  const state = baseState();
  render(<ContentComparePickDialog state={state} />);
  const cb = screen.getByText(S.folder.contentPickIncludeHidden).closest('label')!;
  fireEvent.click(cb.querySelector('input')!);
  expect(state.onIncludeHiddenChange).toHaveBeenCalledWith(true);
});
