import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { sessionService } from '../session/service';
import type { Tab, WindowState } from './shellState';
import { resetShellForTest, useShell } from './store';
import { generalSettings, generalSettingsFromGroup } from './generalSettings';
import {
  parseWorkspaceEntries,
  shouldRestoreWorkspaceOnStart,
  workspaceEntriesOf,
} from './workspaceRestore';

function folderTab(id: string, left = '/a', right = '/b'): Tab {
  return {
    id,
    kind: 'folder',
    title: `folder-${id}`,
    folder: { sessionId: `s-${id}`, left, right },
  } as unknown as Tab;
}

afterEach(() => {
  vi.restoreAllMocks();
  resetShellForTest();
});

describe('通用设置真实消费（不再空转）', () => {
  beforeEach(() => {
    resetShellForTest();
  });

  it('generalSettingsFromGroup 默认值与开关读取', () => {
    expect(generalSettingsFromGroup({})).toEqual({
      showHomeOnStart: true,
      closeWindowOnLastTab: false,
      confirmBeforeSave: true,
    });
    expect(
      generalSettingsFromGroup({
        showHomeOnStart: false,
        closeWindowOnLastTab: true,
        confirmBeforeSave: false,
      }),
    ).toEqual({
      showHomeOnStart: false,
      closeWindowOnLastTab: true,
      confirmBeforeSave: false,
    });
  });

  it('confirmBeforeSave=false 跳过命名会话保存确认，但保留未落盘文件编辑保护', async () => {
    vi.spyOn(sessionService, 'getGlobalSettings').mockReturnValue({
      general: { confirmBeforeSave: false },
    });
    const sessionDirty: Tab = {
      ...folderTab('s-dirty'),
      sessionLink: { sessionId: 'n1', name: 'n', kind: 'folder-compare', locked: false },
      dirty: true,
    };
    const contentDirty: Tab = {
      ...folderTab('c-dirty'),
      contentDirty: { left: true, right: false },
    } as unknown as Tab;
    useShell.setState((st) => ({
      windows: st.windows.map((w) => ({ ...w, tabs: [...w.tabs, sessionDirty, contentDirty] })),
    }));

    await useShell.getState().closeTab('s-dirty');
    // 未弹确认框，直接关闭
    expect(useShell.getState().closeGuard).toBeNull();
    expect(useShell.getState().findTab('s-dirty')).toBeUndefined();

    await useShell.getState().closeTab('c-dirty');
    // 内容编辑守卫仍然拦截
    expect(useShell.getState().closeGuard).not.toBeNull();
  });

  it('closeWindowOnLastTab=true 关闭最后非主页标签（多窗口移除该窗口 / 单窗口保留原窗口并切回主页）', async () => {
    vi.spyOn(sessionService, 'getGlobalSettings').mockReturnValue({
      general: { closeWindowOnLastTab: true },
    });
    const w1: WindowState = {
      id: 'w1',
      title: 'w1',
      tabs: [{ id: 'h1', kind: 'home', title: '主页' } as Tab, folderTab('f1')],
      activeTabId: 'f1',
    };
    const w2: WindowState = {
      id: 'w2',
      title: 'w2',
      tabs: [{ id: 'h2', kind: 'home', title: '主页' } as Tab, folderTab('f2')],
      activeTabId: 'f2',
    };
    useShell.setState({ windows: [w1, w2], activeWindowId: 'w1' });

    await useShell.getState().closeTab('f1');
    expect(useShell.getState().windows.map((w) => w.id)).toEqual(['w2']);
    expect(useShell.getState().activeWindowId).toBe('w2');

    // 关掉最后一个窗口的会话标签：保留原窗口 w2（不销毁重建），切回已有主页 h2
    await useShell.getState().closeTab('f2');
    expect(useShell.getState().windows).toHaveLength(1);
    expect(useShell.getState().windows[0].id).toBe('w2');
    expect(useShell.getState().windows[0].tabs).toHaveLength(1);
    expect(useShell.getState().windows[0].activeTabId).toBe('h2');
  });

  it('工作区快照可无损解析恢复，且仅 showHomeOnStart=false 时启用', () => {
    const tabs = [
      { id: 'h', kind: 'home', title: '主页' } as Tab,
      folderTab('f', '/x', '/y'),
      {
        id: 'm',
        kind: 'merge3',
        title: 'm',
        merge3: { sessionId: 'sm', base: '/b', left: '/l', right: '/r' },
      } as unknown as Tab,
    ];
    const windows: WindowState[] = [{ id: 'w', title: 'w', tabs, activeTabId: 'f' }];
    const entries = workspaceEntriesOf(windows);
    expect(entries).toEqual([
      { kind: 'folder-compare', left: '/x', right: '/y' },
      { kind: 'text-merge', left: '/l', right: '/r', base: '/b' },
    ]);
    const parsed = parseWorkspaceEntries({ openWorkspace: entries } as never);
    expect(parsed).toEqual(entries);
    expect(shouldRestoreWorkspaceOnStart({ general: { showHomeOnStart: false } })).toBe(true);
    expect(shouldRestoreWorkspaceOnStart({ general: { showHomeOnStart: true } })).toBe(false);
    expect(shouldRestoreWorkspaceOnStart({})).toBe(false);
    expect(generalSettings().showHomeOnStart).toBe(true);
  });
});
