// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { useState } from 'react';
import type { ContentCompareMethod } from '../../protocol/types';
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

it('选方法 → 回调 onMethodChange；点开始 → 回调 onStart(当前方法, 隐藏项开关)', () => {
  const state = baseState();
  render(<ContentComparePickDialog state={state} />);

  const radios = screen.getAllByRole('radio') as HTMLInputElement[];
  fireEvent.click(radios[2]);
  expect(state.onMethodChange).toHaveBeenCalledWith('rulesBased');

  fireEvent.click(screen.getByText(S.folder.contentPickStart));
  expect(state.onStart).toHaveBeenCalledWith('crc', false);
});

it('勾选「在操作中包含隐藏的项目」→ onIncludeHiddenChange(true)', () => {
  const state = baseState();
  render(<ContentComparePickDialog state={state} />);
  const cb = screen.getByText(S.folder.contentPickIncludeHidden).closest('label')!;
  fireEvent.click(cb.querySelector('input')!);
  expect(state.onIncludeHiddenChange).toHaveBeenCalledWith(true);
});

/** 受控宿主：像父视图那样把回调写回 state（对话框自己不存开关值） */
function Host({ onStart }: { onStart: ContentComparePickState['onStart'] }) {
  const [method, setMethod] = useState<ContentCompareMethod>('crc');
  const [includeHidden, setIncludeHidden] = useState(false);
  return (
    <ContentComparePickDialog
      state={{
        method,
        onMethodChange: setMethod,
        left: { files: 1, folders: 0, size: '1 B' },
        right: { files: 1, folders: 0, size: '1 B' },
        scopeLabel: '已选择 1 项',
        includeHidden,
        onIncludeHiddenChange: setIncludeHidden,
        onStart,
        onCancel: () => {},
      }}
    />
  );
}

it('勾选后复选框真的变成选中，点「开始」带上对话框**当前**的隐藏项开关', () => {
  const onStart = vi.fn();
  render(<Host onStart={onStart} />);
  const box = screen.getByText(S.folder.contentPickIncludeHidden)
    .closest('label')!
    .querySelector('input')!;

  // 回调写回 state 后复选框跟着勾上（否则勾了看起来也没勾）
  fireEvent.click(box);
  expect(box.checked).toBe(true);

  // 开关值由对话框传出去：父级若在自己打开对话框那一刻的闭包里读，拿到的是旧值 false
  fireEvent.click(screen.getByText(S.folder.contentPickStart));
  expect(onStart).toHaveBeenCalledWith('crc', true);
});
