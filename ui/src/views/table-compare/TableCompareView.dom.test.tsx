// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Tab } from '../../shell/store';
import { openTableIdempotent, tableSections } from '../../ipc/engineProcess';
import { useShell } from '../../shell/store';
import type * as EngineModule from '../../ipc/engineProcess';
import { TableCompareView } from './TableCompareView';

vi.mock('../../ipc/engineProcess', async (importOriginal) => {
  const orig = await importOriginal<typeof EngineModule>();
  return {
    ...orig,
    openTableIdempotent: vi.fn(),
    tableSections: vi.fn(),
    trackSession: vi.fn(),
    untrackSession: vi.fn(),
    closeSession: vi.fn(() => Promise.resolve({ sessionId: 's', closed: true })),
  };
});

function row(v: string, changed: boolean) {
  return {
    kind: changed ? ('changed' as const) : ('same' as const),
    left: 0,
    right: 0,
    important: true,
    cells: [{ left: v, right: changed ? `${v}x` : v, status: changed ? 'importantDiff' : 'same' }],
  };
}

const TAB = {
  id: 'tbl-1',
  kind: 'table',
  title: '表格比较：a ⇄ b',
  table: { left: '/L/a.csv', right: '/R/a.csv', sessionId: 'ts-1' },
} as Tab & { kind: 'table'; table: { left: string; right: string; sessionId: string } };

function mockOpen(over: Partial<Awaited<ReturnType<typeof openTableIdempotent>>> = {}) {
  vi.mocked(openTableIdempotent).mockResolvedValue({
    sessionId: 'ts-new',
    rowCount: 1,
    leftRowCount: 1,
    rightRowCount: 1,
    columns: [{ name: 'v', ty: 'text', left: 0, right: 0 }],
    summary: { sameRows: 0, changedRows: 1, addedRows: 0, removedRows: 0, unimportantRows: 0 },
    ...over,
  });
}

describe('TableCompareView 选项持久化与过滤加载竞态', () => {
  beforeEach(() => {
    useShell.setState({
      windows: [{ id: 'w-tbl', title: 'T', activeTabId: TAB.id, tabs: [TAB] }],
      activeWindowId: 'w-tbl',
    });
  });
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    useShell.setState({ windows: [] });
  });

  it('应用自定义选项写入 store 后，重挂载沿用该 options 而不是以 null 重开冲掉选项', async () => {
    mockOpen();
    vi.mocked(tableSections).mockResolvedValue({
      sessionId: 's',
      offset: 0,
      rowCount: 1,
      hasMore: false,
      rows: [row('b', true)],
    });
    const first = render(<TableCompareView tab={TAB} />);
    await waitFor(() => expect(openTableIdempotent).toHaveBeenCalled());
    vi.mocked(openTableIdempotent).mockClear();

    fireEvent.click(screen.getByText('比较选项'));
    fireEvent.change(screen.getByPlaceholderText('如 0,1'), { target: { value: '0' } });
    fireEvent.click(screen.getByText('应用并重比'));

    let updatedTab: Tab | undefined;
    await waitFor(() => {
      const found = useShellFindTab('tbl-1');
      expect(found).toBeDefined();
      expect((found as unknown as { table: { sessionId: string } }).table.sessionId).not.toBe(
        'ts-1',
      );
      updatedTab = found;
    });
    // 新句柄会话存在（openTableIdempotent 真实调用栈已被 mock），store 已写回 options
    const newSessionId = (updatedTab as Tab & { table: { sessionId: string } }).table.sessionId;
    expect(newSessionId).not.toBe('ts-1');
    expect((updatedTab as unknown as { table: { options?: unknown } }).table.options).toMatchObject(
      { keyColumns: [0] },
    );
    first.unmount();

    vi.mocked(openTableIdempotent).mockClear();
    render(
      <TableCompareView
        tab={
          updatedTab as Tab & {
            kind: 'table';
            table: { left: string; right: string; sessionId: string };
          }
        }
      />,
    );
    await waitFor(() => expect(openTableIdempotent).toHaveBeenCalled());
    const lastOpts = vi.mocked(openTableIdempotent).mock.calls.at(-1)![0].options;
    expect(lastOpts).toMatchObject({ keyColumns: [0] });
  });

  it('非全部过滤在快速切换与乱序分页下由最新代际拉齐全部行且不永久卡在加载中', async () => {
    mockOpen({
      rowCount: 250,
      summary: { sameRows: 240, changedRows: 10, addedRows: 0, removedRows: 0, unimportantRows: 0 },
    });
    const allRows = Array.from({ length: 250 }, (_, i) => row(`r${i}`, i % 25 === 0));
    // 第一页延迟一点、第二页立即返回制造乱序窗口
    vi.mocked(tableSections).mockImplementation(async ({ offset }) => {
      if (offset === 0) {
        await new Promise((r) => setTimeout(r, 30));
      }
      const slice = allRows.slice(offset, offset + 200);
      return {
        sessionId: 's',
        offset,
        rowCount: 250,
        hasMore: offset + slice.length < 250,
        rows: slice,
      };
    });
    render(<TableCompareView tab={TAB} />);
    await waitFor(() => expect(screen.getByLabelText('表格显示过滤')).toBeTruthy());
    const sel = screen.getByLabelText('表格显示过滤');
    fireEvent.change(sel, { target: { value: 'diff' } });
    // 立即快速切到 only same 再切回 diff（触发代际取消旧循环）
    fireEvent.change(sel, { target: { value: 'same' } });
    fireEvent.change(sel, { target: { value: 'diff' } });

    // 最终只显示差异行（10 行），并且不出现“正在加载剩余行”提示
    await waitFor(
      () => {
        expect(screen.queryByText(/正在加载剩余行/)).toBeNull();
        expect(document.querySelectorAll('tr.aic-table-row')).toHaveLength(10);
      },
      { timeout: 2000 },
    );
  });
});

function useShellFindTab(id: string): Tab | undefined {
  return useShell
    .getState()
    .windows.flatMap((w) => w.tabs)
    .find((t) => t.id === id);
}
