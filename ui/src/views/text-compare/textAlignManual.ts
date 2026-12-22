import type {
  LineAlignAlgo,
  Section,
  TextDiffOptions,
  TextSectionsParams,
  TextSectionsResult,
} from '../../protocol/types';
import type { TextManualAlignSpec } from '../../protocol/generated/TextManualAlignSpec';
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
  n.alignAnchors.push({
    left: { start: Math.max(0, leftLine0), end: Math.max(0, leftLine0) + 1 },
    right: { start: Math.max(0, rightLine0), end: Math.max(0, rightLine0) + 1 },
  });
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
  n.isolate.push({ side: 'left', range: { start: l, end: l + 1 } });
  n.isolate.push({ side: 'right', range: { start: r, end: r + 1 } });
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
  algo: LineAlignAlgo,
  fetcher: SectionsFetcher = getTextSections,
  optionsExtra?: Partial<Omit<TextDiffOptions, 'algo'>>,
): Promise<{ sections: Section[]; summary?: TextSectionsResult['summary'] }> {
  const pageSize = 512;
  const first = await fetcher({
    sessionId,
    offset: 0,
    count: pageSize,
    manual,
    options: defaultTextDiffOptions(algo, optionsExtra),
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
