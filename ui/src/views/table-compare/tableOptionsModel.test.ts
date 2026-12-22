import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TABLE_OPTION_FORM,
  buildTableOptionsSpec,
  filterTableRows,
  normalizeDelimiter,
  parseKeyColumns,
  optionFormFromSpec,
} from './tableOptionsModel';

describe('tableOptionsModel', () => {
  it('分隔符与键列解析正确', () => {
    expect(normalizeDelimiter('\\t')).toBe('\t');
    expect(normalizeDelimiter('TAB')).toBe('\t');
    expect(normalizeDelimiter(';')).toBe(';');
    expect(normalizeDelimiter('')).toBe(',');
    expect(parseKeyColumns('2, 0, 2, -1, abc, 1')).toEqual([0, 1, 2]);
    expect(parseKeyColumns('')).toEqual([]);
  });

  it('表单生成协议选项（默认不带 numericTolerance，正数才带）', () => {
    const def = buildTableOptionsSpec(DEFAULT_TABLE_OPTION_FORM);
    expect(def).toMatchObject({
      delimiter: ',',
      hasHeader: true,
      columnAlign: 'none',
      rowAlign: 'unaligned',
      skewTolerance: 5,
    });
    expect(def.numericTolerance).toBeUndefined();
    const custom = buildTableOptionsSpec({
      ...DEFAULT_TABLE_OPTION_FORM,
      delimiter: '\\t',
      keyColumnsText: '1,0',
      numericTolerance: 0.01,
      caseUnimportant: true,
    });
    expect(custom.delimiter).toBe('\t');
    expect(custom.keyColumns).toEqual([0, 1]);
    expect(custom.numericTolerance).toBe(0.01);
    expect(custom.caseUnimportant).toBe(true);
  });

  it('显示过滤预设正确筛选', () => {
    const rows = [
      { kind: 'same', important: false },
      { kind: 'changed', important: false },
      { kind: 'changed', important: true },
      { kind: 'added', important: true },
    ];
    expect(filterTableRows(rows, 'all')).toHaveLength(4);
    expect(filterTableRows(rows, 'diff')).toHaveLength(3);
    expect(filterTableRows(rows, 'important')).toHaveLength(2);
    expect(filterTableRows(rows, 'same')).toHaveLength(1);
  });
});

describe('分隔符 trim 与选项反推', () => {
  it('空格分隔符与带空白填充的输入分别正确处理', () => {
    expect(normalizeDelimiter(' ')).toBe(' ');
    expect(normalizeDelimiter(' , ')).toBe(',');
    expect(normalizeDelimiter('  ')).toBe(',');
  });
  it('optionFormFromSpec 还原 tab 分隔符与键列', () => {
    const f = optionFormFromSpec({
      delimiter: '\t',
      keyColumns: [2, 0],
      hasHeader: false,
      columnAlign: 'byLeftName',
      rowAlign: 'standard',
      skewTolerance: 3,
      caseUnimportant: true,
      whitespace: 'ignoreAll',
    });
    expect(f.delimiter).toBe('\\t');
    expect(f.keyColumnsText).toBe('2,0');
    expect(f.hasHeader).toBe(false);
    expect(f.caseUnimportant).toBe(true);
  });
});
