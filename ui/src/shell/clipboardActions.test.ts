import { beforeEach, describe, expect, it, vi } from 'vitest';
import { clipboardStore } from '../lib/clipboardStore';
import { S } from '../strings';
import {
  captureClipboard,
  compareClipboardEntry,
  compareLatestClipboard,
  comparePathWithClipboard,
  compareSelectionWithClipboard,
  compareClipboardOnSide,
} from './clipboardActions';
import { activeWindowSelector, bootstrapShell, resetShellForTest, useShell } from './store';

const notices: string[] = [];
const notice = (m: string) => notices.push(m);
const gateway = (text: string) => ({
  readText: async () => text,
  writeText: async () => {},
});

beforeEach(() => {
  resetShellForTest();
  vi.restoreAllMocks();
  clipboardStore.clear();
  notices.length = 0;
  bootstrapShell();
});

describe('剪贴板比较动作（FR-CLIP-002/004）', () => {
  it('历史不足两条时提示且不打开标签', async () => {
    await compareLatestClipboard(notice);
    expect(notices).toContain(S.clip.needTwo);
    expect(activeWindowSelector(useShell.getState())!.tabs).toHaveLength(1);
  });

  it('capture 两次后最近两条比较打开 text 标签（较旧在左、最新在右）', async () => {
    await captureClipboard(gateway('older\nshared\n'));
    await captureClipboard(gateway('newer\nshared\n'));
    await compareLatestClipboard(notice);
    const win = activeWindowSelector(useShell.getState())!;
    expect(win.tabs).toHaveLength(2);
    const tab = win.tabs[1];
    expect(tab.kind).toBe('text');
    expect(tab.text?.left.path).toMatch(/^clipboard:\/\/\d+$/);
    expect(tab.text?.right.path).toMatch(/^clipboard:\/\/\d+$/);
    expect(tab.text?.left.path).not.toBe(tab.text?.right.path);
  });

  it('与剪贴板比较：左侧保持文件路径、右侧为剪贴板规格', async () => {
    await comparePathWithClipboard('/tmp/left.c', gateway('clip text\n'), notice);
    const tab = activeWindowSelector(useShell.getState())!.tabs[1];
    expect(tab.text?.left.path).toBe('/tmp/left.c');
    expect(tab.text?.right.path).toMatch(/^clipboard:\/\//);
  });

  it('剪贴板为空时提示且不打开标签', async () => {
    await comparePathWithClipboard('/tmp/left.c', gateway(''), notice);
    expect(notices).toContain(S.clip.empty);
    expect(activeWindowSelector(useShell.getState())!.tabs).toHaveLength(1);
  });

  it('面板单条比较取相邻条目', async () => {
    clipboardStore.add('a\n');
    clipboardStore.add('b\n');
    clipboardStore.add('c\n');
    const mid = clipboardStore.list()[1].id;
    await compareClipboardEntry(mid, notice);
    expect(activeWindowSelector(useShell.getState())!.tabs).toHaveLength(2);
  });

  it('面板开关由 UiSlice 驱动', () => {
    expect(useShell.getState().clipboardPanelOpen).toBe(false);
    useShell.getState().toggleClipboardPanel(true);
    expect(useShell.getState().clipboardPanelOpen).toBe(true);
    useShell.getState().toggleClipboardPanel();
    expect(useShell.getState().clipboardPanelOpen).toBe(false);
  });
});

describe('剪贴板选区与置左/置右比较（FR-CLIP-004）', () => {
  it('选中文本作为左侧临时内容、剪贴板作为右侧打开比较', async () => {
    await compareSelectionWithClipboard(
      '选区一行\n第二行',
      '/tmp/left.txt',
      gateway('剪贴板内容'),
      notice,
    );
    const tab = activeWindowSelector(useShell.getState())!.tabs.at(-1)!;
    expect(tab.kind).toBe('text');
    const lId = Number(tab.text!.left.path.replace('clipboard://', ''));
    const rId = Number(tab.text!.right.path.replace('clipboard://', ''));
    expect(clipboardStore.getText(lId)).toBe('选区一行\n第二行');
    expect(clipboardStore.getText(rId)).toBe('剪贴板内容');
  });

  it('无选区时回落到左文件路径；剪贴板置右时顺序正确', async () => {
    await compareSelectionWithClipboard(null, '/tmp/fallback.txt', gateway('右侧剪贴板'), notice);
    let tab = activeWindowSelector(useShell.getState())!.tabs.at(-1)!;
    expect(tab.text?.left.path).toBe('/tmp/fallback.txt');

    await compareClipboardOnSide('right', null, '/tmp/pane.txt', gateway('剪贴板文本'), notice);
    tab = activeWindowSelector(useShell.getState())!.tabs.at(-1)!;
    expect(tab.text?.right.path).toMatch(/^clipboard:\/\/\d+$/);
    expect(tab.text?.left.path).toBe('/tmp/pane.txt');
  });
});

describe('剪贴板置左/右比较使用活动侧路径回落', () => {
  it('无选区且活动侧为右窗格时，剪贴板置左比较的另一侧用右文件而非固定左文件', async () => {
    const { registerTextView, resetTextViewBusForTest } =
      await import('../views/text-compare/textViewBus');
    const { commandRegistry } = await import('./commands');
    const { resetShellForTest: resetStore, bootstrapShell: boot } = await import('./store');
    resetStore();
    boot();
    // 打开文本比较标签（openTextTab 在测试环境用真实路径文本对）
    const dir1 = 'clipboard-left.txt';
    const dir2 = 'clipboard-active-right.txt';
    await useShell.getState().openTextTab(dir1, dir2);
    const off = registerTextView({
      toggleWrap: () => {},
      toggleBookmark: () => {},
      gotoBookmark: () => {},
      clearBookmarks: () => {},
      setBookmarkAtCursor: () => {},
      saveFile: () => {},
      saveFileAs: () => {},
      prevDiff: () => {},
      nextDiff: () => {},
      toggleDetails: () => {},
      copyToLeft: () => {},
      copyToRight: () => {},
      selectionOrSectionText: () => null, // 无选区 → 走活动侧路径回落
      activePanePath: () => dir2, // 活动侧是右窗格
    });
    try {
      const def = commandRegistry.get('text.clipboardToLeft')!;
      const ctx = {
        activeTabKind: 'text',
        activeTabId: useShell.getState().windows[0].activeTabId,
        sessions: {},
        clipboard: gateway('剪贴板文字ABC'),
        notice,
      } as never;
      await def.run(ctx);
      const tab = activeWindowSelector(useShell.getState())!.tabs.at(-1)!;
      // clipboardToLeft：左侧是剪贴板，右侧是活动侧回落路径（dir2）
      expect(tab.text!.left.path).toMatch(/^clipboard:\/\//);
      const lId = Number(tab.text!.left.path.replace('clipboard://', ''));
      expect(clipboardStore.getText(lId)).toBe('剪贴板文字ABC');
      expect(tab.text!.right.path).toBe(dir2);
    } finally {
      off();
      resetTextViewBusForTest();
    }
  });
});
