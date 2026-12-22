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
  for (const w of windows) {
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
      });
    }
  }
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
    });
  }
  return out;
}

/** 按规格重新打开工作区标签（顺序打开，跳过空路径，返回成功打开的数量） */
export async function restoreWorkspaceEntries(entries: readonly WorkspaceEntry[]): Promise<number> {
  const st = useShell.getState();
  let opened = 0;
  for (const e of entries) {
    if (e.kind !== 'text-edit' && !e.right) continue;
    try {
      switch (e.kind) {
        case 'folder-compare':
          st.openFolderTab(e.left, e.right);
          break;
        case 'text-compare':
          await st.openTextTab(e.left, e.right, { emptySide: e.emptySide });
          break;
        case 'text-edit':
          await st.openEditTab(e.left);
          break;
        case 'folder-sync':
          st.openFolderSyncTab(e.left, e.right);
          break;
        case 'picture-compare':
          st.openPictureTab(e.left, e.right, { emptySide: e.emptySide });
          break;
        case 'table-compare':
          st.openTableTab(e.left, e.right, { emptySide: e.emptySide });
          break;
        case 'hex-compare':
          st.openHexTab(e.left, e.right, { emptySide: e.emptySide });
          break;
        case 'folder-merge':
          st.openFolderMergeTab(e.base ?? e.left, e.left, e.right);
          break;
        case 'text-merge':
          st.openMerge3Tab(e.base ?? e.left, e.left, e.right);
          break;
        default:
          continue;
      }
      opened += 1;
    } catch {
      // 单个会话恢复失败不阻断其余标签恢复
    }
  }
  return opened;
}
