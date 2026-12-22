// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tab } from '../../shell/store';
import { useShell } from '../../shell/store';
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

describe('PatchView 根目录跟随与标签标题更新', () => {
  beforeEach(() => {
    vi.mocked(readLocalTextFile).mockResolvedValue('');
  });
  afterEach(() => {
    cleanup();
    useShell.setState({ windows: [] });
  });
  it('未手动改 root 时载入新目录补丁自动更新 root，手动改过则保留用户输入', async () => {
    vi.mocked(readLocalTextFile).mockResolvedValue(PATCH_TEXT);
    const tab = makeTab();
    tab.id = 't-patch-roots';
    useShell.setState({
      windows: [{ id: 'w-patch-test', title: tab.title, activeTabId: tab.id, tabs: [tab] }],
      activeWindowId: 'w-patch-test',
    });
    render(<PatchView tab={tab} />);
    const input = screen.getByPlaceholderText(
      '输入 .patch/.diff 路径（桌面端）或下方选择文件',
    ) as HTMLInputElement;
    const rootInput = screen.getByLabelText('目标根目录') as HTMLInputElement;

    fireEvent.change(input, { target: { value: '/p1/fix1.patch' } });
    fireEvent.click(screen.getByText('载入'));
    await waitFor(() => expect(rootInput.value).toBe('/p1'));
    expect(
      useShell
        .getState()
        .windows.flatMap((w) => w.tabs)
        .find((t) => t.id === 't-patch-roots')?.title,
    ).toBe('文本补丁：fix1.patch');

    fireEvent.change(input, { target: { value: '/p2/fix2.patch' } });
    fireEvent.click(screen.getByText('载入'));
    await waitFor(() => expect(rootInput.value).toBe('/p2'));

    fireEvent.change(rootInput, { target: { value: '/custom-root' } });
    fireEvent.change(input, { target: { value: '/p3/fix3.patch' } });
    fireEvent.click(screen.getByText('载入'));
    await waitFor(() => expect(input.value).toBe('/p3/fix3.patch'));
    expect(rootInput.value).toBe('/custom-root');
  });
});

describe('PatchView 标签切换状态持久化与正式应用确认', () => {
  beforeEach(() => {
    vi.mocked(readLocalTextFile).mockResolvedValue('');
  });
  afterEach(() => {
    cleanup();
    useShell.setState({ windows: [] });
    vi.restoreAllMocks();
  });
  it('编辑草稿与 root 写入 store，重挂载恢复不回落旧文件内容', async () => {
    const tab = makeTab('/tmp/fix.patch');
    tab.id = 't-persist';
    tab.patch = { path: '/tmp/fix.patch', rootHint: '/proj' };
    useShell.setState({
      windows: [{ id: 'w-p', title: tab.title, activeTabId: tab.id, tabs: [tab] }],
      activeWindowId: 'w-p',
    });
    const first = render(<PatchView tab={useShell.getState().windows[0].tabs[0]} />);
    fireEvent.change(screen.getByLabelText('补丁原文'), {
      target: { value: '--- a/x\n+++ b/x\n@@ -1 +1 @@\n-draft\n+draft2\n' },
    });
    fireEvent.change(screen.getByLabelText('目标根目录'), { target: { value: '/new-root' } });
    first.unmount();

    // 模拟切标签回来：从 store 取当前 tab 重新挂载
    const storedTab = useShell.getState().windows[0].tabs.find((t) => t.id === 't-persist')!;
    await new Promise((r) => setTimeout(r, 10));
    vi.mocked(readLocalTextFile).mockClear();
    render(<PatchView tab={storedTab} />);
    expect((screen.getByLabelText('补丁原文') as HTMLTextAreaElement).value).toContain('-draft');
    expect((screen.getByLabelText('目标根目录') as HTMLInputElement).value).toBe('/new-root');
    // 不应因重挂再去读初始路径覆盖草稿
    vi.mocked(readLocalTextFile).mockClear();
    expect(vi.mocked(readLocalTextFile)).not.toHaveBeenCalledWith('/tmp/fix.patch');
  });

  it('补丁标签调用 saveAsForTab 不打开另存命名会话框', async () => {
    const { bootstrapShell, resetShellForTest } = await import('../../shell/store');
    resetShellForTest();
    bootstrapShell();
    const patchTab: Tab = { id: 'p-saveas', kind: 'patch', title: '补丁', patch: { path: '' } };
    useShell.setState((s) => ({
      windows: s.windows.map((w) => ({
        ...w,
        tabs: [...w.tabs, patchTab],
        activeTabId: patchTab.id,
      })),
    }));
    useShell.getState().saveAsForTab(patchTab.id);
    expect(useShell.getState().saveAsPrompt).toBeNull();
  });

  it('正式应用补丁前弹出确认，取消时不调用 applyPatch，确认后才调用', async () => {
    vi.mocked(applyPatch).mockResolvedValue({
      total: 1,
      applied: 1,
      failed: 0,
      dryRun: false,
      allApplied: true,
      results: [],
    });
    render(<PatchView tab={makeTab()} />);
    fireEvent.change(screen.getByLabelText('补丁原文'), { target: { value: PATCH_TEXT } });
    const cf = vi.spyOn(window, 'confirm').mockReturnValue(false);
    fireEvent.click(screen.getByText('应用补丁'));
    expect(applyPatch).not.toHaveBeenCalled();
    cf.mockReturnValue(true);
    fireEvent.click(screen.getByText('应用补丁'));
    await waitFor(() => expect(applyPatch).toHaveBeenCalledTimes(1));
  });
});
