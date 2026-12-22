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

  it('restoreWorkspaceEntries 用真实 store 标签恢复：分组正确、清理新窗口主页并计真实成功数', async () => {
    const mainWinId = useShell.getState().activeWindowId;
    const entries: WorkspaceEntry[] = [
      { kind: 'folder-compare', left: '/m1', right: '/r1' },
      { kind: 'folder-compare', left: '/a', right: '/b', win: 1 },
      { kind: 'folder-compare', left: '/c', right: '/d', win: 1 },
    ];
    const opened = await restoreWorkspaceEntries(entries);
    expect(opened).toBe(3);
    const wins = useShell.getState().windows;
    const mainWin = wins.find((w) => w.id === mainWinId)!;
    const otherWin = wins.find((w) => w.id !== mainWinId)!;
    expect(mainWin.tabs.filter((t) => t.kind !== 'home')).toHaveLength(1);
    // 新窗口包含 2 个恢复出的会话标签且初始主页已清掉（tabs 总数 = 2）
    expect(otherWin.tabs.filter((t) => t.kind !== 'home')).toHaveLength(2);
    expect(otherWin.tabs).toHaveLength(2);
    expect(useShell.getState().activeWindowId).toBe(mainWinId);
  });

  it('opener 静默失败未建标签时不计入 opened（修复 no-op spy 假阳性）', async () => {
    const openTableSpy = vi.fn(); // 模拟 opener 静默失败，不添加任何标签
    useShell.setState({ openTableTab: openTableSpy });
    const entries: WorkspaceEntry[] = [
      { kind: 'folder-compare', left: '/ok1', right: '/ok2' },
      { kind: 'table-compare', left: '/bad1', right: '/bad2' },
    ];
    const opened = await restoreWorkspaceEntries(entries);
    expect(openTableSpy).toHaveBeenCalledTimes(1);
    expect(opened).toBe(1); // 只计真实建出的 1 个 folder 标签
    expect(useShell.getState().windows[0].tabs.filter((t) => t.kind !== 'home')).toHaveLength(1);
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
