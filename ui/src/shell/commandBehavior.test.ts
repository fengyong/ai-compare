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

describe('原生菜单版式（对齐 Beyond Compare 5）', () => {
  it('菜单顺序 = BC 的会话|操作|编辑|搜索|视图|工具|窗口|帮助', () => {
    // SubmenuBuilder::new(app, "名称") 的调用顺序即菜单栏顺序
    const order = [...nativeMenuSrc.matchAll(/SubmenuBuilder::new\(app,\s*"([^"]+)"\)/g)].map(
      (m) => m[1],
    );
    // 「文件」只在 text 档案里构建；文件夹比较档案的顺序必须与 BC 一致
    // （首项是应用菜单，BC 对应「Beyond Compare」）
    const bcOrder = ['ai-compare', '会话', '操作', '编辑', '搜索', '视图', '工具', '窗口', '帮助'];
    const folderOrder = order.filter((n) => n !== '文件');
    expect(folderOrder).toEqual(bcOrder);
  });

  it('文件夹比较档案**不含**「文件」菜单（BC 文件夹比较上下文没有该菜单）', () => {
    // 文件菜单的构建位于 `if profile == MenuProfile::Text` 分支内
    const textBranch = nativeMenuSrc.slice(
      nativeMenuSrc.indexOf('if profile == MenuProfile::Text'),
    );
    expect(textBranch).toContain('SubmenuBuilder::new(app, "文件")');
    // 该分支之前不得出现「文件」菜单
    const before = nativeMenuSrc.slice(0, nativeMenuSrc.indexOf('if profile == MenuProfile::Text'));
    expect(before).not.toContain('SubmenuBuilder::new(app, "文件")');
  });

  it('目录比较的新命令有原生菜单入口（重新比较 / 比较内容…）', () => {
    const ids = nativeMenuIds();
    expect(ids).toContain('folder.restartCompare');
    expect(ids).toContain('folder.compareContent');
    expect(commandRegistry.get('folder.restartCompare')).toBeDefined();
    expect(commandRegistry.get('folder.compareContent')).toBeDefined();
  });
});

describe('报告入口门禁（引擎不支持 DirMerge 会话报告）', () => {
  it('app.report 在 home / folder-merge 标签下不可用，其余会话可用', () => {
    const def = commandRegistry.get('app.report')!;
    for (const kind of ['home', 'merge'] as const) {
      expect(
        def.when!({
          activeTabKind: kind,
          activeTabId: null,
          sessions: {} as never,
          clipboard: {} as never,
          notice: () => undefined,
        }),
      ).toBe(false);
    }
    for (const kind of ['text', 'folder', 'table', 'hex', 'picture', 'merge3', 'sync'] as const) {
      expect(
        def.when!({
          activeTabKind: kind,
          activeTabId: null,
          sessions: {} as never,
          clipboard: {} as never,
          notice: () => undefined,
        }),
      ).toBe(true);
    }
  });
});
