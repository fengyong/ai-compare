// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as engine from '../../ipc/engineProcess';
import * as nativeDrop from '../../lib/nativeDrop';
import { resetShellForTest, useShell, type Tab } from '../../shell/store';
import type { DirRow } from '../../protocol/types';
import { S } from '../../strings';
import { FolderCompareView } from './FolderCompareView';
import { getDirCache, releaseDirCache } from './dirRowCache';
import { activeFolderView } from './folderViewBus';
import * as systemIcons from './systemIcon';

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
  let onProgress:
    ((p: { sessionId: string; phase: 'running' | 'completed'; scanned: number }) => void) | null =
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
  return useShell
    .getState()
    .windows.flatMap((w) => w.tabs)
    .filter((t) => t.kind === 'folder').length;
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

// ---- 「比较内容」前置对话框 / 扫描生命周期 / 图标缓存失效（review 2026-12-10 回归） ----

const sideMeta = { size: 1, mtimeMs: 0, unixMode: 0, uid: 0, gid: 0 };
/** 两侧都在的行（上面 row() 的夹具没有两侧元数据，行是「缺失」态、点不中） */
function pair(id: string, kind: 'dir' | 'file', over: Partial<DirRow> = {}): DirRow {
  return {
    ...row(id, kind),
    left: sideMeta,
    right: sideMeta,
    status: kind === 'dir' ? 'dirDiff' : 'contentDiff',
    ...over,
  };
}
const rowEl = (id: string, side: 'left' | 'right' = 'left'): HTMLElement =>
  document.querySelector(`[data-side="${side}"] [data-row-id="${id}"]`) as HTMLElement;

type ProgressFn = (p: {
  sessionId: string;
  phase: 'running' | 'completed' | 'cancelled';
  scanned: number;
}) => void;

/** 惰性会话：dir/open 应答 running，完成/取消由 dir/progress 推进 */
function lazyScan(): { emit: (phase: 'completed' | 'cancelled', scanned?: number) => void } {
  vi.spyOn(engine, 'openFolder').mockResolvedValue({ rowCount: 1, scanState: 'running' } as never);
  let onProgress: ProgressFn | null = null;
  vi.spyOn(engine, 'subscribeDirProgress').mockImplementation((_sid, fn) => {
    onProgress = fn as never;
    return () => undefined;
  });
  return {
    emit: (phase, scanned = 1) => {
      onProgress?.({ sessionId: SID, phase, scanned });
    },
  };
}

function mockContentCompare(): void {
  vi.spyOn(engine, 'getEngineCapabilities').mockReturnValue({
    dirCompareContent: true,
  } as never);
  vi.spyOn(engine, 'compareDirContent').mockResolvedValue({ results: [] } as never);
}

/** 渲染 → 等会话就绪 → 选中 root 行 → 经壳级命令总线打开「选择内容」对话框 */
async function openPickDialog(rows: DirRow[]): Promise<HTMLElement> {
  upsert(rows);
  mockContentCompare();
  render(<FolderCompareView tab={tab} />);
  await screen.findByText(/加载比较/);
  fireEvent.click(rowEl('root'));
  act(() => activeFolderView()!.compareContent());
  return screen.findByRole('dialog', { name: S.folder.contentPickTitle });
}

const hiddenBox = (dialog: HTMLElement): HTMLInputElement =>
  within(dialog)
    .getByText(S.folder.contentPickIncludeHidden)
    .closest('label')!
    .querySelector('input')!;

describe('需要点选行的回归（滚动容器有可视高度）', () => {
  beforeEach(() => {
    // jsdom 里滚动容器的 clientHeight 是 0 → 虚拟列表不建可见范围，一行都不渲染。
    // 给它一个可视高度，行才渲染出来、能点选。
    const clientSize = (prop: 'clientHeight' | 'clientWidth', px: number): void => {
      vi.spyOn(Element.prototype, prop, 'get').mockImplementation(function (this: Element) {
        return this.classList.contains('aic-dir-scroll') ? px : 0;
      });
    };
    clientSize('clientHeight', 600);
    clientSize('clientWidth', 800);
  });

  it('「比较内容」默认不含被显示过滤器隐藏的文件', async () => {
    const dialog = await openPickDialog([
      pair('root', 'dir'),
      pair('root/a.txt', 'file'),
      pair('root/h.txt', 'file', { hidden: true }),
    ]);
    fireEvent.click(within(dialog).getByText(S.folder.contentPickStart));
    await waitFor(() => expect(engine.compareDirContent).toHaveBeenCalledTimes(1));
    expect(vi.mocked(engine.compareDirContent).mock.calls[0][0].ids).toEqual(['root/a.txt']);
  });

  it('对话框里勾了「在操作中包含隐藏的项目」→ 复选框勾上，隐藏文件真的参与比较', async () => {
    const dialog = await openPickDialog([
      pair('root', 'dir'),
      pair('root/a.txt', 'file'),
      pair('root/h.txt', 'file', { hidden: true }),
    ]);
    // 此前父视图没把开关写回对话框状态：勾了看起来也没勾，「开始」还按打开对话框
    // 那一刻的旧值（不包含）去比较。
    fireEvent.click(hiddenBox(dialog));
    expect(hiddenBox(dialog).checked).toBe(true);
    fireEvent.click(within(dialog).getByText(S.folder.contentPickStart));
    await waitFor(() => expect(engine.compareDirContent).toHaveBeenCalledTimes(1));
    expect(vi.mocked(engine.compareDirContent).mock.calls[0][0].ids).toEqual([
      'root/a.txt',
      'root/h.txt',
    ]);
  });

  it('扫描还没结束就点「比较内容」→ 提示等待，不开对话框也不调引擎（行表只有已扫到的部分）', async () => {
    lazyScan();
    mockContentCompare();
    upsert([pair('root', 'dir'), pair('root/a.txt', 'file')]);
    render(<FolderCompareView tab={tab} />);
    await screen.findByText(/加载比较/);
    fireEvent.click(rowEl('root'));
    act(() => activeFolderView()!.compareContent());
    await waitFor(() => expect(useShell.getState().notice).toBe(S.folder.contentCompareScanning));
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(engine.compareDirContent).not.toHaveBeenCalled();
  });

  it('所选目录下只有被隐藏过滤掉的文件 → 提示「没有可比内容」，不把空列表发给引擎（空 = 比较全部）', async () => {
    const dialog = await openPickDialog([
      pair('root', 'dir'),
      pair('root/h.txt', 'file', { hidden: true }),
    ]);
    fireEvent.click(within(dialog).getByText(S.folder.contentPickStart));
    await waitFor(() =>
      expect(useShell.getState().notice).toBe(S.folder.contentCompareNoComparable),
    );
    expect(engine.compareDirContent).not.toHaveBeenCalled();
  });

  it('执行操作成功后让系统图标缓存失效（文件已被复制/移动/删除，缩略图会过时）', async () => {
    upsert([pair('root', 'dir'), pair('root/a.txt', 'file')]);
    const invalidate = vi.spyOn(systemIcons, 'clearSystemIconCache');
    const executed = vi.spyOn(engine, 'executeOperations').mockResolvedValue({
      sessionId: SID,
      total: 0,
      succeeded: [],
      failed: [],
      skipped: [],
      dryRun: false,
      cancelled: false,
    } as never);
    render(<FolderCompareView tab={tab} />);
    await screen.findByText(/加载比较/);
    // 挂载时失效过一次（视图不在前台期间文件可能被别处改过）
    invalidate.mockClear();
    // gutter 的「复制到右侧」箭头 → 确认框 → 执行
    const arrow = document.querySelector(
      `.aic-dir-gutter-scroll button[title="${S.folder.ctxCopyToRight}"]`,
    )!;
    expect(arrow).toBeTruthy();
    fireEvent.click(arrow);
    fireEvent.click(await screen.findByText(S.folder.confirmExecute));
    await waitFor(() => expect(executed).toHaveBeenCalledTimes(1));
    expect(invalidate).toHaveBeenCalled();
  });
});

it('扫描被「停止」取消 → 日志记「已取消比较」而不是「成功比较」，状态栏显示「扫描已取消」', async () => {
  const scan = lazyScan();
  render(<FolderCompareView tab={tab} />);
  await screen.findByText(/加载比较/);
  act(() => scan.emit('cancelled'));
  await waitFor(() => expect(screen.getByText(S.folder.logCompareCancelled(1))).toBeTruthy());
  expect(screen.queryByText(/成功比较/)).toBeNull();
  expect(screen.getByText(S.folder.scanCancelled)).toBeTruthy();
});

it('切回标签重挂视图（会话已在）→ 不再记一条「成功比较 … 在 0.00 秒内完成」', async () => {
  upsert([pair('root', 'dir')]);
  const first = render(<FolderCompareView tab={tab} />);
  await waitFor(() => expect(screen.getAllByText(/成功比较/)).toHaveLength(1));
  first.unmount();
  render(<FolderCompareView tab={tab} />);
  await screen.findByText(/加载比较/);
  expect(screen.queryByText(/成功比较/)).toBeNull();
});

it('「停止」只在扫描进行中可点（BC：没有比较在跑时置灰）', async () => {
  const scan = lazyScan();
  const stop = (): HTMLButtonElement =>
    screen.getByRole('button', { name: S.folder.tb.stop }) as HTMLButtonElement;
  render(<FolderCompareView tab={tab} />);
  // 会话还没就绪 → 置灰
  expect(stop().disabled).toBe(true);
  // 扫描进行中 → 可点
  await waitFor(() => expect(stop().disabled).toBe(false));
  act(() => scan.emit('completed'));
  // 扫描结束 → 置灰
  await waitFor(() => expect(stop().disabled).toBe(true));
});
