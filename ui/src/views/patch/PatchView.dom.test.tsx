// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tab } from '../../shell/store';
import { applyPatch, readLocalTextFile } from '../../ipc/engineProcess';
import type * as EngineProcessModule from '../../ipc/engineProcess';
import { PatchView } from './PatchView';

vi.mock('../../ipc/engineProcess', async (importOriginal) => {
  const orig = await importOriginal<typeof EngineProcessModule>();
  return {
    ...orig,
    applyPatch: vi.fn(),
    readLocalTextFile: vi.fn(),
  };
});

const PATCH_TEXT = `--- a/a.txt
+++ b/a.txt
@@ -1,2 +1,2 @@
 line1
-old2
+new2
`;

function makeTab(path = ''): Tab {
  return { id: 't-patch-1', kind: 'patch', title: '补丁', patch: { path, rootHint: '/proj' } };
}

describe('PatchView', () => {
  beforeEach(() => {
    vi.mocked(readLocalTextFile).mockResolvedValue('');
  });
  afterEach(() => {
    vi.clearAllMocks();
    cleanup();
    vi.restoreAllMocks();
  });

  it('粘贴补丁文本后渲染双栏重现并统计差异行', () => {
    render(<PatchView tab={makeTab()} />);
    fireEvent.change(screen.getByLabelText('补丁原文'), { target: { value: PATCH_TEXT } });
    expect(screen.getByText(/共 1 个文件/)).toBeTruthy();
    expect(screen.getByText('old2')).toBeTruthy();
    expect(screen.getByText('new2')).toBeTruthy();
    expect(screen.getByText(/未读到原文件/)).toBeTruthy();
  });

  it('自动从 tab.patch.path 载入原文件并按磁盘行对齐', async () => {
    vi.mocked(readLocalTextFile).mockImplementation(async (p: string) => {
      if (p.endsWith('.patch')) return PATCH_TEXT;
      return 'line1\nold2\n';
    });
    render(<PatchView tab={makeTab('/tmp/fix.patch')} />);
    await waitFor(() => expect(screen.getByText(/已对齐磁盘原文件/)).toBeTruthy());
    expect(readLocalTextFile).toHaveBeenCalledWith('/tmp/fix.patch');
    expect(readLocalTextFile).toHaveBeenCalledWith('/proj/a.txt');
  });

  it('试运行与正式应用调用 applyPatch 并展示逐文件结果与失败原因', async () => {
    vi.mocked(applyPatch).mockResolvedValue({
      total: 1,
      applied: 0,
      failed: 1,
      dryRun: true,
      allApplied: false,
      results: [
        {
          path: 'a/a.txt',
          status: 'failed',
          fuzzUsed: 0,
          offsetApplied: 0,
          detail: '上下文不匹配',
        },
      ],
    });
    render(<PatchView tab={makeTab()} />);
    fireEvent.change(screen.getByLabelText('补丁原文'), { target: { value: PATCH_TEXT } });
    fireEvent.click(screen.getByText('试运行补丁'));
    await waitFor(() => expect(screen.getByText(/试运行（未写盘）/)).toBeTruthy());
    expect(applyPatch).toHaveBeenCalledWith(
      expect.objectContaining({ root: '/proj', dryRun: true, fuzz: 0, crlfTolerant: true }),
    );
    expect(screen.getByText(/上下文不匹配/)).toBeTruthy();
  });

  it('目标根目录为空时拒绝应用并给出提示', async () => {
    render(<PatchView tab={{ ...makeTab(), patch: { path: '', rootHint: '' } }} />);
    fireEvent.change(screen.getByLabelText('补丁原文'), { target: { value: PATCH_TEXT } });
    fireEvent.click(screen.getByText('应用补丁'));
    expect(screen.getByText(/请填写补丁目标根目录/)).toBeTruthy();
    expect(applyPatch).not.toHaveBeenCalled();
  });
});
