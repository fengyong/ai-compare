import type { TableOptionsSpec } from '../../protocol/generated/TableOptionsSpec';

export interface TableOptionForm {
  delimiter: string;
  hasHeader: boolean;
  columnAlign: 'none' | 'byLeftName' | 'byRightName';
  rowAlign: 'unaligned' | 'standard';
  keyColumnsText: string;
  skewTolerance: number;
  caseUnimportant: boolean;
  whitespace: 'significant' | 'ignoreAmount' | 'ignoreAll';
  numericTolerance: number;
}

export const DEFAULT_TABLE_OPTION_FORM: TableOptionForm = {
  delimiter: ',',
  hasHeader: true,
  columnAlign: 'none',
  rowAlign: 'unaligned',
  keyColumnsText: '',
  skewTolerance: 5,
  caseUnimportant: false,
  whitespace: 'significant',
  numericTolerance: 0,
};

/**
 * 解析分隔符输入：`\t` / `tab`（不区分大小写）视为制表符；多字符取首字符；空串视为默认逗号。
 */
export function normalizeDelimiter(raw: string): string {
  // 显式单空格就是空格分隔符；多字符空白输入先 trim 再取首字符（修复 trim 后取 raw[0] 拿成空格）
  if (raw === ' ') return ' ';
  const t = raw.trim();
  if (!t) return ',';
  if (t === '\\t' || t.toLowerCase() === 'tab') return '\t';
  return t[0];
}

export function parseKeyColumns(raw: string): number[] {
  const set = new Set<number>();
  for (const tok of raw.split(/[,，\s]+/)) {
    if (!tok) continue;
    const n = Number(tok);
    if (Number.isInteger(n) && n >= 0 && n < 65536) set.add(n);
  }
  return [...set].sort((a, b) => a - b);
}

/** 表单 → 协议 TableOptionsSpec（与引擎 TableDiffOptions::default 一致） */
export function buildTableOptionsSpec(f: TableOptionForm): TableOptionsSpec {
  return {
    delimiter: normalizeDelimiter(f.delimiter),
    hasHeader: f.hasHeader,
    keyColumns: parseKeyColumns(f.keyColumnsText),
    columnAlign: f.columnAlign,
    rowAlign: f.rowAlign,
    skewTolerance: Math.max(0, Math.floor(f.skewTolerance || 0)),
    caseUnimportant: f.caseUnimportant,
    whitespace: f.whitespace,
    ...(f.numericTolerance > 0 ? { numericTolerance: f.numericTolerance } : {}),
  };
}

export type TableDisplayFilter = 'all' | 'diff' | 'important' | 'same';

export function filterTableRows<T extends { kind: string; important: boolean }>(
  rows: readonly T[],
  filter: TableDisplayFilter,
): T[] {
  switch (filter) {
    case 'diff':
      return rows.filter((r) => r.kind !== 'same');
    case 'important':
      return rows.filter((r) => r.kind !== 'same' && r.important);
    case 'same':
      return rows.filter((r) => r.kind === 'same');
    default:
      return [...rows];
  }
}

/** 由协议选项反推表单状态（切标签重挂时选项面板与真实生效参数一致） */
export function optionFormFromSpec(spec?: TableOptionsSpec | null): TableOptionForm {
  if (!spec) return DEFAULT_TABLE_OPTION_FORM;
  return {
    delimiter:
      spec.delimiter === '\t' ? '\\t' : (spec.delimiter ?? DEFAULT_TABLE_OPTION_FORM.delimiter),
    hasHeader: spec.hasHeader ?? true,
    columnAlign: spec.columnAlign ?? 'none',
    rowAlign: spec.rowAlign ?? 'unaligned',
    keyColumnsText: (spec.keyColumns ?? []).join(','),
    skewTolerance: spec.skewTolerance ?? 5,
    caseUnimportant: spec.caseUnimportant ?? false,
    whitespace: spec.whitespace ?? 'significant',
    numericTolerance: spec.numericTolerance ?? 0,
  };
}
