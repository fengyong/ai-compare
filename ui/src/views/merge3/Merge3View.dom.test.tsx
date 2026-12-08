// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as engine from '../../ipc/engineProcess';
import { resetShellForTest, useShell, type Tab } from '../../shell/store';
import { CloseGuardDialog, ConfirmDialog, PromptDialog } from '../../shell/Dialogs';
import { S } from '../../strings';
import { Merge3View } from './Merge3View';
import { deleteMergeSession } from './mergeSave';

const SID = 'merge-dom';
const tab: Tab & { kind: 'merge3'; merge3: NonNullable<Tab['merge3']> } = {
  id: 'merge-tab',
  kind: 'merge3',
  title: 'merge',
  merge3: { sessionId: SID, base: '/base', left: '/left', right: '/right' },
};
const decided = { sessionId: SID, rev: 2, decided: 1, conflictCount: 1, unresolvedChunks: [] };
const saved = {
  sessionId: SID,
  rev: 2,
  path: '/out',
  bytes: 4,
  lineCount: 1,
  conflictCount: 1,
  unresolvedChunks: [],
  hasConflicts: false,
};

function dialogs() {
  // Same stacking order as AppShell; exercise the real guard and path/overwrite dialogs.
  return (
    <>
      <CloseGuardDialog />
      <PromptDialog />
      <ConfirmDialog />
    </>
  );
}
async function mountView() {
  const view = render(
    <>
      <Merge3View tab={tab} />
      {dialogs()}
    </>,
  );
  await screen.findByRole('button', { name: S.merge3.takeLeft });
  return view;
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetShellForTest();
  useShell.setState({ prompt: null, confirm: null, notice: null });
  useShell.setState((st) => ({
    windows: st.windows.map((w) => ({ ...w, tabs: [...w.tabs, tab] })),
  }));
  vi.spyOn(engine, 'trackSession').mockImplementation(() => undefined);
  vi.spyOn(engine, 'closeSession').mockResolvedValue(null as never);
  vi.spyOn(engine, 'merge3OpenIdempotent').mockResolvedValue({
    sessionId: SID,
    rev: 1,
    baseLineCount: 1,
    leftLineCount: 1,
    rightLineCount: 1,
    chunkCount: 1,
    conflictCount: 1,
  });
  vi.spyOn(engine, 'merge3Sections').mockResolvedValue({
    sessionId: SID,
    rev: 1,
    offset: 0,
    total: 1,
    hasMore: false,
    chunks: [
      {
        id: 1,
        origin: 'conflict',
        base: { start: 0, end: 1 },
        left: { start: 0, end: 1 },
        right: { start: 0, end: 1 },
        baseLines: ['base'],
        leftLines: ['left'],
        rightLines: ['right'],
        outputLines: ['left'],
        decided: false,
        autoResolved: false,
        unresolved: true,
      },
    ],
  });
  vi.spyOn(engine, 'merge3Output').mockResolvedValue({
    sessionId: SID,
    text: 'left',
    conflictCount: 1,
    unresolvedChunks: [1],
    hasConflicts: true,
    decidedCount: 0,
  });
  vi.spyOn(engine, 'merge3Decide').mockResolvedValue(decided);
  vi.spyOn(engine, 'saveMerge3').mockResolvedValue(saved);
});
afterEach(() => {
  cleanup();
  deleteMergeSession(SID);
});

describe('merge3 output close protection through actual view and shell', () => {
  it('close cleanup 在途时采用命令和输出选项不再产生编辑', async () => {
    await mountView();
    let release: () => void = () => {};
    vi.mocked(engine.closeSession).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          release = () => resolve(null);
        }),
    );
    const closing = useShell.getState().closeTab(tab.id);
    fireEvent.click(screen.getByRole('button', { name: S.merge3.takeLeft }));
    fireEvent.change(screen.getByDisplayValue(S.merge3.outputPlain), {
      target: { value: 'marker' },
    });
    expect(engine.merge3Decide).not.toHaveBeenCalled();
    expect(useShell.getState().findTab(tab.id)!.tab.contentDirty?.left ?? false).toBe(false);
    await act(async () => {
      release();
      await closing;
    });
  });

  it('untouched output closes without a content guard', async () => {
    await mountView();
    await act(() => useShell.getState().closeTab(tab.id));
    expect(useShell.getState().closeGuard).toBeNull();
    expect(useShell.getState().findTab(tab.id)).toBeUndefined();
  });

  it.each(['take', 'manual'] as const)(
    '%s submission immediately protects an in-flight decision',
    async (action) => {
      let finish!: (value: typeof decided) => void;
      vi.mocked(engine.merge3Decide).mockImplementation(
        () =>
          new Promise((resolve) => {
            finish = resolve;
          }),
      );
      await mountView();
      if (action === 'manual') {
        fireEvent.click(screen.getByRole('button', { name: S.merge3.manual }));
        fireEvent.change(screen.getByTitle(S.merge3.manualHint), {
          target: { value: 'manual output' },
        });
        fireEvent.click(screen.getByRole('button', { name: S.merge3.manualApply }));
      } else {
        fireEvent.click(screen.getByRole('button', { name: S.merge3.takeLeft }));
      }
      await act(() => useShell.getState().closeTab(tab.id));
      expect(useShell.getState().closeGuard).toEqual({ tabId: tab.id, kind: 'content' });
      expect(
        screen.getByRole('alertdialog', { name: S.session.closeGuardContentTitle }),
      ).toBeTruthy();
      await act(async () => finish(decided));
      expect(useShell.getState().findTab(tab.id)?.tab.contentDirty?.left).toBe(true);
    },
  );

  it('view save uses the shared overwrite flow and clears dirty only on success', async () => {
    await mountView();
    fireEvent.click(screen.getByRole('button', { name: S.merge3.takeLeft }));
    await waitFor(() =>
      expect(
        (screen.getByRole('button', { name: S.merge3.saveOutput }) as HTMLButtonElement).disabled,
      ).toBe(false),
    );
    fireEvent.click(screen.getByRole('button', { name: S.merge3.saveOutput }));
    act(() => useShell.getState().resolvePrompt('/out'));
    const confirm = await screen.findByRole('alertdialog', { name: S.merge3.overwriteTitle });
    fireEvent.click(within(confirm).getByRole('button', { name: S.merge3.saveOutput }));
    await waitFor(() =>
      expect(useShell.getState().findTab(tab.id)?.tab.contentDirty?.left).toBe(false),
    );
    expect(useShell.getState().findTab(tab.id)?.tab.merge3?.outputPath).toBe('/out');
    expect(engine.saveMerge3).toHaveBeenCalledWith({
      sessionId: SID,
      path: '/out',
      mode: 'plain',
      markerStyle: 'merge',
      backup: true,
    });
    await act(() => useShell.getState().closeTab(tab.id));
    expect(useShell.getState().findTab(tab.id)).toBeUndefined();
    expect(useShell.getState().closeGuard).toBeNull();
  });

  it('format changes made while the view save is writing remain protected', async () => {
    let finish!: (value: typeof saved) => void;
    vi.mocked(engine.saveMerge3).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    await mountView();
    fireEvent.change(screen.getByDisplayValue(S.merge3.outputPlain), {
      target: { value: 'marker' },
    });
    fireEvent.click(screen.getByRole('button', { name: S.merge3.saveOutput }));
    act(() => useShell.getState().resolvePrompt('/out'));
    const confirm = await screen.findByRole('alertdialog', { name: S.merge3.overwriteTitle });
    fireEvent.click(within(confirm).getByRole('button', { name: S.merge3.saveOutput }));
    await waitFor(() => expect(engine.saveMerge3).toHaveBeenCalled());
    fireEvent.change(screen.getByDisplayValue(S.merge3.markerMerge), {
      target: { value: 'diff3' },
    });
    await act(async () => finish(saved));
    await act(() => useShell.getState().closeTab(tab.id));
    expect(useShell.getState().closeGuard?.kind).toBe('content');
    expect(useShell.getState().findTab(tab.id)?.tab.contentDirty?.left).toBe(true);
  });

  it('changing backup alone does not make an untouched output dirty', async () => {
    await mountView();
    fireEvent.click(screen.getByLabelText(S.merge3.backup));
    await act(() => useShell.getState().closeTab(tab.id));
    expect(useShell.getState().closeGuard).toBeNull();
    expect(useShell.getState().findTab(tab.id)).toBeUndefined();
  });

  it('mode/style/backup survive unmount and inactive close-save uses path + overwrite dialogs', async () => {
    const view = await mountView();
    fireEvent.change(screen.getByDisplayValue(S.merge3.outputPlain), {
      target: { value: 'marker' },
    });
    fireEvent.change(screen.getByDisplayValue(S.merge3.markerMerge), {
      target: { value: 'diff3' },
    });
    fireEvent.click(screen.getByLabelText(S.merge3.backup));
    view.unmount();
    const remount = await mountView();
    expect(engine.merge3OpenIdempotent).toHaveBeenCalledTimes(1);
    expect(screen.getByDisplayValue(S.merge3.outputMarker)).toBeTruthy();
    expect(screen.getByDisplayValue(S.merge3.markerDiff3)).toBeTruthy();
    expect((screen.getByLabelText(S.merge3.backup) as HTMLInputElement).checked).toBe(false);
    remount.unmount();
    render(dialogs());
    await act(() => useShell.getState().closeTab(tab.id));
    fireEvent.click(screen.getByRole('button', { name: S.session.saveAndClose }));
    const prompt = await screen.findByRole('dialog', { name: S.merge3.saveTitle });
    expect(
      screen.queryByRole('alertdialog', { name: S.session.closeGuardContentTitle }),
    ).toBeNull();
    fireEvent.change(within(prompt).getByRole('textbox'), { target: { value: ' /out ' } });
    fireEvent.click(within(prompt).getByRole('button', { name: '确定' }));
    const confirm = await screen.findByRole('alertdialog', { name: S.merge3.overwriteTitle });
    fireEvent.click(within(confirm).getByRole('button', { name: S.merge3.saveOutput }));
    await waitFor(() => expect(useShell.getState().findTab(tab.id)).toBeUndefined());
    expect(engine.saveMerge3).toHaveBeenCalledWith({
      sessionId: SID,
      path: '/out',
      mode: 'marker',
      markerStyle: 'diff3',
      backup: false,
    });
  });
});
