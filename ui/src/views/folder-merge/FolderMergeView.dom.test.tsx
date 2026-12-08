// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as engine from '../../ipc/engineProcess';
import { resetShellForTest, useShell, type Tab } from '../../shell/store';
import type { DirMergeRow } from '../../protocol/types';
import { S } from '../../strings';
import { FolderMergeView } from './FolderMergeView';
import { deleteFolderMergeSession } from './mergeSession';

const tab: Tab = {
  id: 'folder-merge-cache',
  kind: 'merge',
  title: 'merge',
  merge: { sessionId: 'merge-cache', base: '/B', left: '/L', right: '/R' },
};
const row: DirMergeRow = {
  relPath: 'a.txt',
  name: 'a.txt',
  kind: 'file',
  base: null,
  left: null,
  right: null,
  parent: null,
  depth: 1,
  category: 'conflict',
  rowState: 'conflict',
  conflictLeaf: true,
};
const ops = [{ kind: 'takeLeft' as const, path: 'a.txt', reason: 'decision' }];
beforeEach(() => {
  vi.restoreAllMocks();
  resetShellForTest();
  deleteFolderMergeSession(tab.merge!.sessionId);
  useShell.setState((st) => ({
    windows: st.windows.map((w) => ({ ...w, tabs: [...w.tabs, tab] })),
  }));
  vi.spyOn(engine, 'mergeScan').mockResolvedValue({
    sessionId: 'merge-cache',
    rows: [row],
  } as never);
  vi.spyOn(engine, 'mergePlan').mockResolvedValue({ sessionId: 'merge-cache', ops } as never);
  vi.spyOn(engine, 'trackSession').mockImplementation(() => undefined);
  vi.spyOn(engine, 'closeSession').mockResolvedValue(null);
});
afterEach(async () => {
  cleanup();
  await useShell.getState().closeTab(tab.id);
});

it('目录决策、目标、路径、计划在卸载重挂后恢复，不重新扫描；关闭释放', async () => {
  const first = render(<FolderMergeView tab={tab} />);
  fireEvent.click(await screen.findByRole('button', { name: S.mergeView.decTakeLeft }));
  fireEvent.change(screen.getByRole('combobox'), { target: { value: 'output' } });
  fireEvent.change(screen.getByPlaceholderText(S.mergeView.outputPathLabel), {
    target: { value: '/out' },
  });
  fireEvent.click(screen.getByRole('button', { name: S.mergeView.planTitle }));
  await screen.findByText(S.mergeView.planDesc);
  first.unmount();
  const second = render(<FolderMergeView tab={tab} />);
  expect(((await screen.findByRole('combobox')) as HTMLSelectElement).value).toBe('output');
  expect((screen.getByPlaceholderText(S.mergeView.outputPathLabel) as HTMLInputElement).value).toBe(
    '/out',
  );
  expect(screen.getByText(S.mergeView.planDesc)).toBeTruthy();
  expect(engine.mergeScan).toHaveBeenCalledTimes(1);
  fireEvent.click(screen.getByRole('button', { name: S.mergeView.reportBack }));
  expect(screen.getByRole('button', { name: S.mergeView.decTakeLeft }).className).toContain('on');
  expect(engine.mergePlan).toHaveBeenCalledWith({
    sessionId: 'merge-cache',
    target: 'output',
    outputPath: '/out',
    decisions: { 'a.txt': 'takeLeft' },
  });
  second.unmount();
  await act(() => useShell.getState().closeTab(tab.id));
  render(<FolderMergeView tab={tab} />);
  await screen.findByRole('combobox');
  expect(engine.mergeScan).toHaveBeenCalledTimes(2);
  expect((screen.getByRole('combobox') as HTMLSelectElement).value).toBe('right');
});

it('扫描挂起时切走再切回，共用扫描且迟到结果水合新视图', async () => {
  let finish: () => void = () => {};
  vi.mocked(engine.mergeScan).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ sessionId: 'merge-cache', rows: [row] } as never);
      }),
  );
  const first = render(<FolderMergeView tab={tab} />);
  first.unmount();
  render(<FolderMergeView tab={tab} />);
  await act(async () => {
    finish();
  });
  await screen.findByRole('combobox');
  expect(engine.mergeScan).toHaveBeenCalledTimes(1);
});

it('强制重扫后旧扫描迟到不得覆盖新结果', async () => {
  vi.mocked(engine.mergeScan).mockRejectedValueOnce(new Error('scan failed'));
  render(<FolderMergeView tab={tab} />);
  const refresh = await screen.findByRole('button', { name: S.mergeView.refresh });
  const releases: Array<(rows: DirMergeRow[]) => void> = [];
  vi.mocked(engine.mergeScan).mockImplementation(
    () =>
      new Promise((resolve) => {
        releases.push((rows) => resolve({ sessionId: 'merge-cache', rows } as never));
      }),
  );
  act(() => {
    fireEvent.click(refresh);
    fireEvent.click(refresh);
  });
  expect(engine.mergeScan).toHaveBeenCalledTimes(3);
  const newerRow = { ...row, relPath: 'b.txt', name: 'b.txt' };
  await act(async () => releases[1]([newerRow]));
  await screen.findByText('b.txt');
  await act(async () => releases[0]([row]));
  expect(screen.queryByText('a.txt')).toBeNull();
  expect(screen.getByText('b.txt')).toBeTruthy();
});
