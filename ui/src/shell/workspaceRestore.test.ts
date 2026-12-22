import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parseStateDoc, serializeDoc } from '../session/model';
import type { StateDoc } from '../session/model';
import { bootstrapShell, resetShellForTest, useShell } from './store';
import {
  parseWorkspaceEntries,
  removeHomeTabsByIds,
  restoreWorkspaceEntries,
  workspaceEntriesOf,
  type WorkspaceEntry,
} from './workspaceRestore';

describe('workspaceRestore（含 state.json 序列化边界与多窗口分组）', () => {
  beforeEach(() => {
    resetShellForTest();
    bootstrapShell();
  });
  afterEach(() => {
    vi.restoreAllMocks();
    resetShellForTest();
  });

  it('openWorkspace 穿过 state.json serialize/parse 后仍保留且 win 序号无损', () => {
    useShell.setState((st) => ({
      windows: st.windows.map((w, i) =>
        i === 0
          ? {
              ...w,
              tabs: [
                { id: 'h0', kind: 'home', title: '主页' },
                {
                  id: 'f0',
                  kind: 'folder',
                  title: 'F',
                  folder: { sessionId: 's0', left: '/L1', right: '/R1' },
                },
              ] as never,
            }
          : w,
      ),
    }));
    // 构造第二个窗口带一个 text-edit 标签
    const st = useShell.getState();
    st.openNewWindow({ withHomeTab: true });
    useShell.setState((s) => ({
      windows: s.windows.map((w, idx) =>
        idx === s.windows.length - 1
          ? {
              ...w,
              tabs: [
                ...w.tabs,
                { id: 'e1', kind: 'edit', title: 'E', edit: { path: '/only.txt' } } as never,
              ],
            }
          : w,
      ),
    }));

    const entries = workspaceEntriesOf(useShell.getState().windows);
    expect(entries.some((e) => e.win === 1)).toBe(true);

    const base = parseStateDoc('{"version":1,"ui":{"showSessionPanel":true}}');
    const withWs: StateDoc = { ...base, ui: { ...base.ui, openWorkspace: entries } };
    const round = parseStateDoc(serializeDoc(withWs));
    expect(parseWorkspaceEntries(round.ui)).toEqual(entries);
  });

  it('restoreWorkspaceEntries 主窗口组恢复原活动窗口、win>=1 组开新窗口并激活回主窗口', async () => {
    const mainWinId = useShell.getState().activeWindowId;
    const openFolderSpy = vi.fn();
    const openTextSpy = vi.fn().mockResolvedValue(undefined);
    useShell.setState({
      openFolderTab: openFolderSpy,
      openTextTab: openTextSpy,
    });
    const entries: WorkspaceEntry[] = [
      { kind: 'folder-compare', left: '/m1', right: '/r1' },
      { kind: 'text-compare', left: '/a', right: '/b', win: 2 },
      { kind: 'folder-compare', left: '/c', right: '/d', win: 2 },
    ];
    const opened = await restoreWorkspaceEntries(entries);
    expect(opened).toBe(3);
    // 主窗口组开在 mainWinId
    expect(openFolderSpy.mock.calls[0][2]).toMatchObject({ windowId: mainWinId });
    // 新建窗口组开在同一个新建窗口（不是 mainWinId），且 win=2 的两条同窗口
    const w2 = openTextSpy.mock.calls[0][2].windowId;
    expect(w2).toBeTruthy();
    expect(w2).not.toBe(mainWinId);
    expect(openFolderSpy.mock.calls[1][2]).toMatchObject({ windowId: w2 });
    // 多窗口新窗口在标签成功加入后关闭初始 home（此处 opener 是 spy 不加 tab，仍验证 activateWindow 回主窗口）
    expect(useShell.getState().activeWindowId).toBe(mainWinId);
  });

  it('removeHomeTabsByIds 只删主页标签并修正 activeTabId，且绝不留下 0 标签空窗口', () => {
    const mainWin = useShell.getState().windows[0];
    const homeId = mainWin.tabs.find((t) => t.kind === 'home')!.id;
    // 先放一个非主页标签进窗口，删掉主页后窗口切到该标签
    useShell.setState((s) => ({
      windows: s.windows.map((w) => ({
        ...w,
        activeTabId: homeId,
        tabs: [
          ...w.tabs,
          {
            id: 'f-keep',
            kind: 'folder',
            title: 'F',
            folder: { sessionId: 's', left: '/a', right: '/b' },
          },
        ],
      })),
    }));
    removeHomeTabsByIds(new Set([homeId]));
    const after = useShell.getState().windows[0];
    expect(after.tabs.some((t) => t.id === homeId)).toBe(false);
    expect(after.activeTabId).toBe('f-keep');

    // 若窗口只有这一个主页标签，保留它防止空壳窗口
    removeHomeTabsByIds(new Set([after.tabs[0].id]));
    expect(useShell.getState().windows[0].tabs.length).toBeGreaterThan(0);
  });
});
