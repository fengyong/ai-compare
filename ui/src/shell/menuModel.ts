import type { CommandCategory, CommandContext, CommandDef } from './commands';

/**
 * 菜单栏 / 工具栏模型（docs/01 附录 F 命令矩阵 + FR-UI-003）。
 * 单一数据源 = commandRegistry.list()；菜单按 category 分组、按 when 门控
 * 灰显，工具栏按收藏 id 顺序取可用命令，布局可循环切换。
 */

export type MenuId =
  | 'app'
  | 'session'
  | 'file'
  | 'action'
  | 'edit'
  | 'search'
  | 'view'
  | 'tools'
  | 'window'
  | 'help';

/**
 * 菜单顺序 = BC5 的菜单栏顺序：
 * `会话 | 操作 | 编辑 | 搜索 | 视图 | 工具 | 窗口 | 帮助`（文件夹比较上下文无「文件」）。
 *
 * 「文件」夹在「会话」与「操作」之间，且**仅在有可用命令时显示**
 * （保存文件/另存文件为只在文本/编辑标签可用 → 其它上下文本组为空 → 整组隐藏），
 * 因此文件夹比较上下文下渲染出的顺序与 BC 完全一致。
 */
export const MENU_IDS: readonly MenuId[] = [
  'app',
  'session',
  'file',
  'action',
  'edit',
  'search',
  'view',
  'tools',
  'window',
  'help',
];

export const MENU_CATEGORIES: Record<MenuId, readonly CommandCategory[]> = {
  app: ['程序'],
  session: ['会话'],
  file: ['文件'],
  edit: ['编辑'],
  action: ['操作'],
  search: ['搜索'],
  view: ['视图'],
  tools: ['工具'],
  window: ['窗口'],
  help: [],
};

/** BC 菜单分组线：这些命令之前插入分隔线。 */
const SEPARATOR_BEFORE = new Set([
  'session.saveAs',
  'session.swapSides',
  'app.clipboardCompare',
  'text.saveFileAs',
  'edit.saveFileAs',
  'search.nextDiffFile',
  'text.toggleWrap',
  'app.report',
  'window.mergeAll',
]);

export interface MenuEntry {
  def: CommandDef;
  enabled: boolean;
  separatorBefore: boolean;
}

export interface MenuGroup {
  id: MenuId;
  entries: MenuEntry[];
}

/** when 门控：无 when 视为全局可用；不可用时灰显而非隐藏（BC 菜单惯例） */
export function commandEnabled(def: CommandDef, ctx: CommandContext): boolean {
  return def.when ? def.when(ctx) : true;
}

const COMMAND_ORDER: Record<string, number> = {
  'app.settings': 10,
  'app.fileFormats': 20,
  'app.about': 30,
  'app.newTab': 10,
  'app.newWindow': 20,
  'session.save': 30,
  'session.saveAs': 40,
  'session.settings': 50,
  'session.lock': 60,
  'session.swapSides': 70,
  'app.report': 80,
  'text.saveFile': 10,
  'text.saveFileAs': 20,
  'edit.saveFile': 10,
  'edit.saveFileAs': 20,
  'folder.copyToLeft': 10,
  'folder.copyToRight': 20,
  'folder.markSelection': 30,
  'search.nextDiffFile': 40,
  'search.prevDiffFile': 50,
  'text.nextDiff': 10,
  'text.prevDiff': 20,
  'text.toggleWrap': 10,
  'text.toggleDetails': 20,
  'text.toggleBookmark': 30,
  'app.clipboardCompare': 10,
  'app.clipboardHistory': 20,
  'app.toolbarLayout': 30,
  'tab.next': 10,
  'tab.prev': 20,
  'window.mergeAll': 30,
  'window.detachTab': 40,
};

export function groupCommands(defs: CommandDef[], ctx: CommandContext): MenuGroup[] {
  return MENU_IDS.map((id) => {
    const categories = MENU_CATEGORIES[id];
    const entries = defs
      .filter((d) => categories.includes(d.category))
      .sort(
        (a, b) =>
          (COMMAND_ORDER[a.id] ?? 1000) - (COMMAND_ORDER[b.id] ?? 1000) ||
          a.title.localeCompare(b.title),
      )
      .map((def) => ({
        def,
        enabled: commandEnabled(def, ctx),
        separatorBefore: SEPARATOR_BEFORE.has(def.id),
      }));
    return { id, entries };
  });
}

/** 工具栏收藏命令（按 BC 常用度排序；未注册或当前视图不可用则跳过） */
export const TOOLBAR_FAVORITES: readonly string[] = [
  'app.newTab',
  'session.save',
  'app.settings',
  'app.report',
  'text.toggleWrap',
  'text.toggleDetails',
];

export function toolbarCommands(
  defs: CommandDef[],
  ctx: CommandContext,
  favorites: readonly string[] = TOOLBAR_FAVORITES,
): CommandDef[] {
  const byId = new Map(defs.map((d) => [d.id, d]));
  return favorites
    .map((id) => byId.get(id))
    .filter((d): d is CommandDef => d !== undefined && commandEnabled(d, ctx));
}

export type ToolbarLayout = 'large' | 'compact' | 'hidden';

export const TOOLBAR_LAYOUTS: readonly ToolbarLayout[] = ['large', 'compact', 'hidden'];

/** 右键工具栏循环切换布局（FR-UI-003 工具栏显示/隐藏与布局切换） */
export function nextToolbarLayout(current: ToolbarLayout): ToolbarLayout {
  const idx = TOOLBAR_LAYOUTS.indexOf(current);
  return TOOLBAR_LAYOUTS[(idx + 1) % TOOLBAR_LAYOUTS.length];
}

/** compact 布局用短标签（取标题前两字），large 用完整标题 */
export function toolbarLabel(def: CommandDef, layout: ToolbarLayout): string {
  return layout === 'compact' ? def.title.slice(0, 2) : def.title;
}

/**
 * 统一命令执行入口：命令 run 可能是 async 且抛错，菜单/工具栏若直接
 * `void def.run(ctx)` 会产生未捕获的 Promise rejection（静默失败）。
 */
export async function runCommandSafely(
  def: CommandDef,
  ctx: CommandContext,
  notice: (msg: string) => void,
): Promise<void> {
  try {
    await def.run(ctx);
  } catch (err) {
    notice(`命令执行失败：${err instanceof Error ? err.message : String(err)}`);
  }
}
