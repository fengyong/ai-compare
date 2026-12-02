// @vitest-environment jsdom
import { cleanup, render } from '@testing-library/react';
import { afterEach, describe, expect, it } from 'vitest';
import { CompareStatusBar, currentLineState } from './CompareStatusBar';

afterEach(cleanup);

describe('CompareStatusBar（BC 底部常驻比较栏）', () => {
  it('显示左右当前行、差异统计、加载时间和当前状态', () => {
    const { getByRole } = render(
      <CompareStatusBar
        cursor={{ side: 'left', row: 2, col: 4 }}
        aligned={{ leftLine: 2, rightLine: 2, status: 'changed', sectionId: 1 }}
        left="左侧当前行"
        right="右侧当前行"
        diffCount={5}
        important
        hasImportantDiff
        loadMs={90}
      />,
    );
    const bar = getByRole('status', { name: '比较状态' });
    expect(bar.textContent).toContain('左侧当前行');
    expect(bar.textContent).toContain('右侧当前行');
    expect(bar.textContent).toContain('5 个差异部分');
    expect(bar.textContent).toContain('重要差异');
    expect(bar.textContent).toContain('0.09 秒');
    expect(bar.textContent).toContain('左 3:5');
  });

  it('当前行状态与 BC 语义一致', () => {
    expect(currentLineState(null, false)).toBe('就绪');
    expect(currentLineState({ status: 'equal' } as never, false)).toBe('相同');
    expect(currentLineState({ status: 'inserted' } as never, false)).toBe('插入');
    expect(currentLineState({ status: 'deleted' } as never, false)).toBe('删除');
    expect(currentLineState({ status: 'changed' } as never, true)).toBe('重要差异');
    expect(currentLineState({ status: 'changed' } as never, false)).toBe('次要差异');
  });
});
