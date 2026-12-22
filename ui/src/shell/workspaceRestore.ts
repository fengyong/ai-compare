import type { SessionKind } from '../session/model';
import type { DiffSide } from '../protocol/types';
import type { StateDoc } from '../session/model';
import { readGroup } from '../session/scopes';
import { specsOfTab, sessionKindOfTab } from './sessionSpecs';
import type { WindowState } from './shellState';
import { useShell } from './store';

/** 工作区恢复项：非主页标签的会话类型与规格 */
export interface WorkspaceEntry {
  kind: SessionKind;
  left: string;
  right: string;
  base?: string;
  emptySide?: DiffSide;
  /** 多窗口分组序号（0/缺省 = 启动活动主窗口；>=1 依次新建窗口恢复） */
  win?: number;
}

const KINDS = new Set<SessionKind>([
  'folder-compare',
  'text-compare',
  'text-edit',
  'folder-sync',
  'picture-compare',
  'table-compare',
  'hex-compare',
  'folder-merge',
  'text-merge',
]);

export function shouldRestoreWorkspaceOnStart(globalSettings: {
  [group: string]: { [key: string]: unknown };
}): boolean {
  return readGroup(globalSettings, 'general').showHomeOnStart === false;
}

export function workspaceEntriesOf(windows: WindowState[]): WorkspaceEntry[] {
  const out: WorkspaceEntry[] = [];
  windows.forEach((w, wi) => {
    for (const t of w.tabs) {
      if (t.kind === 'home') continue;
      const specs = specsOfTab(t);
      if (!specs.left) continue;
      const kind = sessionKindOfTab(t.kind);
      out.push({
        kind,
        left: specs.left,
        right: specs.right,
        ...(specs.base ? { base: specs.base } : {}),
        ...(specs.emptySide ? { emptySide: specs.emptySide } : {}),
        ...(wi > 0 ? { win: wi } : {}),
      });
    }
  });
  return out;
}

export function parseWorkspaceEntries(ui: StateDoc['ui'] | null | undefined): WorkspaceEntry[] {
  const raw = ui?.openWorkspace;
  if (!Array.isArray(raw)) return [];
  const out: WorkspaceEntry[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const r = item as Record<string, unknown>;
    if (typeof r.kind !== 'string' || !KINDS.has(r.kind as SessionKind)) continue;
    if (typeof r.left !== 'string' || !r.left) continue;
    out.push({
      kind: r.kind as SessionKind,
      left: r.left,
      right: typeof r.right === 'string' ? r.right : '',
      ...(typeof r.base === 'string' ? { base: r.base } : {}),
      ...(r.emptySide === 'left' || r.emptySide === 'right' ? { emptySide: r.emptySide } : {}),
      ...(typeof r.win === 'number' && Number.isInteger(r.win) && r.win > 0 ? { win: r.win } : {}),
    });
  }
  return out;
}

/** 移除指定 id 的主页标签（closeTab 不处理 home 标签；仅删 home 不影响引擎会话） */
export function removeHomeTabsByIds(ids: ReadonlySet<string>): void {
  if (ids.size === 0) return;
  useShell.setState((st) => ({
    windows: st.windows.map((w) => {
      const removedActive =
        w.activeTabId &&
        ids.has(w.activeTabId) &&
        w.tabs.find((t) => t.id === w.activeTabId)?.kind === 'home';
      const filtered = w.tabs.filter((t) => !(t.kind === 'home' && ids.has(t.id)));
      // 防御：绝不把某个窗口掏成 0 标签空壳（真实调用方只在已打开其它标签时清理初始主页）
      const tabs = filtered.length === 0 ? w.tabs : filtered;
      const activeTabId =
        removedActive || !tabs.some((t) => t.id === w.activeTabId)
          ? (tabs[0]?.id ?? '')
          : w.activeTabId;
      const title = tabs.find((t) => t.id === activeTabId)?.title ?? w.title;
      return { ...w, tabs, activeTabId, title };
    }),
  }));
}

/** 按规格重新打开工作区标签：按 win 分组还原多窗口归属，不残留多余主页标签 */
export async function restoreWorkspaceEntries(entries: readonly WorkspaceEntry[]): Promise<number> {
  let opened = 0;
  if (entries.length === 0) return 0;
  const mainWinId = useShell.getState().activeWindowId;
  const mainGroup = entries.filter((e) => (e.win ?? 0) === 0);
  const otherGroups = new Map<number, WorkspaceEntry[]>();
  for (const e of entries) {
    const w = e.win ?? 0;
    if (w <= 0) continue;
    const list = otherGroups.get(w) ?? [];
    list.push(e);
    otherGroups.set(w, list);
  }

  const countNonHome = (wid: string): number =>
    useShell
      .getState()
      .windows.find((w) => w.id === wid)
      ?.tabs.filter((t) => t.kind !== 'home').length ?? 0;

  const openOne = async (e: WorkspaceEntry, windowId: string): Promise<void> => {
    const st = useShell.getState();
    const beforeNonHome = countNonHome(windowId);
    const opts = { windowId, ...(e.emptySide ? { emptySide: e.emptySide } : {}) };
    switch (e.kind) {
      case 'folder-compare':
        st.openFolderTab(e.left, e.right, opts);
        break;
      case 'text-compare':
        await st.openTextTab(e.left, e.right, opts);
        break;
      case 'text-edit':
        await st.openEditTab(e.left, opts);
        break;
      case 'folder-sync':
        st.openFolderSyncTab(e.left, e.right, opts);
        break;
      case 'picture-compare':
        st.openPictureTab(e.left, e.right, opts);
        break;
      case 'table-compare':
        st.openTableTab(e.left, e.right, opts);
        break;
      case 'hex-compare':
        st.openHexTab(e.left, e.right, opts);
        break;
      case 'folder-merge':
        st.openFolderMergeTab(e.base ?? e.left, e.left, e.right, opts);
        break;
      case 'text-merge':
        st.openMerge3Tab(e.base ?? e.left, e.left, e.right, opts);
        break;
      default:
        return;
    }
    // 只按目标窗口真实新增的非主页标签数计数：opener 静默失败/未建标签不算恢复成功
    const afterNonHome = countNonHome(windowId);
    if (afterNonHome > beforeNonHome) opened += afterNonHome - beforeNonHome;
  };

  const openGroup = async (list: WorkspaceEntry[], windowId: string): Promise<number> => {
    const before = opened;
    for (const e of list) {
      if (e.kind !== 'text-edit' && !e.right) continue;
      try {
        await openOne(e, windowId);
      } catch {
        // 单个会话恢复失败不阻断其余标签恢复
      }
    }
    return opened - before;
  };

  await openGroup(mainGroup, mainWinId);

  for (const key of [...otherGroups.keys()].sort((a, b) => a - b)) {
    const group = otherGroups.get(key)!;
    useShell.getState().openNewWindow({ withHomeTab: true });
    const newWinId = useShell.getState().activeWindowId;
    const newHomeId = useShell
      .getState()
      .windows.find((w) => w.id === newWinId)
      ?.tabs.find((t) => t.kind === 'home')?.id;
    const groupOpened = await openGroup(group, newWinId);
    if (groupOpened > 0 && newHomeId) {
      removeHomeTabsByIds(new Set([newHomeId]));
    }
  }

  if (opened > 0) {
    useShell.getState().activateWindow(mainWinId);
  }
  return opened;
}
