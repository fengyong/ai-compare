import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as engine from '../ipc/engineProcess';
import type { MergeDecideResult, MergeSaveResult } from '../protocol/types';
import { S } from '../strings';
import {
  deleteMergeSession,
  ensureMergeSession,
  getMergeSession,
  isMergeSessionDirty,
  submitMergeDecisions,
  updateMergeOptions,
} from '../views/merge3/mergeSave';
import { resetShellForTest, useShell, type Tab } from './store';

const SID = 'merge-close';
const ID = 'merge-tab';
const decision = (rev = 2): MergeDecideResult => ({
  sessionId: SID,
  rev,
  decided: 1,
  conflictCount: 1,
  unresolvedChunks: [],
});
const result = (rev = 2): MergeSaveResult => ({
  sessionId: SID,
  path: '/out',
  rev,
  bytes: 4,
  lineCount: 1,
  conflictCount: 1,
  unresolvedChunks: [],
  hasConflicts: false,
});
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
function seed(outputPath: string | undefined = '/out') {
  const tab: Tab = {
    id: ID,
    kind: 'merge3',
    title: 'merge',
    merge3: { sessionId: SID, base: '/base', left: '/left', right: '/right', outputPath },
  };
  useShell.setState((st) => ({
    windows: st.windows.map((w) => ({ ...w, tabs: [...w.tabs, tab] })),
  }));
  ensureMergeSession(SID);
  return tab;
}
function apply(chunkId = 1) {
  useShell.getState().markContentDirty(ID, { left: true, right: false });
  return submitMergeDecisions(SID, [{ chunkId, action: 'left' }], engine.merge3Decide);
}
function options(patch: Parameters<typeof updateMergeOptions>[1]) {
  updateMergeOptions(SID, patch);
  useShell
    .getState()
    .markContentDirty(ID, { left: isMergeSessionDirty(getMergeSession(SID)!), right: false });
}
async function beginCloseSave() {
  await useShell.getState().closeTab(ID);
  expect(useShell.getState().closeGuard).toEqual({ tabId: ID, kind: 'content' });
  // Do not await the save: it must wait for the actual user confirmation.
  const saving = useShell.getState().resolveCloseGuard('save');
  return { saving };
}
async function confirmSave() {
  await vi.waitFor(() => expect(useShell.getState().confirm).not.toBeNull());
  useShell.getState().resolveConfirm(true);
}
function expectRetained() {
  expect(useShell.getState().findTab(ID)?.tab.contentDirty?.left).toBe(true);
  expect(getMergeSession(SID)).toBeDefined();
  expect(engine.closeSession).not.toHaveBeenCalled();
}

beforeEach(() => {
  vi.restoreAllMocks();
  resetShellForTest();
  useShell.setState({ prompt: null, confirm: null, notice: null });
  deleteMergeSession(SID);
  vi.spyOn(engine, 'closeSession').mockResolvedValue(null as never);
  vi.spyOn(engine, 'merge3Decide').mockResolvedValue(decision());
  vi.spyOn(engine, 'saveMerge3').mockResolvedValue(result());
});
afterEach(() => {
  deleteMergeSession(SID);
  deleteMergeSession('merge-reopened');
});

describe('merge3 actual close-save guard', () => {
  it('saves an inactive tab with existing output path, overwrite confirmation and default backup', async () => {
    seed();
    await apply();
    expect(useShell.getState().windows[0].activeTabId).not.toBe(ID);
    const { saving } = await beginCloseSave();
    await vi.waitFor(() =>
      expect(useShell.getState().confirm?.message).toContain(S.merge3.overwriteBackupSuffix),
    );
    expect(engine.saveMerge3).not.toHaveBeenCalled();
    await confirmSave();
    await saving;
    expect(engine.saveMerge3).toHaveBeenCalledWith({
      sessionId: SID,
      path: '/out',
      mode: 'plain',
      markerStyle: 'merge',
      backup: true,
    });
    expect(useShell.getState().findTab(ID)).toBeUndefined();
    expect(getMergeSession(SID)).toBeUndefined();
  });

  it('asks for a path when absent and only updates it after real successful write', async () => {
    seed('');
    await apply();
    const saving = useShell.getState().saveContentForTab(ID);
    expect(useShell.getState().prompt?.title).toBe(S.merge3.saveTitle);
    expect(useShell.getState().findTab(ID)?.tab.merge3?.outputPath).toBe('');
    useShell.getState().resolvePrompt('  /out  ');
    await confirmSave();
    expect(await saving).toBe(true);
    expect(useShell.getState().findTab(ID)?.tab.merge3?.outputPath).toBe('/out');
    expect(useShell.getState().findTab(ID)?.tab.contentDirty?.left).toBe(false);
  });

  it.each([null, '', '   '])('cancel/empty path %s retains the guarded tab', async (value) => {
    seed('');
    await apply();
    const { saving } = await beginCloseSave();
    expect(useShell.getState().prompt).not.toBeNull();
    expect(useShell.getState().closeGuard).toBeNull();
    useShell.getState().resolvePrompt(value);
    await saving;
    expectRetained();
    expect(engine.saveMerge3).not.toHaveBeenCalled();
    expect(useShell.getState().confirm).toBeNull();
  });

  it.each(['cancel', 'unsupported', 'failure'] as const)(
    '%s does not clear dirty or close',
    async (kind) => {
      seed();
      await apply();
      if (kind === 'unsupported') vi.mocked(engine.saveMerge3).mockResolvedValue(null);
      if (kind === 'failure')
        vi.mocked(engine.saveMerge3).mockRejectedValue(new Error('write failed'));
      const { saving } = await beginCloseSave();
      await vi.waitFor(() => expect(useShell.getState().confirm).not.toBeNull());
      useShell.getState().resolveConfirm(kind !== 'cancel');
      await saving;
      expectRetained();
      expect(useShell.getState().notice).toContain(
        kind === 'cancel'
          ? S.merge3.saveCancelled
          : kind === 'unsupported'
            ? S.merge3.saveUnsupported
            : 'write failed',
      );
    },
  );

  it('waits for an in-flight decision even after the view unmounted', async () => {
    seed();
    const pending = deferred<MergeDecideResult>();
    vi.mocked(engine.merge3Decide).mockReturnValue(pending.promise);
    const deciding = apply();
    const { saving } = await beginCloseSave();
    expect(engine.saveMerge3).not.toHaveBeenCalled();
    expect(useShell.getState().confirm).toBeNull();
    pending.resolve(decision());
    await deciding;
    await confirmSave();
    await saving;
    expect(useShell.getState().findTab(ID)).toBeUndefined();
  });

  it('failed decision prevents saving old output; retrying that block succeeds', async () => {
    seed();
    const pending = deferred<MergeDecideResult>();
    vi.mocked(engine.merge3Decide).mockReturnValueOnce(pending.promise);
    const deciding = apply().catch(() => undefined);
    const { saving } = await beginCloseSave();
    pending.reject(new Error('decide failed'));
    await deciding;
    await saving;
    expectRetained();
    expect(engine.saveMerge3).not.toHaveBeenCalled();
    expect(useShell.getState().notice).toContain('decide failed');
    await apply(2); // Unrelated success must not erase the failed first block.
    expect(await useShell.getState().saveContentForTab(ID)).toBe(false);
    await apply(1);
    const retry = await beginCloseSave();
    await confirmSave();
    await retry.saving;
    expect(useShell.getState().findTab(ID)).toBeUndefined();
  });

  it.each(['confirm', 'write'] as const)(
    'new decision during %s remains dirty and prevents closing',
    async (phase) => {
      seed();
      await apply();
      const writing = deferred<MergeSaveResult>();
      vi.mocked(engine.saveMerge3).mockReturnValue(writing.promise);
      const { saving } = await beginCloseSave();
      await vi.waitFor(() => expect(useShell.getState().confirm).not.toBeNull());
      if (phase === 'write') {
        await confirmSave();
        await vi.waitFor(() => expect(engine.saveMerge3).toHaveBeenCalled());
      }
      const pending = deferred<MergeDecideResult>();
      vi.mocked(engine.merge3Decide).mockReturnValue(pending.promise);
      const next = apply();
      if (phase === 'confirm') {
        await confirmSave();
        expect(engine.saveMerge3).not.toHaveBeenCalled();
        pending.resolve(decision(3));
        await next;
        await vi.waitFor(() => expect(engine.saveMerge3).toHaveBeenCalled());
      }
      writing.resolve(result(phase === 'confirm' ? 3 : 2));
      await saving;
      expectRetained();
      if (phase === 'write') {
        pending.resolve(decision(3));
        await next;
      }
      expectRetained();
      // A second explicit save, with no intervening edits, is allowed to close.
      vi.mocked(engine.saveMerge3).mockResolvedValue(result(3));
      const retry = await beginCloseSave();
      await confirmSave();
      await retry.saving;
      expect(useShell.getState().findTab(ID)).toBeUndefined();
    },
  );

  it.each(['mode', 'markerStyle'] as const)(
    'new %s during overwrite confirmation cannot be cleared by its earlier save',
    async (field) => {
      seed();
      await apply();
      const { saving } = await beginCloseSave();
      await vi.waitFor(() => expect(useShell.getState().confirm).not.toBeNull());
      options(field === 'mode' ? { mode: 'marker' } : { markerStyle: 'diff3' });
      await confirmSave();
      await saving;
      expectRetained();
      expect(engine.saveMerge3).toHaveBeenCalledWith(
        expect.objectContaining({ mode: 'plain', markerStyle: 'merge' }),
      );
    },
  );

  it('a decision failing during confirmation prevents any write', async () => {
    seed();
    await apply();
    const { saving } = await beginCloseSave();
    await vi.waitFor(() => expect(useShell.getState().confirm).not.toBeNull());
    vi.mocked(engine.merge3Decide).mockRejectedValue(new Error('late decide failure'));
    await apply().catch(() => undefined);
    await confirmSave();
    await saving;
    expectRetained();
    expect(engine.saveMerge3).not.toHaveBeenCalled();
  });

  it('a new decision queued as save completes is rechecked by the real close guard', async () => {
    seed();
    await apply();
    vi.mocked(engine.merge3Decide).mockResolvedValue(decision(3));
    let next: Promise<MergeDecideResult> | undefined;
    const unsubscribe = useShell.subscribe((state) => {
      if (state.findTab(ID)?.tab.contentDirty?.left === false) {
        unsubscribe();
        queueMicrotask(() => {
          next = apply();
        });
      }
    });
    try {
      const { saving } = await beginCloseSave();
      await confirmSave();
      await saving;
      await next;
      expectRetained();
    } finally {
      unsubscribe();
    }
  });

  it('save receipt with older engine rev is not sufficient to clear dirty', async () => {
    seed();
    await apply();
    vi.mocked(engine.saveMerge3).mockResolvedValue(result(1));
    const { saving } = await beginCloseSave();
    await confirmSave();
    await saving;
    expectRetained();
  });

  it('backup preference alone is not content editing', async () => {
    seed();
    options({ backup: false });
    await useShell.getState().closeTab(ID);
    expect(useShell.getState().closeGuard).toBeNull();
    expect(useShell.getState().findTab(ID)).toBeUndefined();
    expect(engine.saveMerge3).not.toHaveBeenCalled();
  });

  it('explicit discard releases state even when decide finishes afterwards', async () => {
    seed();
    const pending = deferred<MergeDecideResult>();
    vi.mocked(engine.merge3Decide).mockReturnValue(pending.promise);
    const deciding = apply();
    await useShell.getState().closeTab(ID);
    await useShell.getState().resolveCloseGuard('discard');
    expect(getMergeSession(SID)).toBeUndefined();
    pending.resolve(decision());
    await deciding;
    expect(getMergeSession(SID)).toBeUndefined();
  });

  it('rebind releases the old session cache', () => {
    seed();
    useShell.getState().rebindSession(SID, 'merge-reopened');
    expect(getMergeSession(SID)).toBeUndefined();
    expect(useShell.getState().findTab(ID)?.tab.merge3?.sessionId).toBe('merge-reopened');
  });

  it('window close saves merge output before continuing the batch', async () => {
    seed();
    await apply();
    const windowId = useShell.getState().windows[0].id;
    await useShell.getState().closeWindow(windowId);
    expect(useShell.getState().closeGuard?.kind).toBe('content');
    const saving = useShell.getState().resolveCloseGuard('save');
    await confirmSave();
    await saving;
    expect(useShell.getState().findTab(ID)).toBeUndefined();
    expect(useShell.getState().pendingClose).toBeNull();
  });
});
