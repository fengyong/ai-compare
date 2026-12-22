import type {
  LineAlignAlgo,
  Section,
  TextDiffOptions,
  TextSectionsParams,
  TextSectionsResult,
} from '../../protocol/types';
import type { TextManualAlignSpec } from '../../protocol/generated/TextManualAlignSpec';
import type { AlignedRow } from './alignment';
import { getTextSections } from '../../ipc/engineProcess';

/** 与引擎 TextDiffOptions::default 一致（algo 由用户选择覆盖，其余可局部覆盖） */
export function defaultTextDiffOptions(
  algo: LineAlignAlgo = 'standard',
  extra?: Partial<Omit<TextDiffOptions, 'algo'>>,
): TextDiffOptions {
  return { whitespace: 'significant', ignoreCase: false, ignoreEolStyle: true, ...extra, algo };
}

/** 归一化为字段齐全的 spec（避免展开更新丢数组/布尔键） */
export function normalizeManual(m: TextManualAlignSpec = {}): Required<TextManualAlignSpec> {
  return {
    alignAnchors: [...(m.alignAnchors ?? [])],
    isolate: [...(m.isolate ?? [])],
    neverAlignImportant: m.neverAlignImportant ?? false,
    skewTolerance: m.skewTolerance ?? 0,
    proximityMatch: m.proximityMatch ?? false,
    ignore: [...(m.ignore ?? [])],
  };
}

/** 手动对齐：把左侧第 leftLine0 行（0 起）与右侧第 rightLine0 行强制并排 */
export function addManualAnchor(
  m: TextManualAlignSpec,
  leftLine0: number,
  rightLine0: number,
): TextManualAlignSpec {
  const n = normalizeManual(m);
  const next = {
    left: { start: Math.max(0, leftLine0), end: Math.max(0, leftLine0) + 1 },
    right: { start: Math.max(0, rightLine0), end: Math.max(0, rightLine0) + 1 },
  };
  // 引擎 validate 要求左右起点均严格单调不重叠：剔除与新锚点交叉/重叠或破坏顺序的旧锚点，
  // 按 left.start 排序。旧集合原本两两合法，剔除冲突后归纳保证恒通过引擎 validate。
  const kept = n.alignAnchors.filter(
    (a) =>
      (a.left.end <= next.left.start && a.right.end <= next.right.start) ||
      (a.left.start >= next.left.end && a.right.start >= next.right.end),
  );
  kept.push(next);
  kept.sort((a, b) => a.left.start - b.left.start || a.right.start - b.right.start);
  n.alignAnchors = kept;
  return n;
}

/** 隔离：左右当前行区间不参与匹配，各自成独立插入/删除块 */
export function addManualIsolate(
  m: TextManualAlignSpec,
  leftLine0: number,
  rightLine0: number,
): TextManualAlignSpec {
  const n = normalizeManual(m);
  const l = Math.max(0, leftLine0);
  const r = Math.max(0, rightLine0);
  if (leftLine0 >= 0) n.isolate.push({ side: 'left', range: { start: l, end: l + 1 } });
  if (rightLine0 >= 0) n.isolate.push({ side: 'right', range: { start: r, end: r + 1 } });
  return n;
}

/** 手动忽略：差异部分重叠区间标为 Ignored（FR-TXT-003 忽略选定部分） */
export function addManualIgnoreSection(m: TextManualAlignSpec, sec: Section): TextManualAlignSpec {
  const n = normalizeManual(m);
  if (sec.kind === 'equal' || sec.important === 'ignored') return n;
  if (sec.left) n.ignore.push({ side: 'left', range: { ...sec.left } });
  if (sec.right) n.ignore.push({ side: 'right', range: { ...sec.right } });
  return n;
}

/** 清除全部手动锚点/隔离/忽略，并复位手动开关（保留算法选择由调用方另行传入） */
export function clearManualSpec(): TextManualAlignSpec {
  return {
    alignAnchors: [],
    isolate: [],
    neverAlignImportant: false,
    skewTolerance: 0,
    proximityMatch: false,
    ignore: [],
  };
}

type SectionsFetcher = (params: TextSectionsParams) => Promise<TextSectionsResult>;

/**
 * 应用 manual/options 到引擎（首页请求触发引擎内内存重 diff），再分页拉齐全部新 sections。
 *
 * 后续页绝不重复带 manual/options（避免每页重算一遍）；支持注入 fetcher 便于纯单测。
 */
export async function fetchAllSectionsAfterRediff(
  sessionId: string,
  manual: TextManualAlignSpec,
  options?: TextDiffOptions,
  fetcher: SectionsFetcher = getTextSections,
): Promise<{ sections: Section[]; summary?: TextSectionsResult['summary'] }> {
  const pageSize = 512;
  // options 仅在用户显式修改算法/空白/大小写面板时传入；
  // 手动锚点/隔离/忽略只传 manual，引擎保持原会话 config.base 不变（不重置空白/大小写/编码设置）。
  const first = await fetcher({
    sessionId,
    offset: 0,
    count: pageSize,
    manual,
    ...(options ? { options } : {}),
  });
  const sections = [...first.sections];
  let offset = first.sections.length;
  const total = first.total;
  while (offset < total && offset < pageSize * 20_000) {
    const page = await fetcher({ sessionId, offset, count: pageSize });
    if (page.sections.length === 0) break;
    sections.push(...page.sections);
    offset += page.sections.length;
  }
  return { sections, summary: first.summary };
}

/**
 * 对齐文档行号（含缺失侧空白占位行）→ 原始文件行号（0 起）；占位空行返回 null。
 * 引擎 manual 锚点/隔离与 sections 区间全部使用原始行号，不能直接传 cursorPos().line。
 */
export function rawLineAtAlignedRow(
  rows: readonly AlignedRow[],
  side: 'left' | 'right',
  alignedRow: number,
): number | null {
  const r = rows[alignedRow];
  if (!r) return null;
  return side === 'left' ? (r.leftLine ?? null) : (r.rightLine ?? null);
}

/** 按对齐行直接定位所在差异 section（占位空行同样带 sectionId；Equal 行返回 null） */
export function diffSectionAtAlignedRow(
  sections: readonly Section[],
  rows: readonly AlignedRow[],
  alignedRow: number,
): Section | null {
  const r = rows[alignedRow];
  if (!r) return null;
  const sec = sections.find((s) => s.id === r.sectionId);
  return sec && sec.kind !== 'equal' ? sec : null;
}

/** 取对齐文档选中行区间对应的真实文件文本（剔除对齐占位空行；单行精确选区可传 singleLineSlice） */
export function selectedRealText(
  rows: readonly AlignedRow[],
  sideLines: readonly string[],
  side: 'left' | 'right',
  fromAlignedRow: number,
  toAlignedRow: number,
  singleLineSlice?: string,
): string {
  const start = Math.max(0, Math.min(fromAlignedRow, toAlignedRow));
  const end = Math.min(rows.length - 1, Math.max(fromAlignedRow, toAlignedRow));
  if (start === end && singleLineSlice !== undefined) return singleLineSlice;
  const out: string[] = [];
  for (let r = start; r <= end; r++) {
    const raw = rawLineAtAlignedRow(rows, side, r);
    if (raw !== null && raw < sideLines.length) out.push(sideLines[raw]);
  }
  return out.join('\n');
}
