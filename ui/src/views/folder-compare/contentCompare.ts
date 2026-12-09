/**
 * 手动内容比较（R3-16，FR-DIR-012「操作 > 比较内容」）的数据面：
 * 目标行选择、能力位判定、五态结果摘要。视图层只负责渲染与调用 RPC，
 * 判定口径全部在这里（可在 node 环境单测，不依赖 jsdom）。
 */

import type {
  ContentCompareMethod,
  ContentCompareResult,
  DirCompareContentParams,
  DirContentCompareRow,
  DirRow,
  EngineCapabilities,
} from '../../protocol/types';
import { F } from './localStrings';

/** 旧引擎无 dir/compareContent 入口：调用方必须提示不支持，不得当成"已比较" */
export function contentCompareSupported(caps: EngineCapabilities | null | undefined): boolean {
  return caps?.dirCompareContent === true;
}

/**
 * 只有两侧都存在的文件行能比较内容（目录行/孤立项跳过，BC 语义）。
 *
 * R3-21：侧元数据在协议里是**可选字段**（缺键 = 该侧不存在），因此这里
 * 必须同时排除 null 与 undefined —— 只判 null 会把「缺侧」误判成「有侧」。
 */
export function isContentComparable(row: DirRow): boolean {
  return row.kind === 'file' && row.left != null && row.right != null;
}

/**
 * 选中行 → 待比较 id。未选中任何可比较行时返回空数组 = 交引擎比较全部
 * 已配对文件行（dir/compareContent 的 ids 空语义）。
 *
 * **目录也带上**：BC 的「比较内容」选中文件夹时是递归比较该文件夹下的所有
 * 文件（引擎侧把目录 id 展开为其后代文件）。此前只送文件 id → 选中目录时
 * 引擎逐个跳过，等于点了没反应。
 */
export function compareTargetIds(rows: readonly DirRow[], selected: ReadonlySet<string>): string[] {
  return rows
    .filter(
      (r) =>
        selected.has(r.id) &&
        (r.kind === 'dir'
          ? r.left != null && r.right != null // 目录：两侧都在才可比（单侧目录没有配对文件）
          : isContentComparable(r)),
    )
    .map((r) => r.id);
}

/**
 * 目录 id → 其后代**文件** id 列表（BC 语义：选中文件夹 → 递归比较其下所有文件）。
 *
 * 判定用行 id 的前缀（树形 id = 相对路径，目录 id 是其后代 id 的前缀）。
 * 后代必须是两侧都在的文件行（单侧文件没有可比内容）。
 */
export function descendantFileIds(rows: readonly DirRow[], dirId: string): string[] {
  const prefix = dirId.endsWith('/') ? dirId : `${dirId}/`;
  const out: string[] = [];
  for (const r of rows) {
    if (r.id === dirId || !r.id.startsWith(prefix)) continue;
    if (r.kind !== 'file') continue;
    if (r.left == null || r.right == null) continue;
    out.push(r.id);
  }
  return out;
}

export interface CompareTargetOptions {
  /** 把目录展开成其后代文件 id（客户端可控「包含隐藏项」过滤） */
  expandDirs?: boolean;
  /** 是否包含被显示过滤器隐藏的行（BC「在操作中包含隐藏的项目」） */
  includeHidden?: boolean;
}

/**
 * 送给引擎的比较目标 id 列表（FR-DIR-012）。
 *
 * - `expandDirs=false`（默认）：目录 id 原样送引擎，由引擎展开其后代文件
 *   （引擎侧已实现目录递归，见 ai-dir/session.rs compare_content）；
 * - `expandDirs=true`：客户端展开目录 —— 只有这样才能按行级 `hidden` 标记
 *   过滤隐藏项（BC 的「在操作中包含隐藏的项目」复选框）；
 * - `includeHidden=false`（默认）：被显示过滤器隐藏的行不参与比较。
 */
export function compareTargetIdsWithOptions(
  rows: readonly DirRow[],
  selected: ReadonlySet<string>,
  options: CompareTargetOptions = {},
): string[] {
  const { expandDirs = false, includeHidden = false } = options;
  const out: string[] = [];
  for (const r of rows) {
    if (!selected.has(r.id)) continue;
    if (!includeHidden && r.hidden) continue;
    if (r.kind === 'dir') {
      if (r.left == null || r.right == null) continue; // 单侧目录没有配对文件
      if (!expandDirs) {
        out.push(r.id);
        continue;
      }
      for (const id of descendantFileIds(rows, r.id)) {
        const child = rows.find((x) => x.id === id);
        if (!child) continue;
        if (!includeHidden && child.hidden) continue;
        out.push(id);
      }
      continue;
    }
    if (!isContentComparable(r)) continue;
    out.push(r.id);
  }
  return out;
}

/** 一侧的内容摘要（BC「选择内容」对话框里的文件数/文件夹数/体积） */
export interface CompareSideSummary {
  files: number;
  folders: number;
  bytes: number;
}

/**
 * 两侧摘要（BC 前置对话框）。范围 = 选中项及其后代；未选中任何项 = 全部行。
 *
 * 计数口径与 BC 一致：分别统计两侧**存在**的文件数/文件夹数与字节数
 * （左侧目录的体积按其自身条目计，不含后代 —— 后代单独计）。
 */
export function compareSideSummary(
  rows: readonly DirRow[],
  selected: ReadonlySet<string>,
): { left: CompareSideSummary; right: CompareSideSummary } {
  const scope = scopeRows(rows, selected);
  const acc = (side: 'left' | 'right'): CompareSideSummary => {
    let files = 0;
    let folders = 0;
    let bytes = 0;
    for (const r of scope) {
      const info = r[side];
      if (info == null) continue;
      if (r.kind === 'dir') folders += 1;
      else {
        files += 1;
        bytes += info.size ?? 0;
      }
    }
    return { files, folders, bytes };
  };
  return { left: acc('left'), right: acc('right') };
}

/** 选中项 + 其后代（目录展开到子行）；未选中 = 全部行 */
function scopeRows(rows: readonly DirRow[], selected: ReadonlySet<string>): readonly DirRow[] {
  if (selected.size === 0) return rows;
  const ids = new Set<string>();
  for (const r of rows) {
    if (!selected.has(r.id)) continue;
    ids.add(r.id);
    if (r.kind !== 'dir') continue;
    const prefix = r.id.endsWith('/') ? r.id : `${r.id}/`;
    for (const c of rows) if (c.id.startsWith(prefix)) ids.add(c.id);
  }
  return rows.filter((r) => ids.has(r.id));
}


export function buildCompareContentParams(
  sessionId: string,
  ids: readonly string[],
  method?: ContentCompareMethod,
): DirCompareContentParams {
  return { sessionId, ids: [...ids], method };
}

export const RESULT_LABELS: Record<ContentCompareResult, string> = {
  binarySame: F.contentCompareBinarySame,
  binaryDiff: F.contentCompareBinaryDiff,
  rulesSame: F.contentCompareRulesSame,
  unimportantDiff: F.contentCompareUnimportantDiff,
  importantDiff: F.contentCompareImportantDiff,
};

export interface ContentCompareSummary {
  total: number;
  counts: Record<ContentCompareResult, number>;
  /** 一行摘要（结果对话框标题下方） */
  message: string;
}

const EMPTY_COUNTS: Record<ContentCompareResult, number> = {
  binarySame: 0,
  binaryDiff: 0,
  rulesSame: 0,
  unimportantDiff: 0,
  importantDiff: 0,
};

/** 五态计数 + 摘要文案（FR-DIR-012 结果枚举；CRC/二进制只产出前两态） */
export function summarizeContentCompare(
  results: readonly DirContentCompareRow[],
): ContentCompareSummary {
  const counts = { ...EMPTY_COUNTS };
  for (const r of results) counts[r.result] += 1;
  const parts = (Object.keys(counts) as ContentCompareResult[])
    .filter((k) => counts[k] > 0)
    .map((k) => `${RESULT_LABELS[k]} ${counts[k]}`);
  return {
    total: results.length,
    counts,
    message: parts.length > 0 ? parts.join('，') : F.contentCompareEmpty,
  };
}
