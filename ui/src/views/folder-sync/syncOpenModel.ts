import type { DirRow } from '../../protocol/types';
import { resolveViewKind } from '../../shell/settings/formatsModel';
import { effectiveFormatsFromSettings } from '../../shell/settings/formatsRuntime';
import type { SyncPlanRow } from './syncPlan';

type FormatsArg = Parameters<typeof resolveViewKind>[0];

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

/**
 * 由同步计划行构造左右真实文件地址与应打开的视图类型。
 *
 * 优先用关联的 `DirRow.leftPath/rightPath`（与目录双击 openChild 同口径：
 * 兼容异名手动对齐与两侧孤立项）；无 DirRow 时才按 `effectiveOp` 方向解析
 * sourcePath/targetPath/operationPath —— 因为 sourcePath 是“源侧”而非固定左侧。
 */
export function buildSyncOpenTarget(
  folderLeft: string,
  folderRight: string,
  pr: Pick<
    SyncPlanRow,
    'kind' | 'name' | 'path' | 'effectiveOp' | 'sourcePath' | 'targetPath' | 'operationPath'
  >,
  dirRow?: Pick<DirRow, 'leftPath' | 'rightPath'> | null,
  formats: FormatsArg = effectiveFormatsFromSettings(),
): SyncOpenTarget {
  let lRel: string;
  let rRel: string;
  let emptySide: 'left' | 'right' | undefined;
  if (dirRow) {
    lRel = dirRow.leftPath || dirRow.rightPath || pr.path;
    rRel = dirRow.rightPath || dirRow.leftPath || pr.path;
    emptySide = !dirRow.leftPath ? 'left' : !dirRow.rightPath ? 'right' : undefined;
  } else if (pr.effectiveOp === 'copyRightToLeft') {
    lRel = pr.targetPath || pr.path;
    rRel = pr.sourcePath || lRel;
  } else if (pr.effectiveOp === 'deleteRight' || pr.effectiveOp === 'touchRight') {
    rRel = pr.operationPath || pr.path;
    lRel = rRel;
  } else if (pr.effectiveOp === 'deleteLeft' || pr.effectiveOp === 'touchLeft') {
    lRel = pr.operationPath || pr.path;
    rRel = lRel;
  } else {
    lRel = pr.sourcePath || pr.path;
    rRel = pr.targetPath || lRel;
  }
  const left = joinBase(folderLeft, lRel);
  const right = joinBase(folderRight, rRel);
  if (pr.kind === 'dir') {
    return { left, right, name: pr.name, kind: 'folder' };
  }
  const vk = resolveViewKind(formats, pr.name);
  const kind = vk === 'table' || vk === 'hex' || vk === 'picture' ? vk : 'text';
  return { left, right, name: pr.name, kind, ...(emptySide ? { emptySide } : {}) };
}
