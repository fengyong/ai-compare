import { beforeEach, describe, expect, it, vi } from 'vitest';
import { resetShellForTest, useShell } from './store';
import * as engine from '../ipc/engineProcess';
import { getDirCache, releaseDirCache } from '../views/folder-compare/dirRowCache';
import {
  deleteTextSession,
  getTextSession,
  newTextSessionModel,
  putTextSession,
} from '../views/text-compare/textModel';
import { S } from '../strings';
import type { Tab } from './shellState';

/**
 * 拖放换比较对象（BC 语义：拖到哪一侧就换哪一侧）的壳层编排回归。
 *
 * 盯的是「换」这件事的副作用，不只是路径变了：
 * - 换比较对象必须换会话句柄（引擎 dir/open、text/open 按打开参数指纹幂等，
 *   同句柄换路径会命中旧缓存返回旧树）；
 * - 旧会话必须回收（行缓存 + delta 前送 + 引擎侧会话），否则只增不减；
 * - 未落盘的编辑不能被拖放悄悄丢弃。
 */

const DIR_SID = 'dir-old';
const TXT_SID = 'txt-old';

function seedTabs(): void {
  const folder: Tab = {
    id: 'f1',
    kind: 'folder',
    title: 'L ⇄ R',
    folder: { left: '/L', right: '/R', sessionId: DIR_SID },
  };
  const text: Tab = {
    id: 'x1',
    kind: 'text',
    title: 'a.txt（文本比较）',
    text: {
      sessionId: TXT_SID,
      left: { path: '/L/a.txt', name: 'a.txt' },
      right: { path: '/R/a.txt', name: 'a.txt' },
    },
  };
  useShell.setState((st) => ({
    windows: st.windows.map((w) => ({
      ...w,
      tabs: [...w.tabs.filter((t) => t.id !== 'f1' && t.id !== 'x1'), folder, text],
      activeTabId: 'x1',
    })),
  }));
}

function seedTextModel(modified: boolean): void {
  const model = newTextSessionModel({
    sessionId: TXT_SID,
    leftPath: '/L/a.txt',
    rightPath: '/R/a.txt',
    leftName: 'a.txt',
    rightName: 'a.txt',
    leftLines: ['a'],
    rightLines: ['b'],
    sections: [],
    summary: {
      sectionCount: 0,
      equalSections: 0,
      insertSections: 0,
      deleteSections: 0,
      changeSections: 0,
      equalLines: 0,
      insertedLines: 0,
      deletedLines: 0,
    },
  });
  if (modified) model.modifiedSides = { left: true, right: false };
  putTextSession(model);
}

describe('拖放换基文件夹（retargetFolderSide）', () => {
  beforeEach(() => {
    resetShellForTest();
    releaseDirCache(DIR_SID);
    vi.restoreAllMocks();
    vi.spyOn(engine, 'closeSession').mockResolvedValue(null as never);
    vi.spyOn(engine, 'untrackSession').mockImplementation(() => undefined);
    seedTabs();
  });

  it('替换该侧根路径，另一侧不变', () => {
    const ok = useShell.getState().retargetFolderSide('f1', 'left', '/New');
    expect(ok).toBe(true);
    const folder = useShell.getState().findTab('f1')!.tab.folder!;
    expect(folder.left).toBe('/New');
    expect(folder.right).toBe('/R');
  });

  it('换句柄：同句柄换路径会被引擎的参数指纹幂等吞掉', () => {
    const before = useShell.getState().findTab('f1')!.tab.folder!.sessionId;
    useShell.getState().retargetFolderSide('f1', 'left', '/New');
    const after = useShell.getState().findTab('f1')!.tab.folder!.sessionId;
    expect(after).not.toBe(before);
  });

  it('标题跟着新的基文件夹走', () => {
    useShell.getState().retargetFolderSide('f1', 'left', '/New');
    expect(useShell.getState().findTab('f1')!.tab.title).toBe('New ⇄ R');
  });

  it('回收旧会话：注销登记 + 关引擎会话 + 释放行缓存', () => {
    const cache = getDirCache(DIR_SID);
    const untrack = vi.mocked(engine.untrackSession);
    const close = vi.mocked(engine.closeSession);
    useShell.getState().retargetFolderSide('f1', 'left', '/New');
    expect(untrack).toHaveBeenCalledWith(DIR_SID);
    expect(close).toHaveBeenCalledWith({ sessionId: DIR_SID });
    // 行缓存被释放后按同一句柄再取拿到的是新实例
    expect(getDirCache(DIR_SID)).not.toBe(cache);
  });

  it('非文件夹标签 → 拒绝且不改状态', () => {
    const ok = useShell.getState().retargetFolderSide('x1', 'left', '/New');
    expect(ok).toBe(false);
    expect(useShell.getState().findTab('x1')!.tab.text!.left.path).toBe('/L/a.txt');
  });
});

describe('拖放换文本比较的一侧文件（retargetTextSideFile）', () => {
  beforeEach(() => {
    resetShellForTest();
    deleteTextSession(TXT_SID);
    vi.restoreAllMocks();
    vi.spyOn(engine, 'closeSession').mockResolvedValue(null as never);
    vi.spyOn(engine, 'untrackSession').mockImplementation(() => undefined);
    seedTabs();
    seedTextModel(false);
  });

  it('替换该侧文件路径与文件名，另一侧不变', () => {
    const ok = useShell.getState().retargetTextSideFile('x1', 'right', '/R/b.txt');
    expect(ok).toBe(true);
    const text = useShell.getState().findTab('x1')!.tab.text!;
    expect(text.right).toEqual({ path: '/R/b.txt', name: 'b.txt' });
    expect(text.left).toEqual({ path: '/L/a.txt', name: 'a.txt' });
  });

  it('换句柄；被替换的正是空侧时才清掉空侧标记', () => {
    useShell.setState((st) => ({
      windows: st.windows.map((w) => ({
        ...w,
        tabs: w.tabs.map((t) =>
          t.id === 'x1' && t.text ? { ...t, text: { ...t.text, emptySide: 'right' as const } } : t,
        ),
      })),
    }));
    const before = useShell.getState().findTab('x1')!.tab.text!.sessionId;
    useShell.getState().retargetTextSideFile('x1', 'right', '/R/b.txt');
    const text = useShell.getState().findTab('x1')!.tab.text!;
    expect(text.sessionId).not.toBe(before);
    expect(text.emptySide).toBeUndefined();
  });

  it('换的是另一侧时空侧标记保留（否则引擎会去读并不存在的路径）', () => {
    useShell.setState((st) => ({
      windows: st.windows.map((w) => ({
        ...w,
        tabs: w.tabs.map((t) =>
          t.id === 'x1' && t.text ? { ...t, text: { ...t.text, emptySide: 'right' as const } } : t,
        ),
      })),
    }));
    useShell.getState().retargetTextSideFile('x1', 'left', '/L/c.txt');
    const text = useShell.getState().findTab('x1')!.tab.text!;
    expect(text.left.path).toBe('/L/c.txt');
    expect(text.emptySide).toBe('right');
  });

  it('回收旧会话：注销登记 + 关引擎会话 + 释放模型缓存', () => {
    const untrack = vi.mocked(engine.untrackSession);
    const close = vi.mocked(engine.closeSession);
    useShell.getState().retargetTextSideFile('x1', 'right', '/R/b.txt');
    expect(untrack).toHaveBeenCalledWith(TXT_SID);
    expect(close).toHaveBeenCalledWith({ sessionId: TXT_SID });
    expect(getTextSession(TXT_SID)).toBeUndefined();
  });

  it('有未落盘编辑时拒绝切换并提示（拖放不能悄悄丢编辑）', () => {
    seedTextModel(true);
    const ok = useShell.getState().retargetTextSideFile('x1', 'right', '/R/b.txt');
    expect(ok).toBe(false);
    const text = useShell.getState().findTab('x1')!.tab.text!;
    expect(text.right.path).toBe('/R/a.txt');
    expect(useShell.getState().notice).toBe(S.text.dropDirty);
  });

  it('标签级内容脏标记同样拦得住（模型缓存已淘汰时也生效）', () => {
    deleteTextSession(TXT_SID);
    useShell.getState().markContentDirty('x1', { left: true, right: false });
    const ok = useShell.getState().retargetTextSideFile('x1', 'right', '/R/b.txt');
    expect(ok).toBe(false);
    expect(useShell.getState().findTab('x1')!.tab.text!.right.path).toBe('/R/a.txt');
  });

  it('非文本标签 → 拒绝且不改状态', () => {
    const ok = useShell.getState().retargetTextSideFile('f1', 'right', '/R/b.txt');
    expect(ok).toBe(false);
    expect(useShell.getState().findTab('f1')!.tab.folder!.right).toBe('/R');
  });
});
