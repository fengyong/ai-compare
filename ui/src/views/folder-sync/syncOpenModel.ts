import { resolveViewKind } from '../../shell/settings/formatsModel';
import { effectiveFormatsFromSettings } from '../../shell/settings/formatsRuntime';

type FormatsArg = Parameters<typeof resolveViewKind>[0];
import type { SyncPlanRow } from './syncPlan';

export interface SyncOpenTarget {
  left: string;
  right: string;
  name: string;
  kind: 'folder' | 'text' | 'table' | 'hex' | 'picture';
  emptySide?: 'left' | 'right';
}

function joinBase(base: string, rel: string): string {
  return `${base.replace(/[\\/]+$/, '')}/${rel.replace(/^[\\/]+/, '')}`;
}

/** 由同步计划行构造左右真实文件地址与应打开的视图类型（R3-03：优先真实侧路径） */
export function buildSyncOpenTarget(
  folderLeft: string,
  folderRight: string,
  pr: Pick<SyncPlanRow, 'kind' | 'name' | 'path' | 'sourcePath' | 'targetPath'>,
  formats: FormatsArg = effectiveFormatsFromSettings(),
): SyncOpenTarget | null {
  const lRel = pr.sourcePath && pr.sourcePath.length > 0 ? pr.sourcePath : pr.path;
  const rRel = pr.targetPath && pr.targetPath.length > 0 ? pr.targetPath : pr.path;
  // sourcePath 可能来自异名对齐左侧，targetPath 来自右侧；两侧都退化为行 id 兜底
  const left = joinBase(folderLeft, lRel || rRel);
  const right = joinBase(folderRight, rRel || lRel);
  const emptySide =
    !pr.sourcePath && pr.targetPath
      ? 'left'
      : !pr.targetPath && pr.sourcePath
        ? 'right'
        : undefined;
  if (pr.kind === 'dir') {
    return { left, right, name: pr.name, kind: 'folder' };
  }
  const vk = resolveViewKind(formats, pr.name);
  if (vk === 'table' || vk === 'hex' || vk === 'picture') {
    return { left, right, name: pr.name, kind: vk, ...(emptySide ? { emptySide } : {}) };
  }
  return { left, right, name: pr.name, kind: 'text', ...(emptySide ? { emptySide } : {}) };
}
