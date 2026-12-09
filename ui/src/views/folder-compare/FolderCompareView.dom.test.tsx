// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import * as engine from '../../ipc/engineProcess';
import * as nativeDrop from '../../lib/nativeDrop';
import { resetShellForTest, useShell, type Tab } from '../../shell/store';
import type { DirRow } from '../../protocol/types';
import { S } from '../../strings';
import { FolderCompareView } from './FolderCompareView';
import { getDirCache, releaseDirCache } from './dirRowCache';

const SID = 'expand-deep';
const tab: Tab = {
  id: 'expand-tab',
  kind: 'folder',
  title: 'folders',
  folder: { sessionId: SID, left: '/L', right: '/R' },
};
function row(id: string, kind: 'dir' | 'file' = 'dir'): DirRow {
  return {
    id,
    name: id.split('/').pop()!,
    kind,
    leftPath: id,
    rightPath: id,
    hasChildren: kind === 'dir',
    status: 'dirDiff',
    hidden: false,
    suppressed: false,
  };
}
function upsert(rows: DirRow[]) {
  getDirCache(SID).applyDelta({
    sessionId: SID,
    rev: 1,
    upserts: rows,
    removals: [],
    stats: {
      total: rows.length,
      same: 0,
      quickDiff: 0,
      contentDiff: 0,
      leftOnly: 0,
      rightOnly: 0,
      dirSame: 0,
    },
    scanErrors: [],
    batch: { index: 0, hasMore: false },
  });
}
beforeEach(() => {
  vi.restoreAllMocks();
  resetShellForTest();
  releaseDirCache(SID);
  useShell.setState((st) => ({
    windows: st.windows.map((w) => ({ ...w, tabs: [...w.tabs, tab] })),
  }));
  upsert([row('root')]);
  vi.spyOn(engine, 'openFolder').mockResolvedValue({
    rowCount: 1,
    scanState: 'completed',
  } as never);
  vi.spyOn(engine, 'trackSession').mockImplementation(() => undefined);
  vi.spyOn(engine, 'subscribeDirDelta').mockReturnValue(() => undefined);
  vi.spyOn(engine, 'subscribeDirProgress').mockReturnValue(() => undefined);
  vi.spyOn(engine, 'expandDir').mockImplementation(async ({ path }) => {
    if (path === 'root') upsert([row('root/deep')]);
    if (path === 'root/deep') upsert([row('root/deep/deeper')]);
    if (path === 'root/deep/deeper') upsert([row('root/deep/deeper/file', 'file')]);
    return { sessionId: SID, rev: 1, newRows: 1 } as never;
  });
});
afterEach(() => {
  cleanup();
  releaseDirCache(SID);
});

it('全部展开递归加载每层 lazy 目录，并合并 delta 后展开新增目录', async () => {
  render(<FolderCompareView tab={tab} />);
  fireEvent.click(await screen.findByRole('button', { name: S.folder.expandAll }));
  await waitFor(() => expect(engine.expandDir).toHaveBeenCalledTimes(3));
  expect(vi.mocked(engine.expandDir).mock.calls.map(([p]) => p.path)).toEqual([
    'root',
    'root/deep',
    'root/deep/deeper',
  ]);
  expect([...getDirCache(SID).getViewState()!.expanded]).toEqual([
    'root',
    'root/deep',
    'root/deep/deeper',
  ]);
  expect(
    getDirCache(SID)
      .getRows()
      .map((r) => r.id),
  ).toContain('root/deep/deeper/file');
});

it.each(['collapse', 'unmount'] as const)(
  '展开在途 %s 后不继续递归/回灌展开状态',
  async (cancel) => {
    let finish: () => void = () => {};
    vi.mocked(engine.expandDir).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = () => {
            upsert([row('root/deep')]);
            resolve({ sessionId: SID, rev: 1, newRows: 1 } as never);
          };
        }),
    );
    const view = render(<FolderCompareView tab={tab} />);
    fireEvent.click(await screen.findByRole('button', { name: S.folder.expandAll }));
    await waitFor(() => expect(engine.expandDir).toHaveBeenCalledTimes(1));
    if (cancel === 'collapse')
      fireEvent.click(screen.getByRole('button', { name: S.folder.collapseAll }));
    else view.unmount();
    await act(async () => {
      finish();
    });
    expect(engine.expandDir).toHaveBeenCalledTimes(1);
    if (cancel === 'collapse') expect(getDirCache(SID).getViewState()!.expanded.size).toBe(0);
  },
);

it('后台扫描完成（dir/progress）→ 底部日志出现 BC 式「成功比较 N 个项目」汇总', async () => {
  // 真实引擎的惰性会话：dir/open 应答 scanState=running，完成由 dir/progress 推进
  vi.spyOn(engine, 'openFolder').mockResolvedValue({
    rowCount: 1,
    scanState: 'running',
  } as never);
  let onProgress: ((p: { sessionId: string; phase: 'running' | 'completed'; scanned: number }) => void) | null =
    null;
  vi.spyOn(engine, 'subscribeDirProgress').mockImplementation((_sid, fn) => {
    onProgress = fn as never;
    return () => undefined;
  });
  render(<FolderCompareView tab={tab} />);
  // 加载比较行先出现
  await waitFor(() => expect(screen.getByText(/加载比较/)).toBeTruthy());
  // 此前扫描未完成 → 不应有汇总行
  expect(screen.queryByText(/成功比较/)).toBeNull();
  // 后台扫描完成 → 汇总行出现
  await act(async () => {
    onProgress?.({ sessionId: SID, phase: 'completed', scanned: 1 });
  });
  await waitFor(() => expect(screen.getByText(/成功比较 1 个项目/)).toBeTruthy());
});

/** 当前唯一的 folder 标签（BC：改路径就地重比较，不新开标签） */
function folderTab(): { left?: string; right?: string } | undefined {
  const t = useShell
    .getState()
    .windows.flatMap((w) => w.tabs)
    .find((t) => t.kind === 'folder');
  return t?.folder;
}
function folderTabCount(): number {
  return useShell.getState().windows.flatMap((w) => w.tabs).filter((t) => t.kind === 'folder').length;
}

it('路径栏输入路径回车 → 就地换该侧基文件夹（不新开标签）', async () => {
  vi.spyOn(nativeDrop, 'probePathKind').mockResolvedValue('dir');
  render(<FolderCompareView tab={tab} />);
  const input = screen.getByLabelText(S.folder.pathLeft);
  fireEvent.change(input, { target: { value: '/New' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(folderTab()?.left).toBe('/New'));
  expect(folderTab()?.right).toBe('/R');
  expect(folderTabCount()).toBe(1);
});

it('基路径指向文件 → 提示「必须是目录」，不换会话', async () => {
  vi.spyOn(nativeDrop, 'probePathKind').mockResolvedValue('file');
  render(<FolderCompareView tab={tab} />);
  const input = screen.getByLabelText(S.folder.pathLeft);
  fireEvent.change(input, { target: { value: '/some/file.txt' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(useShell.getState().notice).toBe(S.folder.pathNotDir));
  expect(folderTab()?.left).toBe('/L');
});

it('基路径不存在 → 提示「路径不存在」，不换会话', async () => {
  vi.spyOn(nativeDrop, 'probePathKind').mockResolvedValue('missing');
  render(<FolderCompareView tab={tab} />);
  const input = screen.getByLabelText(S.folder.pathLeft);
  fireEvent.change(input, { target: { value: '/nope' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(useShell.getState().notice).toBe(S.folder.pathInvalid));
  expect(folderTab()?.left).toBe('/L');
});

it('探测通道不可用（非 Tauri 环境返回 null）→ 不阻塞提交', async () => {
  vi.spyOn(nativeDrop, 'probePathKind').mockResolvedValue(null);
  render(<FolderCompareView tab={tab} />);
  const input = screen.getByLabelText(S.folder.pathLeft);
  fireEvent.change(input, { target: { value: '/Whatever' } });
  fireEvent.keyDown(input, { key: 'Enter' });
  await waitFor(() => expect(folderTab()?.left).toBe('/Whatever'));
});

it('地址栏各压在自己那侧窗格上方；对比统计移到底部状态条（不在地址栏行）', () => {
  render(<FolderCompareView tab={tab} />);
  const panes = document.querySelectorAll('.aic-dir-pane');
  expect(panes).toHaveLength(2);
  const leftInput = panes[0].querySelector('.aic-path-combo input') as HTMLInputElement;
  const rightInput = panes[1].querySelector('.aic-path-combo input') as HTMLInputElement;
  // 地址栏与下面的目录区一一对应：左 combo = 左路径，右 combo = 右路径
  expect(leftInput.value).toBe('/L');
  expect(rightInput.value).toBe('/R');
  // 交换按钮在两窗格之间的内容列上方
  expect(document.querySelector('.aic-dir-gutter-path .aic-path-swap')).toBeTruthy();
  // 对比统计不在地址栏行里
  expect(document.querySelector('.aic-dir-pane-path .aic-stats')).toBeNull();
  expect(document.querySelector('.aic-dir-statusbar')).toBeTruthy();
});
