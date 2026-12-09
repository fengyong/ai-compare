import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetShellForTest, useShell } from './store';
import * as engine from '../ipc/engineProcess';
import { sessionService } from '../session/service';
import { releaseDirCache } from '../views/folder-compare/dirRowCache';
import type { Tab } from './shellState';

/**
 * BC 式路径栏的壳层编排：
 * - 改某一侧基路径 = **就地**换该侧 + 换会话句柄（引擎 dir/open 按参数指纹幂等，
 *   同句柄换路径会命中旧缓存返回旧树）；
 * - 交换左右 = 两侧一起换，只换一次句柄、只关一次旧会话；
 * - 打开/换路径都要登记 MRU（BC 路径下拉「最近使用」的数据源）。
 */

const DIR_SID = 'dir-pathbar';

function seedFolderTab(): void {
  const folder: Tab = {
    id: 'f1',
    kind: 'folder',
    title: 'L ⇄ R',
    folder: { left: '/L', right: '/R', sessionId: DIR_SID },
  };
  useShell.setState((st) => ({
    windows: st.windows.map((w) => ({
      ...w,
      tabs: [...w.tabs.filter((t) => t.id !== 'f1'), folder],
      activeTabId: 'f1',
    })),
  }));
}

describe('BC 式路径栏动作', () => {
  beforeEach(() => {
    resetShellForTest();
    releaseDirCache(DIR_SID);
    vi.restoreAllMocks();
    vi.spyOn(engine, 'closeSession').mockResolvedValue(null as never);
    vi.spyOn(engine, 'untrackSession').mockImplementation(() => undefined);
    vi.spyOn(sessionService, 'recordOpened').mockResolvedValue(undefined);
    seedFolderTab();
  });

  it('retargetFolderSides：两侧一起换，只换一次句柄、只关一次旧会话', () => {
    const before = useShell.getState().findTab('f1')!.tab.folder!.sessionId;
    const ok = useShell.getState().retargetFolderSides('f1', '/R', '/L');
    expect(ok).toBe(true);

    const folder = useShell.getState().findTab('f1')!.tab.folder!;
    expect(folder.left).toBe('/R');
    expect(folder.right).toBe('/L');
    expect(folder.sessionId).not.toBe(before);

    const close = vi.mocked(engine.closeSession);
    expect(close).toHaveBeenCalledTimes(1);
    expect(close).toHaveBeenCalledWith({ sessionId: DIR_SID });
  });

  it('retargetFolderSides：两侧路径没变 → 不换句柄（不做无意义的重扫）', () => {
    const before = useShell.getState().findTab('f1')!.tab.folder!.sessionId;
    const ok = useShell.getState().retargetFolderSides('f1', '/L', '/R');
    expect(ok).toBe(false);
    expect(useShell.getState().findTab('f1')!.tab.folder!.sessionId).toBe(before);
  });

  it('retargetFolderSides：标题跟着新路径走', () => {
    useShell.getState().retargetFolderSides('f1', '/R', '/L');
    expect(useShell.getState().findTab('f1')!.tab.title).toBe('R ⇄ L');
  });

  it('改某一侧路径 → 登记 MRU（BC 路径下拉的「最近使用」）', () => {
    useShell.getState().retargetFolderSide('f1', 'left', '/New');
    expect(sessionService.recordOpened).toHaveBeenCalledWith('folder-compare', {
      left: '/New',
      right: '/R',
    });
  });

  it('交换左右 → 登记 MRU（两侧互换后的新组合）', () => {
    useShell.getState().retargetFolderSides('f1', '/R', '/L');
    expect(sessionService.recordOpened).toHaveBeenCalledWith('folder-compare', {
      left: '/R',
      right: '/L',
    });
  });

  it('打开文件夹比较标签 → 登记 MRU', () => {
    useShell.getState().openFolderTab('/a/L', '/a/R');
    expect(sessionService.recordOpened).toHaveBeenCalledWith('folder-compare', {
      left: '/a/L',
      right: '/a/R',
    });
  });
});
