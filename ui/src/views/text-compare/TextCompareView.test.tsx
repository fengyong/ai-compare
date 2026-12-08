// @vitest-environment jsdom
/**
 * 文本比较视图崩溃认领回归（UI-01）。
 *
 * 引擎崩溃重放给会话换新句柄，视图按新句柄重开同一文件对（引擎内容回到
 * 文件态）——旧（已死）会话缓存里的未落盘编辑必须按路径认领回来：
 * UI 内容/脏标记保留，且经 text/edit 整侧重放重新收敛进新会话。
 * 引擎被 mock（协议形状同真实引擎），窗格是真实 CM6 实例。
 */
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { EditorView } from '@codemirror/view';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type * as MockedModule from '../../ipc/engineProcess';
import type { EngineCapabilities, Section, TextEditParams } from '../../protocol/types';
import type { Tab } from '../../shell/shellState';

vi.mock('../../ipc/engineProcess', async (importOriginal) => {
  const actual = await importOriginal<typeof MockedModule>();
  return {
    ...actual,
    openText: vi.fn(),
    getTextSections: vi.fn(),
    loadSideLines: vi.fn(),
    editText: vi.fn(),
    saveText: vi.fn(),
    requestInlineDiff: vi.fn(),
    getEngineCapabilities: vi.fn(),
    closeSession: vi.fn(),
    filterDir: vi.fn(),
  };
});

import {
  closeSession,
  editText,
  getEngineCapabilities,
  getTextSections,
  loadSideLines,
  openText,
  requestInlineDiff,
  saveText,
  trackSession,
  untrackSession,
} from '../../ipc/engineProcess';
import { resetShellForTest, useShell } from '../../shell/store';
import {
  deleteTextSession,
  getTextSession,
  newTextSessionModel,
  putTextSession,
} from './textModel';
import { TextCompareView } from './TextCompareView';
import { S } from '../../strings';

const mockOpenText = vi.mocked(openText);
const mockSections = vi.mocked(getTextSections);
const mockLoadLines = vi.mocked(loadSideLines);
const mockEditText = vi.mocked(editText);
const mockInline = vi.mocked(requestInlineDiff);
const mockCaps = vi.mocked(getEngineCapabilities);

// jsdom 无 ResizeObserver（OverviewBar 用）；绘制本身对 0 尺寸/null ctx 已判空
vi.stubGlobal(
  'ResizeObserver',
  class {
    observe(): void {}
    unobserve(): void {}
    disconnect(): void {}
  },
);

const OLD_SID = 'text-old';
const NEW_SID = 'text-new';
const TAB_ID = 'tab-cmp-1';
const L_PATH = '/tmp/a.txt';
const R_PATH = '/tmp/b.txt';
const FILE_LEFT = ['左一', '左二'];
const FILE_RIGHT = ['右一', '右二'];

const ZERO_SUMMARY = {
  sectionCount: 0,
  equalSections: 0,
  insertSections: 0,
  deleteSections: 0,
  changeSections: 0,
  equalLines: 0,
  insertedLines: 0,
  deletedLines: 0,
};

/** 整文件单段 sections（对齐文档由 sections 展开，空 sections 会渲染空文档） */
function sectionsFor(left: string[], right: string[]): Section[] {
  const equal = left.length === right.length && left.every((l, i) => l === right[i]);
  return [
    {
      id: 1,
      kind: equal ? 'equal' : 'change',
      left: { start: 0, end: left.length },
      right: { start: 0, end: right.length },
      important: 'important',
      inline: 'notComputed',
    },
  ];
}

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
    ...over,
  } as EngineCapabilities;
}

function compareTab(): Tab {
  return {
    id: TAB_ID,
    kind: 'text',
    title: 'a.txt vs b.txt',
    text: {
      sessionId: NEW_SID,
      left: { path: L_PATH, name: 'a.txt' },
      right: { path: R_PATH, name: 'b.txt' },
    },
  };
}

/** 有状态的假 text/edit：按真实语义应用两侧行区间（收敛校验需要真行数） */
function installFakeEngine(): { left: string[]; right: string[] } {
  const tables = { left: [...FILE_LEFT], right: [...FILE_RIGHT] };
  mockEditText.mockImplementation(async (params) => {
    for (const op of (params as TextEditParams).edits) {
      const table = tables[op.side];
      const end = op.end ?? table.length;
      const parts = op.text === '' ? [] : op.text.split('\n');
      if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop();
      table.splice(op.start, end - op.start, ...parts);
    }
    return {
      sessionId: NEW_SID,
      rev: 1,
      leftLineCount: tables.left.length,
      rightLineCount: tables.right.length,
      sectionCount: 1,
      summary: ZERO_SUMMARY,
      sections: sectionsFor(tables.left, tables.right),
    } as never;
  });
  return tables;
}

/** 旧会话模型（崩溃前留在 UI 缓存里的那份） */
function seedStale(over: {
  leftLines?: string[];
  rightLines?: string[];
  modifiedSides?: { left: boolean; right: boolean };
}): void {
  const model = newTextSessionModel({
    sessionId: OLD_SID,
    leftPath: L_PATH,
    rightPath: R_PATH,
    leftName: 'a.txt',
    rightName: 'b.txt',
    leftLines: over.leftLines ?? [...FILE_LEFT],
    rightLines: over.rightLines ?? [...FILE_RIGHT],
    sections: [],
    summary: { ...ZERO_SUMMARY },
  });
  model.modifiedSides = over.modifiedSides ?? { left: false, right: false };
  putTextSession(model);
}

function seedTab(tab: Tab): void {
  useShell.setState((st) => ({
    windows: st.windows.map((w) => ({ ...w, tabs: [...w.tabs, tab], activeTabId: tab.id })),
  }));
}

function cmDocs(container: HTMLElement): EditorView[] {
  const contents = container.querySelectorAll('.cm-content');
  return Array.from(contents).map((el) => {
    const view = EditorView.findFromDOM(el as HTMLElement);
    expect(view).toBeTruthy();
    return view as EditorView;
  });
}

beforeEach(() => {
  resetShellForTest();
  deleteTextSession(OLD_SID);
  deleteTextSession(NEW_SID);
  untrackSession(OLD_SID);
  untrackSession(NEW_SID);
  useShell.setState({ notice: null });
  vi.clearAllMocks();
  mockCaps.mockReturnValue(caps());
  mockOpenText.mockResolvedValue({
    sessionId: NEW_SID,
    leftLineCount: 2,
    rightLineCount: 2,
    sectionCount: 0,
    summary: { ...ZERO_SUMMARY },
    leftEncoding: 'UTF-8',
    rightEncoding: 'UTF-8',
  } as never);
  mockSections.mockResolvedValue({
    sections: sectionsFor(FILE_LEFT, FILE_RIGHT),
    hasMore: false,
  } as never);
  mockInline.mockResolvedValue(null);
  vi.mocked(closeSession).mockResolvedValue(null);
  mockLoadLines.mockImplementation(async (_sid, side) =>
    side === 'left' ? [...FILE_LEFT] : [...FILE_RIGHT],
  );
  installFakeEngine();
});

afterEach(() => {
  cleanup();
});

describe('TextCompareView 崩溃认领（UI-01）', () => {
  it('deferred close 在 React 更新之前拒绝真实 CM 输入', async () => {
    const tab = compareTab();
    seedTab(tab);
    let release: () => void = () => {};
    vi.mocked(closeSession).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(null);
        }),
    );
    const view = render(<TextCompareView tab={tab} />);
    await waitFor(() => expect(cmDocs(view.container)[0]?.state.doc.toString()).toContain('左一'));
    const cm = cmDocs(view.container)[0];
    let pending!: Promise<void>;
    act(() => {
      pending = useShell.getState().closeTab(tab.id);
      cm.dispatch({ changes: { from: 0, insert: 'lost' } });
    });
    expect(cm.state.doc.toString()).not.toContain('lost');
    expect(getTextSession(NEW_SID)!.leftLines).toEqual(FILE_LEFT);
    await act(async () => {
      release();
      await pending;
    });
  });

  it('编码加载挂起期间只读，失败保留原模型/undo，之后可继续编辑', async () => {
    const tab = compareTab();
    seedTab(tab);
    const view = render(<TextCompareView tab={tab} />);
    await waitFor(() => expect(cmDocs(view.container)[0]?.state.doc.toString()).toContain('左一'));
    const cm = cmDocs(view.container)[0];
    act(() => cm.dispatch({ changes: { from: 0, insert: 'X' } }));
    await waitFor(() => expect(mockEditText).toHaveBeenCalled());
    const model = getTextSession(NEW_SID)!;
    const undo = model.undo;
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    let fail: (error: Error) => void = () => {};
    mockLoadLines.mockImplementationOnce(
      () =>
        new Promise((_resolve, reject) => {
          fail = reject;
        }),
    );
    const encoding =
      view.container.querySelector('select[value]') ??
      Array.from(view.container.querySelectorAll('select')).find((s) =>
        Array.from(s.options).some((o) => o.value === 'utf-8'),
      )!;
    fireEvent.change(encoding, { target: { value: 'utf-8' } });
    await waitFor(() => expect(mockLoadLines).toHaveBeenCalledTimes(4));
    act(() => cm.dispatch({ changes: { from: 0, insert: 'lost' } }));
    expect(cm.state.doc.toString()).not.toContain('lost');
    await act(async () => {
      fail(new Error('decode failed'));
    });
    expect(getTextSession(NEW_SID)).toBe(model);
    expect(model.undo).toBe(undo);
    expect(model.leftLines[0]).toBe('X左一');
    expect(useShell.getState().findTab(TAB_ID)!.tab.contentDirty?.left).toBe(true);
    expect(closeSession).not.toHaveBeenCalledWith({ sessionId: NEW_SID });
    act(() => cm.dispatch({ changes: { from: 0, insert: 'Y' } }));
    expect(model.leftLines[0]).toBe('YX左一');
  });
  it('重放换句柄后认领旧会话未落盘编辑：内容/脏标记保留并整侧重放收敛', async () => {
    seedStale({
      leftLines: ['左一', '左二改'],
      modifiedSides: { left: true, right: false },
    });
    const tab = compareTab();
    seedTab(tab);
    const { container } = render(<TextCompareView tab={tab} />);

    await waitFor(() => expect(cmDocs(container).length).toBe(2));
    // UI 真值 = 认领回来的编辑，不是引擎重开的文件态
    await waitFor(() => expect(cmDocs(container)[0].state.doc.toString()).toContain('左二改'));
    expect(cmDocs(container)[1].state.doc.toString()).toContain('右一');
    // 脏标记登记到标签（关闭守卫可见）
    expect(useShell.getState().findTab(TAB_ID)!.tab.contentDirty).toEqual({
      left: true,
      right: false,
    });
    // 只重放脏侧（干净侧重放会把引擎误标为已修改）
    await waitFor(() => expect(mockEditText).toHaveBeenCalled());
    const params = mockEditText.mock.calls[0][0] as TextEditParams;
    expect(params.sessionId).toBe(NEW_SID);
    expect(params.edits).toEqual([{ side: 'left', start: 0, text: '左一\n左二改' }]);
    // 旧键模型删除、新键模型持有认领内容
    expect(getTextSession(OLD_SID)).toBeUndefined();
    expect(getTextSession(NEW_SID)!.leftLines).toEqual(['左一', '左二改']);
  });

  it('双侧都脏：两侧各一条整侧重放 op', async () => {
    seedStale({
      leftLines: ['左一改'],
      rightLines: ['右一', '右二', '右三新增'],
      modifiedSides: { left: true, right: true },
    });
    const tab = compareTab();
    seedTab(tab);
    const { container } = render(<TextCompareView tab={tab} />);

    await waitFor(() => expect(mockEditText).toHaveBeenCalled());
    const params = mockEditText.mock.calls[0][0] as TextEditParams;
    expect(params.edits).toEqual([
      { side: 'left', start: 0, text: '左一改' },
      { side: 'right', start: 0, text: '右一\n右二\n右三新增' },
    ]);
    await waitFor(() => expect(cmDocs(container)[1].state.doc.toString()).toContain('右三新增'));
    expect(useShell.getState().findTab(TAB_ID)!.tab.contentDirty).toEqual({
      left: true,
      right: true,
    });
  });

  it('旧会话仍活着（另一标签在编辑同文件对）：不得抢占其编辑', async () => {
    seedStale({
      leftLines: ['别人的未保存编辑'],
      modifiedSides: { left: true, right: false },
    });
    trackSession(OLD_SID, 'text', { left: L_PATH, right: R_PATH });
    const tab = compareTab();
    seedTab(tab);
    const { container } = render(<TextCompareView tab={tab} />);

    await waitFor(() => expect(cmDocs(container).length).toBe(2));
    await waitFor(() => expect(cmDocs(container)[0].state.doc.toString()).toContain('左一'));
    expect(cmDocs(container)[0].state.doc.toString()).not.toContain('别人的未保存编辑');
    expect(getTextSession(OLD_SID)).toBeTruthy();
    expect(mockEditText).not.toHaveBeenCalled();
    expect(useShell.getState().findTab(TAB_ID)!.tab.contentDirty).toBeUndefined();
  });

  it('旧模型无未落盘编辑：不认领（引擎文件态即真值）', async () => {
    seedStale({ leftLines: ['与引擎一致'], modifiedSides: { left: false, right: false } });
    const tab = compareTab();
    seedTab(tab);
    const { container } = render(<TextCompareView tab={tab} />);

    await waitFor(() => expect(cmDocs(container).length).toBe(2));
    await waitFor(() => expect(cmDocs(container)[0].state.doc.toString()).toContain('左一'));
    expect(mockEditText).not.toHaveBeenCalled();
    expect(useShell.getState().findTab(TAB_ID)!.tab.contentDirty).toBeUndefined();
  });
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

/** 真 CM 输入 → 生产同步/保存/关闭流程；只替换引擎 IO，记录实际写盘快照。 */
async function savingFixture() {
  const tables = installFakeEngine();
  const disk = { left: [...FILE_LEFT], right: [...FILE_RIGHT] };
  const saveGate = { current: null as Promise<void> | null };
  vi.mocked(saveText).mockImplementation(async (p) => {
    const side = p.side as 'left' | 'right';
    disk[side] = [...tables[side]];
    if (saveGate.current) await saveGate.current;
    return {
      sessionId: NEW_SID,
      rev: 1,
      leftModified: false,
      rightModified: false,
      saved: [{ side, path: side === 'left' ? L_PATH : R_PATH, bytes: 3, lineCount: 2 }],
    };
  });
  const tab = compareTab();
  seedTab(tab);
  const view = render(<TextCompareView tab={tab} />);
  await waitFor(() => expect(cmDocs(view.container).length).toBe(2));
  await act(async () => {}); // 初始 handle 补重建完成，不让它消费后面的 adopt 闸门
  const type = async (text: string, side = 0) => {
    await act(async () => {
      const cm = cmDocs(view.container)[side];
      const line = cm.state.doc.line(1);
      cm.dispatch({ changes: { from: line.from, to: line.to, insert: text } });
    });
  };
  const toolbarSave = async () => {
    await act(async () => {
      fireEvent.click(view.getByTitle(S.text.saveFileHint));
    });
  };
  return { ...view, tables, disk, saveGate, type, toolbarSave };
}

describe('TextCompareView 保存与编辑队列竞态', () => {
  it.each(['toolbar', 'inactive-close'] as const)(
    '%s：A 已进引擎但 adopt 等待，同行数 B 入队后必须保存 B',
    async (via) => {
      const f = await savingFixture();
      const adopt = deferred<null>();
      mockInline.mockReturnValueOnce(adopt.promise);
      await f.type('A');
      expect(f.tables.left[0]).toBe('A');
      await f.type('B');
      expect(getTextSession(NEW_SID)!.leftLines[0]).toBe('B');
      expect(f.tables.left[0]).toBe('A');
      let closing: Promise<void> | undefined;
      if (via === 'toolbar') await f.toolbarSave();
      else {
        f.unmount();
        useShell.getState().activate('home-w-1-main');
        await useShell.getState().closeTab(TAB_ID);
        closing = useShell.getState().resolveCloseGuard('save');
        await act(async () => {});
      }
      // 先收尾再断言，红测试也不遗留悬挂任务污染后续用例。
      const savedBeforeDrain = vi.mocked(saveText).mock.calls.length;
      await act(async () => {
        adopt.resolve(null);
        await closing;
      });
      await waitFor(() => expect(vi.mocked(saveText)).toHaveBeenCalled());
      expect(savedBeforeDrain).toBe(0);
      expect(f.disk.left[0]).toBe('B');
      if (via === 'toolbar') {
        expect(getTextSession(NEW_SID)!.modifiedSides.left).toBe(false);
        expect(cmDocs(f.container)[0].state.doc.line(1).text).toBe('B');
      } else {
        expect(useShell.getState().findTab(TAB_ID)).toBeUndefined();
        expect(getTextSession(NEW_SID)).toBeUndefined();
      }
    },
  );

  it('并发保存先入锁、新输入后入队：锁内直接 drain，不等待排在自己后面的任务', async () => {
    const f = await savingFixture();
    await f.type('A');
    const saved = deferred<void>();
    f.saveGate.current = saved.promise;
    await f.toolbarSave();
    await waitFor(() => expect(f.disk.left[0]).toBe('A'));
    // 第二次保存排在第一次后面；B 的 flush 再排在第二次保存后面。
    const second = useShell.getState().saveContentForTab(TAB_ID);
    await f.type('B');
    f.unmount();
    expect(f.tables.left[0]).toBe('A'); // 保存锁内不可穿插 text/edit
    f.saveGate.current = null;
    saved.resolve();
    expect(await second).toBe(true);
    expect(f.disk.left[0]).toBe('B');
    expect(f.tables.left[0]).toBe('B');
    expect(getTextSession(NEW_SID)!.modifiedSides.left).toBe(false);
    expect(vi.mocked(saveText)).toHaveBeenCalledTimes(2);
  });

  it('在途 adopt 跨卸载/重挂载：新视图输入继续同一会话队列，不并发丢补丁', async () => {
    const f = await savingFixture();
    const adopt = deferred<null>();
    mockInline.mockReturnValueOnce(adopt.promise);
    await f.type('A');
    await f.type('B');
    const sync = getTextSession(NEW_SID)!.editSync;
    f.unmount();
    const next = render(<TextCompareView tab={compareTab()} />);
    await waitFor(() => expect(cmDocs(next.container).length).toBe(2));
    await act(async () => {
      const cm = cmDocs(next.container)[0];
      const line = cm.state.doc.line(1);
      cm.dispatch({ changes: { from: line.from, to: line.to, insert: 'C' } });
    });
    expect(getTextSession(NEW_SID)!.editSync).toBe(sync);
    expect(f.tables.left[0]).toBe('A');
    await act(async () => {
      adopt.resolve(null);
      expect(await useShell.getState().saveContentForTab(TAB_ID)).toBe(true);
    });
    expect(f.disk.left[0]).toBe('C');
    expect(cmDocs(next.container)[0].state.doc.line(1).text).toBe('C');
    expect(mockEditText).toHaveBeenCalledTimes(2);
  });

  it('同步失败后重试保存：完整重放恢复后才允许落盘，不丢上轮未同步输入', async () => {
    const f = await savingFixture();
    const edit = mockEditText.getMockImplementation()!;
    mockEditText.mockRejectedValue(new Error('offline'));
    await f.type('离线输入');
    await f.toolbarSave();
    expect(vi.mocked(saveText)).not.toHaveBeenCalled();
    mockEditText.mockImplementation(edit);
    await f.toolbarSave();
    await waitFor(() => expect(f.disk.left[0]).toBe('离线输入'));
    expect(getTextSession(NEW_SID)!.modifiedSides.left).toBe(false);
  });

  it('保存回执后、关闭续跑前的新输入仍保留标签与编辑', async () => {
    const f = await savingFixture();
    await f.type('A');
    const unsubscribe = useShell.subscribe((state) => {
      if (state.findTab(TAB_ID)?.tab.contentDirty?.left === false) {
        unsubscribe();
        queueMicrotask(() => {
          const cm = cmDocs(f.container)[0];
          const line = cm.state.doc.line(1);
          cm.dispatch({ changes: { from: line.from, to: line.to, insert: 'B' } });
        });
      }
    });
    try {
      await act(async () => {
        await useShell.getState().closeTab(TAB_ID);
        await useShell.getState().resolveCloseGuard('save');
      });
      expect(f.disk.left[0]).toBe('A');
      expect(useShell.getState().findTab(TAB_ID)?.tab.contentDirty?.left).toBe(true);
      expect(getTextSession(NEW_SID)?.leftLines[0]).toBe('B');
    } finally {
      unsubscribe();
    }
  });

  it('正常保存：两侧内容落盘，模型与标签同步清脏', async () => {
    const f = await savingFixture();
    await f.type('左新内容');
    await f.type('右新内容', 1);
    await f.toolbarSave();
    await waitFor(() =>
      expect(getTextSession(NEW_SID)!.modifiedSides).toEqual({ left: false, right: false }),
    );
    expect(f.disk).toEqual({ left: ['左新内容', '左二'], right: ['右新内容', '右二'] });
    expect(useShell.getState().findTab(TAB_ID)!.tab.contentDirty).toEqual({
      left: false,
      right: false,
    });
  });

  it.each(['rpc', 'mismatch', 'unsupported'] as const)(
    '%s：同步失败不能保存陈旧引擎内容，inactive 关闭也必须保留编辑',
    async (failure) => {
      const f = await savingFixture();
      if (failure === 'rpc') mockEditText.mockRejectedValue(new Error('edit disconnected'));
      else if (failure === 'unsupported') mockCaps.mockReturnValue(caps({ textEdit: false }));
      else
        mockEditText.mockResolvedValue({
          sessionId: NEW_SID,
          rev: 1,
          leftLineCount: 99,
          rightLineCount: 99,
          sectionCount: 0,
          sections: [],
          summary: ZERO_SUMMARY,
        });
      await f.type('未同步的新输入');
      await f.toolbarSave();
      f.unmount();
      await useShell.getState().closeTab(TAB_ID);
      await useShell.getState().resolveCloseGuard('save');
      expect(vi.mocked(saveText)).not.toHaveBeenCalled();
      expect(f.disk.left).toEqual(FILE_LEFT);
      expect(getTextSession(NEW_SID)!.leftLines[0]).toBe('未同步的新输入');
      expect(useShell.getState().findTab(TAB_ID)!.tab.contentDirty?.left).toBe(true);
      expect(useShell.getState().notice).toBeTruthy();
    },
  );

  it.each(['toolbar', 'close'] as const)(
    '%s：保存 A 期间输入 B，保留 dirty、不关闭，后续同步 B 仍可收敛',
    async (via) => {
      const f = await savingFixture();
      await f.type('A');
      const saved = deferred<void>();
      f.saveGate.current = saved.promise;
      let closing: Promise<void> | undefined;
      if (via === 'toolbar') await f.toolbarSave();
      else {
        await useShell.getState().closeTab(TAB_ID);
        closing = useShell.getState().resolveCloseGuard('save');
      }
      await waitFor(() => expect(f.disk.left[0]).toBe('A'));
      await f.type('B');
      await act(async () => {
        saved.resolve();
        await closing;
      });
      await waitFor(() => expect(f.tables.left[0]).toBe('B'));
      expect(f.disk.left[0]).toBe('A');
      expect(useShell.getState().findTab(TAB_ID)).toBeDefined();
      expect(getTextSession(NEW_SID)!.modifiedSides.left).toBe(true);
      expect(useShell.getState().findTab(TAB_ID)!.tab.contentDirty?.left).toBe(true);
      f.saveGate.current = null;
      // 再保存一次才能关闭，证明没有锁内递归等待或永久挂起。
      await act(async () => {
        expect(await useShell.getState().saveContentForTab(TAB_ID)).toBe(true);
      });
      expect(f.disk.left[0]).toBe('B');
    },
  );
});

describe('TextCompareView 底部比较栏', () => {
  it('常驻显示左右当前行，并随窗格光标更新', async () => {
    const tab = compareTab();
    seedTab(tab);
    const { container } = render(<TextCompareView tab={tab} />);
    await waitFor(() => expect(cmDocs(container).length).toBe(2));
    const bar = () => container.querySelector('.aic-compare-statusbar');
    await waitFor(() => expect(bar()?.textContent).toContain('左一'));
    expect(bar()?.textContent).toContain('右一');
    expect(bar()?.textContent).toContain('加载时间');

    const left = cmDocs(container)[0];
    await act(async () => {
      left.dispatch({ selection: { anchor: left.state.doc.line(2).from } });
    });
    await waitFor(() => expect(bar()?.textContent).toContain('左二'));
    expect(bar()?.textContent).toContain('右二');
  });
});

describe('TextCompareView 认领错误路径（UI-02）', () => {
  it('重建未完成（在途/早退/抛出）时认领内容已先落新键缓存——删旧键不留空窗', async () => {
    // 行内差异 RPC 停在在途：rebuildAndRender 到不了其内部 putTextSession。
    // 跳会话早退（liveSessionRef 核对）/RPC 拒绝抛出都会把这一"未完成"态变成永久态，
    // 故此处用闸门冻结重建，直接观测"删旧键后、写回前"缓存里是否已有认领内容。
    let release!: (v: null) => void;
    const gate = new Promise<null>((r) => {
      release = r;
    });
    mockInline.mockReturnValue(gate);
    seedStale({
      leftLines: ['左一', '左二改'],
      modifiedSides: { left: true, right: false },
    });
    const tab = compareTab();
    seedTab(tab);
    const { container } = render(<TextCompareView tab={tab} />);

    // 认领块（同步）已跑完、重建已进入在途 RPC
    await waitFor(() => expect(mockInline).toHaveBeenCalled());
    expect(getTextSession(OLD_SID)).toBeUndefined();
    const cached = getTextSession(NEW_SID);
    expect(cached, '重建未完成时认领内容必须已在新键缓存').toBeDefined();
    expect(cached!.leftLines).toEqual(['左一', '左二改']);
    expect(cached!.modifiedSides).toEqual({ left: true, right: false });

    release(null); // 放行在途 RPC，收尾让重建完成
    await waitFor(() => expect(cmDocs(container).length).toBe(2));
  });

  it('行内差异 RPC 拒绝：降级词级兜底，认领内容照常渲染且仍在缓存（不整屏报错）', async () => {
    // requestInlineDiff 的 getEngineClient 在 try 外，可拒绝；无 catch 时 Promise.all
    // 抛出 → rebuildAndRender 抛出 → setError、窗格不渲染（认领内容看不到）。
    mockInline.mockRejectedValue(new Error('engine client gone'));
    seedStale({
      leftLines: ['左一', '左二改'],
      modifiedSides: { left: true, right: false },
    });
    const tab = compareTab();
    seedTab(tab);
    const { container } = render(<TextCompareView tab={tab} />);

    await waitFor(() => expect(cmDocs(container).length).toBe(2));
    await waitFor(() => expect(cmDocs(container)[0].state.doc.toString()).toContain('左二改'));
    expect(getTextSession(OLD_SID)).toBeUndefined();
    expect(getTextSession(NEW_SID)!.leftLines).toEqual(['左一', '左二改']);
  });
});

describe('TextCompareView 行内差异索引单位（P1 回归）', () => {
  it('引擎 scalar 区间换算为 UTF-16：emoji 高亮覆盖整个字符而非半个 surrogate', async () => {
    const leftLines = ['a🎉b'];
    const rightLines = ['a🎈b'];
    mockLoadLines.mockImplementation(async (_sid, side) =>
      side === 'left' ? [...leftLines] : [...rightLines],
    );
    mockSections.mockResolvedValue({
      sections: sectionsFor(leftLines, rightLines),
      hasMore: false,
    } as never);
    // 引擎协议口径：Unicode scalar 1..2（emoji 占 1 个 scalar、2 个 UTF-16 单元）
    mockInline.mockResolvedValue({
      sessionId: NEW_SID,
      sectionId: 1,
      kind: 'change',
      state: 'full',
      lines: [
        {
          leftLine: 0,
          rightLine: 0,
          truncated: false,
          spans: [{ kind: 'replace', left: { start: 1, end: 2 }, right: { start: 1, end: 2 } }],
        },
      ],
    } as never);
    const tab = compareTab();
    seedTab(tab);
    const { container } = render(<TextCompareView tab={tab} />);

    await waitFor(() => expect(cmDocs(container).length).toBe(2));
    await waitFor(() => {
      const marks = container.querySelectorAll('.cm-aic-inline-diff');
      expect(marks.length).toBe(2);
      // 未换算时区间 1..2 只覆盖高半 surrogate，textContent 不会是完整 emoji
      expect(marks[0].textContent).toBe('🎉');
      expect(marks[1].textContent).toBe('🎈');
    });
  });
});
