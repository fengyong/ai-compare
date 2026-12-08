// @vitest-environment jsdom
/**
 * 独立文本编辑视图组件测试（D2）。
 *
 * 覆盖"打开 → 编辑 → 脏标记 → 保存/失败 → 只读降级"的真实组件链路：
 * 引擎被 mock（协议形状同真实引擎），编辑器是**真实 CM6 实例**（经
 * `EditorView.findFromDOM` 派发编辑事务，等价用户输入）。
 * 真实引擎与真实字节由 scripts/e2e-engine.mjs 覆盖。
 */
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as MockedModule from '../../ipc/engineProcess';
import type { EngineCapabilities, TextEditParams, TextSaveParams } from '../../protocol/types';
import type { Tab } from '../../shell/shellState';
import { RpcError } from '../../protocol/client';

vi.mock('../../ipc/engineProcess', async (importOriginal) => {
  const actual = await importOriginal<typeof MockedModule>();
  return {
    ...actual,
    openText: vi.fn(),
    loadSideLines: vi.fn(),
    editText: vi.fn(),
    saveText: vi.fn(),
    trackSession: vi.fn(),
    closeSession: vi.fn(),
    getEngineCapabilities: vi.fn(),
    getEngineCapabilitiesReady: vi.fn(),
  };
});

import {
  closeSession,
  editText,
  getEngineCapabilities,
  getEngineCapabilitiesReady,
  loadSideLines,
  openText,
  saveText,
  trackSession,
} from '../../ipc/engineProcess';
import { resetShellForTest, useShell } from '../../shell/store';
import { S } from '../../strings';
import { deleteEditDoc, getEditDoc, newEditDoc, putEditDoc } from './editModel';
import { TextEditView } from './TextEditView';

const mockOpenText = vi.mocked(openText);
const mockLoadLines = vi.mocked(loadSideLines);
const mockEditText = vi.mocked(editText);
const mockSaveText = vi.mocked(saveText);
const mockTrack = vi.mocked(trackSession);
const mockCaps = vi.mocked(getEngineCapabilities);
const mockCapsReady = vi.mocked(getEngineCapabilitiesReady);

const SID = 'text-9-abc';
const TAB_ID = 'tab-edit-1';

function caps(over: Partial<EngineCapabilities> = {}): EngineCapabilities {
  return {
    dirCompare: true,
    textCompare: true,
    inlineDiff: true,
    cancel: true,
    deltaBatching: true,
    maxDeltaBatchRows: 512,
    textEdit: true,
    textSave: true,
    textOpenOne: true,
    ...over,
  } as EngineCapabilities;
}

function editTab(over: Partial<Tab['edit']> = {}): Tab {
  return {
    id: TAB_ID,
    kind: 'edit',
    title: 'a.txt（文本编辑）',
    edit: {
      sessionId: SID,
      path: '/tmp/a.txt',
      name: 'a.txt',
      encoding: 'GB18030',
      lineCount: 2,
      singleSide: true,
      ...over,
    },
  };
}

/**
 * 有状态的假 text/edit：按真实语义应用行区间（否则行数恒定的 mock 会让
 * "收敛校验"永远判分叉，测不出真实链路）。
 */
function installFakeEngine(initial: string[]): void {
  const table = [...initial];
  mockEditText.mockImplementation(async (params) => {
    for (const op of (params as TextEditParams).edits) {
      const end = op.end ?? table.length;
      const parts = op.text === '' ? [] : op.text.split('\n');
      if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop();
      table.splice(op.start, end - op.start, ...parts);
    }
    return {
      sessionId: SID,
      rev: 1,
      leftLineCount: table.length,
      rightLineCount: 0,
      sectionCount: 0,
      summary: {},
      sections: [],
    } as never;
  });
}

function seedTab(tab: Tab): void {
  useShell.setState((st) => ({
    windows: st.windows.map((w) => ({ ...w, tabs: [...w.tabs, tab], activeTabId: tab.id })),
  }));
}

/** text/open 应答（A3：`leftTrailingEol` 缺省 = 旧引擎不回报） */
function openResult(over: Record<string, unknown> = {}): never {
  return {
    sessionId: SID,
    leftLineCount: 2,
    rightLineCount: 0,
    sectionCount: 0,
    summary: {
      sectionCount: 0,
      equalSections: 0,
      insertSections: 0,
      deleteSections: 0,
      changeSections: 0,
      equalLines: 0,
      insertedLines: 0,
      deletedLines: 0,
    },
    leftEncoding: 'GB18030',
    rightEncoding: '',
    ...over,
  } as never;
}

/** 取得组件内部真实 CM 实例（等价用户输入入口） */
function cmView(container: HTMLElement): EditorView {
  const content = container.querySelector('.cm-content');
  expect(content).toBeTruthy();
  const view = EditorView.findFromDOM(content as HTMLElement);
  expect(view).toBeTruthy();
  return view as EditorView;
}

beforeEach(() => {
  resetShellForTest();
  // 会话级缓存与通知都是模块级状态：逐个用例清空，避免相互污染
  deleteEditDoc(SID);
  useShell.setState({ notice: null });
  vi.clearAllMocks();
  mockCaps.mockReturnValue(caps());
  mockCapsReady.mockImplementation(async () => mockCaps());
  mockOpenText.mockResolvedValue(openResult());
  mockLoadLines.mockResolvedValue(['第一行', '第二行']);
  installFakeEngine(['第一行', '第二行']);
  mockSaveText.mockResolvedValue({
    sessionId: SID,
    saved: [
      { side: 'left', path: '/tmp/a.txt', bytes: 24, lineCount: 2, backupPath: '/tmp/a.txt.bak' },
    ],
    rev: 1,
    leftModified: false,
    rightModified: false,
  } as never);
});

afterEach(() => {
  cleanup();
});

describe('TextEditView 打开', () => {
  it('单文件会话：text/open 省略 right；显示文件名、编码与行数', async () => {
    seedTab(editTab());
    const { container } = render(<TextEditView tab={editTab()} />);

    await waitFor(() => expect(screen.getByText(/第一行/)).toBeTruthy());
    const params = mockOpenText.mock.calls[0][0];
    expect(params.left).toBe('/tmp/a.txt');
    expect('right' in params).toBe(false);
    expect(mockLoadLines).toHaveBeenCalledWith(SID, 'left', 2, '/tmp/a.txt');
    expect(mockTrack).toHaveBeenCalledWith(SID, 'text', { left: '/tmp/a.txt' });
    // 编码在工具栏徽标与状态栏各显示一处
    expect(screen.getAllByText(/GB18030/).length).toBeGreaterThan(0);
    expect(screen.getByText(/2 行/)).toBeTruthy();
    expect(cmView(container).state.doc.toString()).toBe('第一行\n第二行');
  });

  it('旧引擎（无 textOpenOne）：退回同路径双开，行为等价', async () => {
    mockCaps.mockReturnValue(caps({ textOpenOne: undefined }));
    seedTab(editTab({ singleSide: false }));
    render(<TextEditView tab={editTab({ singleSide: false })} />);
    await waitFor(() => expect(mockOpenText).toHaveBeenCalled());
    expect(mockOpenText.mock.calls[0][0]).toMatchObject({
      left: '/tmp/a.txt',
      right: '/tmp/a.txt',
    });
  });

  /**
   * 411 回归：视图重开同一句柄时，形状必须与「开标签」那次完全一致。
   *
   * 引擎是首个 RPC 才惰性连接的 → 「开标签」读到的能力位多半是 null
   * （按旧引擎语义双开），而视图挂载后读到的是 true（单开）。两次参数
   * 不同 → 引擎 411「会话已存在且打开参数不同」→ 文本编辑视图加载失败。
   * 形状记在标签上（edit.singleSide），视图只跟随标签，不得二次读能力位。
   */
  it('打开形状跟随标签记录：能力位中途变化也不改参数（411 回归）', async () => {
    // 标签记录为双开（开标签时能力位为 null 的旧引擎语义）
    seedTab(editTab({ singleSide: false }));
    // 此刻能力位已协商完（新引擎语义，textOpenOne=true）
    mockCaps.mockReturnValue(caps({ textOpenOne: true }));
    render(<TextEditView tab={editTab({ singleSide: false })} />);
    await waitFor(() => expect(mockOpenText).toHaveBeenCalled());
    expect(mockOpenText.mock.calls[0][0]).toMatchObject({
      left: '/tmp/a.txt',
      right: '/tmp/a.txt',
    });
    expect(mockTrack).toHaveBeenCalledWith(SID, 'text', {
      left: '/tmp/a.txt',
      right: '/tmp/a.txt',
    });
  });
});

describe('TextEditView 编辑与脏标记', () => {
  it('编辑后卸载重挂载保留撤销和重做历史，回调属于新窗格', async () => {
    const tab = editTab();
    seedTab(tab);
    const first = render(<TextEditView tab={tab} />);
    await waitFor(() => expect(cmView(first.container).state.doc.length).toBeGreaterThan(0));
    act(() => cmView(first.container).dispatch({ changes: { from: 0, insert: 'X' } }));
    first.unmount();
    const second = render(<TextEditView tab={tab} />);
    await waitFor(() => expect(cmView(second.container).state.doc.toString()).toContain('X第一行'));
    fireEvent.click(screen.getByTitle(S.edit.undo));
    expect(cmView(second.container).state.doc.toString()).toBe('第一行\n第二行');
    expect(getEditDoc(SID)!.lines).toEqual(['第一行', '第二行']);
    fireEvent.click(screen.getByTitle(S.edit.redo));
    expect(getEditDoc(SID)!.lines).toEqual(['X第一行', '第二行']);
    expect(mockOpenText).toHaveBeenCalledTimes(1);
  });

  it.each(['tab', 'window', 'others'] as const)(
    'deferred close %s 同步阻断真实 CM 编辑及撤销',
    async (kind) => {
      const tab = editTab();
      seedTab(tab);
      let release: () => void = () => {};
      vi.mocked(closeSession).mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            release = () => resolve(null);
          }),
      );
      const view = render(<TextEditView tab={tab} />);
      await waitFor(() => expect(cmView(view.container).state.doc.length).toBeGreaterThan(0));
      const cm = cmView(view.container);
      const win = useShell.getState().windows[0];
      let closing!: Promise<void>;
      act(() => {
        closing =
          kind === 'tab'
            ? useShell.getState().closeTab(tab.id)
            : kind === 'window'
              ? useShell.getState().closeWindow(win.id)
              : useShell.getState().closeOthers(win.tabs.find((t) => t.kind === 'home')!.id);
        // 同一 tick，React 尚未重渲染；仅传 closing prop 不足以保护此入口。
        cm.dispatch({ changes: { from: 0, insert: 'lost' } });
      });
      expect(cm.state.doc.toString()).toBe('第一行\n第二行');
      expect(getEditDoc(SID)!.lines).toEqual(['第一行', '第二行']);
      expect(cmView(view.container)).toBe(cm);
      expect(mockOpenText).toHaveBeenCalledTimes(1);
      await act(async () => {
        release();
        await closing;
      });
    },
  );
  it('编辑后标记内容脏，并把左侧增量交给 text/edit', async () => {
    seedTab(editTab());
    const { container } = render(<TextEditView tab={editTab()} />);
    await waitFor(() => expect(cmView(container).state.doc.length).toBeGreaterThan(0));

    cmView(container).dispatch({ changes: { from: 0, insert: 'X' } });

    await waitFor(() =>
      expect(useShell.getState().findTab(TAB_ID)!.tab.contentDirty).toEqual({
        left: true,
        right: false,
      }),
    );
    await waitFor(() => expect(mockEditText).toHaveBeenCalled());
    const params = mockEditText.mock.calls[0][0] as TextEditParams;
    expect(params.sessionId).toBe(SID);
    expect(params.edits).toHaveLength(1);
    expect(params.edits[0].side).toBe('left');
    expect(params.edits[0].text).toBe('X第一行');
    // 模型同步更新（引擎快照 = UI 真值）
    expect(getEditDoc(SID)!.engineSnapshot).toEqual(['X第一行', '第二行']);
  });
});

describe('TextEditView 保存', () => {
  it('保存：side=left + 备份开关；成功后清脏并提示备份路径', async () => {
    seedTab(editTab());
    const { container } = render(<TextEditView tab={editTab()} />);
    await waitFor(() => expect(cmView(container).state.doc.length).toBeGreaterThan(0));
    cmView(container).dispatch({ changes: { from: 0, insert: 'X' } });
    await waitFor(() => expect(screen.getByTitle(/有未保存编辑/)).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '已保存' }));

    await waitFor(() => expect(mockSaveText).toHaveBeenCalled());
    const params = mockSaveText.mock.calls[0][0] as TextSaveParams;
    expect(params).toEqual({ sessionId: SID, side: 'left', backup: true, leftPath: undefined });
    await waitFor(() =>
      expect(useShell.getState().findTab(TAB_ID)!.tab.contentDirty).toEqual({
        left: false,
        right: false,
      }),
    );
    expect(useShell.getState().notice).toContain('.bak');
  });

  it('保存失败（编码无法表示）：不清脏、提示原因、不谎报成功', async () => {
    seedTab(editTab());
    mockSaveText.mockRejectedValue(new RpcError(413, 'encoding', { message: 'encoding' } as never));
    const { container } = render(<TextEditView tab={editTab()} />);
    await waitFor(() => expect(cmView(container).state.doc.length).toBeGreaterThan(0));
    cmView(container).dispatch({ changes: { from: 0, insert: 'X' } });
    await waitFor(() => expect(screen.getByTitle(/有未保存编辑/)).toBeTruthy());

    fireEvent.click(screen.getByRole('button', { name: '已保存' }));

    await waitFor(() => expect(useShell.getState().notice).toContain('编码无法表示'));
    expect(useShell.getState().findTab(TAB_ID)!.tab.contentDirty?.left).toBe(true);
    expect(screen.getByTitle(/有未保存编辑/)).toBeTruthy();
  });
});

describe('TextEditView 崩溃重放', () => {
  it('新句柄重开同一文件：认领旧会话的未落盘编辑并重新收敛到引擎', async () => {
    // 旧会话（已被重放替换）里的未保存编辑
    const stale = newEditDoc({
      sessionId: 'text-old',
      path: '/tmp/a.txt',
      name: 'a.txt',
      encoding: 'GB18030',
      lines: ['我的修改'],
    });
    stale.savedLines = ['第一行'];
    stale.engineSnapshot = ['第一行'];
    putEditDoc(stale);

    const tab = editTab();
    useShell.setState((st) => ({
      windows: st.windows.map((w) => ({ ...w, tabs: [...w.tabs, tab], activeTabId: tab.id })),
    }));
    const { container } = render(<TextEditView tab={tab} />);

    // 引擎按新句柄重开（内容回到文件态：第一行/第二行）
    await waitFor(() => expect(mockOpenText).toHaveBeenCalled());
    // UI 内容仍是用户那份修改，且被重新交给引擎
    await waitFor(() => expect(mockEditText).toHaveBeenCalled());
    const doc = getEditDoc(SID)!;
    expect(doc.lines).toEqual(['我的修改']);
    expect(doc.savedLines).toEqual(['第一行']);
    expect(doc.engineSnapshot).toEqual(['我的修改']);
    expect(getEditDoc('text-old')).toBeUndefined();
    await waitFor(() => expect(cmView(container).state.doc.toString()).toBe('我的修改'));
  });
});

describe('TextEditView A3（末行行尾符）', () => {
  it('引擎回报末尾有换行：文档按它构建，状态栏给出标记', async () => {
    mockOpenText.mockResolvedValue(openResult({ leftTrailingEol: true }));
    seedTab(editTab());
    const { container } = render(<TextEditView tab={editTab()} />);

    await waitFor(() => expect(screen.getByText(/第一行/)).toBeTruthy());
    // "a\n" 与 "a" 都是 2 行——差别只在末行之后有没有换行
    expect(cmView(container).state.doc.toString()).toBe('第一行\n第二行\n');
    expect(screen.getByText(S.edit.eofOn)).toBeTruthy();
  });

  it('旧引擎不回报该字段：退回旧语义且不显示标记', async () => {
    seedTab(editTab());
    const { container } = render(<TextEditView tab={editTab()} />);

    await waitFor(() => expect(screen.getByText(/第一行/)).toBeTruthy());
    expect(cmView(container).state.doc.toString()).toBe('第一行\n第二行');
    expect(screen.queryByText(S.edit.eofOn)).toBeNull();
    expect(screen.queryByText(S.edit.eofOff)).toBeNull();
  });

  it('删掉末尾换行：只发 EOF 标记，行内容不动', async () => {
    mockOpenText.mockResolvedValue(openResult({ leftTrailingEol: true }));
    seedTab(editTab());
    const { container } = render(<TextEditView tab={editTab()} />);
    await waitFor(() => expect(cmView(container).state.doc.length).toBeGreaterThan(0));

    const view = cmView(container);
    const len = view.state.doc.length;
    view.dispatch({ changes: { from: len - 1, to: len } }); // 删掉文件末尾那个 '\n'

    await waitFor(() => expect(mockEditText).toHaveBeenCalled());
    const params = mockEditText.mock.calls.at(-1)![0];
    expect(params.edits).toEqual([]);
    expect(params.leftTrailingEol).toBe(false);
    expect(screen.getByText(S.edit.eofOff)).toBeTruthy();
  });

  it('全部替换保留末尾换行（WT-01）：尾换行文件替换后 EOF 标记不丢', async () => {
    mockOpenText.mockResolvedValue(openResult({ leftTrailingEol: true }));
    seedTab(editTab());
    const { container } = render(<TextEditView tab={editTab()} />);
    await waitFor(() => expect(cmView(container).state.doc.toString()).toBe('第一行\n第二行\n'));

    // 打开查找替换条，输入 needle 与替换文本
    fireEvent.click(screen.getByRole('button', { name: S.edit.find }));
    fireEvent.change(screen.getByPlaceholderText(S.edit.findPlaceholder), {
      target: { value: '第一行' },
    });
    fireEvent.change(screen.getByPlaceholderText(S.edit.replacePlaceholder), {
      target: { value: '替换行' },
    });
    fireEvent.click(screen.getByRole('button', { name: S.edit.replaceAll }));

    // 替换命中且整篇重写后，末尾换行仍在（不得静默丢字节）
    await waitFor(() => expect(cmView(container).state.doc.toString()).toBe('替换行\n第二行\n'));
    expect(getEditDoc(SID)!.trailingEol).toBe(true);
    expect(screen.getByText(S.edit.eofOn)).toBeTruthy();
  });

  it('全部替换不给无尾换行文件补换行（WT-01 反向）：EOF 标记保持 false', async () => {
    mockOpenText.mockResolvedValue(openResult({ leftTrailingEol: false }));
    seedTab(editTab());
    const { container } = render(<TextEditView tab={editTab()} />);
    await waitFor(() => expect(cmView(container).state.doc.toString()).toBe('第一行\n第二行'));

    fireEvent.click(screen.getByRole('button', { name: S.edit.find }));
    fireEvent.change(screen.getByPlaceholderText(S.edit.findPlaceholder), {
      target: { value: '第一行' },
    });
    fireEvent.change(screen.getByPlaceholderText(S.edit.replacePlaceholder), {
      target: { value: '替换行' },
    });
    fireEvent.click(screen.getByRole('button', { name: S.edit.replaceAll }));

    await waitFor(() => expect(cmView(container).state.doc.toString()).toBe('替换行\n第二行'));
    expect(getEditDoc(SID)!.trailingEol).toBe(false);
    expect(screen.getByText(S.edit.eofOff)).toBeTruthy();
  });
});

describe('TextEditView 能力降级', () => {
  it('引擎无 text/edit：只读打开、保存按钮禁用（不得假报可保存）', async () => {
    mockCaps.mockReturnValue(caps({ textEdit: undefined }));
    seedTab(editTab());
    const { container } = render(<TextEditView tab={editTab()} />);
    await waitFor(() => expect(screen.getByText(/只读/)).toBeTruthy());
    expect(cmView(container).contentDOM.getAttribute('contenteditable')).toBe('false');
    const saveBtn = screen.getByRole('button', { name: '已保存' }) as HTMLButtonElement;
    expect(saveBtn.disabled).toBe(true);
    expect(useShell.getState().notice).toContain('不支持编辑同步');
  });
});

describe('TextEditView 能力位时序（P2 回归）', () => {
  it('重连窗口期切回缓存编辑标签：等能力位就绪再水合，不锁只读、不误报', async () => {
    const cached = newEditDoc({
      sessionId: SID,
      path: '/tmp/a.txt',
      name: 'a.txt',
      encoding: 'GB18030',
      lines: ['第一行', '第二行'],
    });
    putEditDoc(cached);
    // 引擎崩溃重连中：能力位为 null，initialize 尚未完成
    mockCaps.mockReturnValue(null);
    let ready!: (c: EngineCapabilities | null) => void;
    mockCapsReady.mockReturnValue(
      new Promise((r) => {
        ready = r;
      }),
    );
    seedTab(editTab());
    const { container } = render(<TextEditView tab={editTab()} />);

    // 就绪前：不得按 null 能力位水合（只读锁死 + 误报「不支持编辑」）
    await waitFor(() => expect(mockCapsReady).toHaveBeenCalled());
    expect(useShell.getState().notice).toBeNull();
    expect(container.querySelector('.cm-content')).toBeNull();

    // initialize 完成：不切标签即自愈为可编辑
    mockCaps.mockReturnValue(caps());
    ready(caps());
    await waitFor(() => expect(cmView(container).state.doc.toString()).toBe('第一行\n第二行'));
    expect(cmView(container).contentDOM.getAttribute('contenteditable')).toBe('true');
    expect(useShell.getState().notice).toBeNull();
    // 缓存水合不重开会话（避免丢 UI 侧未落盘编辑）
    expect(mockOpenText).not.toHaveBeenCalled();
  });

  it('新开路径同样等能力位：重连窗口期先等协商再 text/open，editable 不误降级', async () => {
    mockCaps.mockReturnValue(null);
    let ready!: (c: EngineCapabilities | null) => void;
    mockCapsReady.mockReturnValue(
      new Promise((r) => {
        ready = r;
      }),
    );
    seedTab(editTab());
    const { container } = render(<TextEditView tab={editTab()} />);
    await waitFor(() => expect(mockCapsReady).toHaveBeenCalled());
    expect(mockOpenText).not.toHaveBeenCalled();
    mockCaps.mockReturnValue(caps());
    ready(caps());
    await waitFor(() => expect(cmView(container).state.doc.toString()).toBe('第一行\n第二行'));
    expect(cmView(container).contentDOM.getAttribute('contenteditable')).toBe('true');
    expect(useShell.getState().notice).toBeNull();
  });
});
