import { beforeEach, describe, expect, it } from 'vitest';
import { resetShellForTest, useShell } from './store';
import { commandRegistry } from './commands';
// 原生菜单源码以 raw 文本引入：菜单项 id 必须与命令注册表一致
import nativeMenuSrc from '../../src-tauri/src/native_menu.rs?raw';

/**
 * 命令表与原生菜单的一致性回归（2026-12 命令审计）。
 *
 * 审计发现两类问题，本文件把它们钉死：
 * 1. `app.newTab`（新建标签页）此前只"激活已有主页标签"——已有主页时
 *    表现为无动作，没有主页时彻底静默，与标题承诺的"新建"不符。
 * 2. macOS 原生菜单只覆盖了注册表的一部分命令：书签组、编辑视图的
 *    自动换行/查找、差异文件复制、关闭标签页等在菜单栏里没有入口，
 *    用户只能靠快捷键或应用内按钮（macOS 上 Web 菜单不渲染）。
 */

/** 原生菜单里出现的命令 id（native_menu.rs 的 item(...) 调用） */
function nativeMenuIds(): string[] {
  return [...nativeMenuSrc.matchAll(/item\(\s*app,\s*&mut items,\s*"([^"]+)"/g)].map((m) => m[1]);
}

describe('命令表：新建标签页', () => {
  beforeEach(() => {
    resetShellForTest();
  });

  it('app.newTab 真正新建一个主页标签（此前只激活已有主页）', async () => {
    const before = useShell.getState().windows[0].tabs.length;
    const def = commandRegistry.get('app.newTab');
    expect(def).toBeDefined();
    await def!.run({
      sessions: {} as never,
      clipboard: {} as never,
      notice: () => undefined,
      activeTabKind: 'home',
      activeTabId: null,
    });
    const win = useShell.getState().windows[0];
    expect(win.tabs.length).toBe(before + 1);
    expect(win.tabs.at(-1)?.kind).toBe('home');
    expect(win.activeTabId).toBe(win.tabs.at(-1)?.id);
  });

  it('连续新建标签页互不影响（各自一个主页标签）', async () => {
    const def = commandRegistry.get('app.newTab')!;
    const ctx = {
      sessions: {} as never,
      clipboard: {} as never,
      notice: () => undefined,
      activeTabKind: 'home' as const,
      activeTabId: null,
    };
    await def.run(ctx);
    await def.run(ctx);
    const win = useShell.getState().windows[0];
    expect(win.tabs.filter((t) => t.kind === 'home').length).toBe(3);
  });
});

describe('命令表：原生菜单覆盖', () => {
  it('原生菜单里的每个 id 都必须是已注册命令（点了不能是死项）', () => {
    const ids = nativeMenuIds();
    expect(ids.length).toBeGreaterThan(0);
    for (const id of ids) {
      expect(commandRegistry.get(id), `原生菜单项 ${id} 未注册`).toBeDefined();
    }
  });

  it('注册表里的每条命令都有原生菜单入口或明确的等价入口', () => {
    const native = new Set(nativeMenuIds());
    // file.save / file.saveAs 在原生菜单里按标签种类分流（text/edit 都覆盖），
    // 因此 text.saveFile / text.saveFileAs / edit.saveFile / edit.saveFileAs
    // 是等价入口，不需要在菜单里重复列出。
    const equivalent = new Set([
      'text.saveFile',
      'text.saveFileAs',
      'edit.saveFile',
      'edit.saveFileAs',
    ]);
    const missing = commandRegistry
      .list()
      .filter((d) => !native.has(d.id) && !equivalent.has(d.id))
      .map((d) => d.id);
    expect(missing).toEqual([]);
  });
});
