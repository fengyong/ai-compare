import { saveMerge3 } from '../../ipc/engineProcess';
import type { ShellStore } from '../../shell/shellState';
import { S } from '../../strings';
import type {
  MergeDecideParams,
  MergeDecideResult,
  MergeDecisionDto,
  MergeMarkerStyle,
  MergeOutputMode,
  MergeOpenParams,
  MergeOpenResult,
  MergeSaveParams,
  MergeSaveResult,
} from '../../protocol/types';

/**
 * 三向合并输出落盘控制器（R3-20，FR-TMRG-006）。
 *
 * 输出由引擎按会话决策现场合成后直接写目标文件（不经客户端回传文本），
 * 因此非活动标签与大输出同样可保存。目标文件的先前内容按 BC 语义被丢弃，
 * 故写入前必须给出覆盖警示；`backup` 缺省 true 时引擎另存 `<path>.bak`。
 */

export interface MergeSaveOptions {
  mode: MergeOutputMode;
  markerStyle: MergeMarkerStyle;
  /** false = BC 的 `/nobackups`（覆盖前不留备份） */
  backup: boolean;
}

export interface MergeSaveIO {
  save(params: MergeSaveParams): Promise<MergeSaveResult | null>;
  /** 覆盖警示；false = 用户取消，此时不得写入 */
  confirmOverwrite(path: string, options?: MergeSaveOptions): Promise<boolean>;
}

export interface MergeSaveOutcome {
  result: MergeSaveResult | null;
  /** 引擎无 mergeSave 能力：调用方必须提示"未保存"，不得当成已保存 */
  unsupported: boolean;
  cancelled: boolean;
  error: string | null;
}

export async function runMergeSave(
  sessionId: string,
  path: string,
  opts: MergeSaveOptions,
  io: MergeSaveIO,
): Promise<MergeSaveOutcome> {
  const target = path.trim();
  if (!(await io.confirmOverwrite(target, opts))) {
    return { result: null, unsupported: false, cancelled: true, error: null };
  }
  let res: MergeSaveResult | null;
  try {
    res = await io.save({
      sessionId,
      path: target,
      mode: opts.mode,
      markerStyle: opts.markerStyle,
      backup: opts.backup,
    });
  } catch (err) {
    return {
      result: null,
      unsupported: false,
      cancelled: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }
  if (res === null) {
    return { result: null, unsupported: true, cancelled: false, error: null };
  }
  return { result: res, unsupported: false, cancelled: false, error: null };
}

/** 随引擎会话而不是视图存活；非活动标签的关闭保存也必须看见在途提交。 */
interface MergeSession {
  options: MergeSaveOptions;
  opening: Promise<MergeOpenResult> | null;
  editVersion: number;
  savedVersion: number;
  rev: number | null;
  savedRev: number | null;
  pending: Promise<void> | null;
  saving: Promise<void> | null;
  /** 失败块必须重新提交成功，不能靠另一个块成功或点击保存抹掉失败。 */
  failed: Map<number, string>;
  released: boolean;
}
const sessions = new Map<string, MergeSession>();

export function getMergeSession(sessionId: string): MergeSession | undefined {
  return sessions.get(sessionId);
}

export function ensureMergeSession(sessionId: string): MergeSession {
  let session = sessions.get(sessionId);
  if (!session) {
    session = {
      options: { mode: 'plain', markerStyle: 'merge', backup: true },
      editVersion: 0,
      savedVersion: 0,
      rev: null,
      savedRev: null,
      opening: null,
      pending: null,
      saving: null,
      failed: new Map(),
      released: false,
    };
    sessions.set(sessionId, session);
  }
  return session;
}

/** 避免重挂载/StrictMode 走旧引擎或演示引擎的 411 close/open 回退而丢决策。 */
export function openMergeSession(
  params: MergeOpenParams,
  open: (params: MergeOpenParams) => Promise<MergeOpenResult>,
): Promise<MergeOpenResult> {
  const session = ensureMergeSession(params.sessionId);
  if (!session.opening) {
    const request = open(params);
    session.opening = request;
    void request.catch(() => {
      if (session.opening === request) session.opening = null;
    });
  }
  return session.opening;
}

export function deleteMergeSession(sessionId: string): void {
  const session = sessions.get(sessionId);
  if (session) session.released = true;
  sessions.delete(sessionId);
}

export function isMergeSessionDirty(session: MergeSession): boolean {
  return (
    session.editVersion !== session.savedVersion ||
    session.pending !== null ||
    session.failed.size > 0 ||
    session.rev !== session.savedRev
  );
}

export function updateMergeOptions(sessionId: string, patch: Partial<MergeSaveOptions>): void {
  const session = ensureMergeSession(sessionId);
  const next = { ...session.options, ...patch };
  if (next.mode !== session.options.mode || next.markerStyle !== session.options.markerStyle) {
    session.editVersion++;
  }
  session.options = next; // backup 只是偏好，不算输出修改
}

/** 同步登记版本，然后串行提交；拒绝也留在会话内，供关闭保存安全地拒绝落盘。 */
export function submitMergeDecisions(
  sessionId: string,
  decisions: MergeDecisionDto[],
  decide: (params: MergeDecideParams) => Promise<MergeDecideResult>,
): Promise<MergeDecideResult> {
  const session = ensureMergeSession(sessionId);
  session.editVersion++;
  const request = (async () => {
    if (session.pending) await session.pending;
    if (session.released) throw new Error(S.merge3.loadFail);
    try {
      const result = await decide({ sessionId, decisions });
      session.rev = result.rev;
      for (const decision of decisions) session.failed.delete(decision.chunkId);
      return result;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      for (const decision of decisions) session.failed.set(decision.chunkId, message);
      throw err;
    }
  })();
  const settled = request
    .then(
      () => undefined,
      () => undefined,
    )
    .then(() => {
      if (session.pending === settled) session.pending = null;
    });
  session.pending = settled;
  return request;
}

async function awaitDecisions(session: MergeSession): Promise<void> {
  while (session.pending) await session.pending;
  if (session.released) throw new Error(S.merge3.loadFail);
  if (session.failed.size) {
    throw new Error(`${S.merge3.decideFailed}: ${[...session.failed.values()].join('、')}`);
  }
}

/** 保存确认前及真正写入前都收敛 decide；仅保存起点版本可被确认已落盘。 */
export async function saveMergeSession(
  sessionId: string,
  path: string,
  io: MergeSaveIO,
): Promise<MergeSaveOutcome> {
  const session = sessions.get(sessionId);
  if (!session)
    return { result: null, unsupported: false, cancelled: false, error: S.merge3.loadFail };
  const previous = session.saving;
  const request = (async (): Promise<MergeSaveOutcome> => {
    if (previous) await previous;
    const version = session.editVersion;
    const options = { ...session.options };
    try {
      await awaitDecisions(session);
      const out = await runMergeSave(sessionId, path, options, {
        confirmOverwrite: io.confirmOverwrite,
        save: async (params) => {
          // 用户确认覆盖期间也可能有新的提交；失败绝不能保存旧引擎输出。
          await awaitDecisions(session);
          return io.save(params);
        },
      });
      if (out.result && !session.released) {
        session.savedVersion = version;
        session.savedRev = out.result.rev;
        // 无显式 decide 时 rev 尚未取过，以保存回执建立初始版本。
        session.rev ??= out.result.rev;
      }
      return out;
    } catch (err) {
      return {
        result: null,
        unsupported: false,
        cancelled: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  })();
  const settled = request.then(() => {
    if (session.saving === settled) session.saving = null;
  });
  session.saving = settled;
  return request;
}

/** 视图保存与关闭保存的唯一编排入口，含取路径、覆盖确认、备份与最新 dirty 判断。 */
export async function saveMergeOutputForTab(
  tabId: string,
  getShell: () => ShellStore,
  requestedPath?: string,
): Promise<boolean> {
  const tab = getShell().findTab(tabId)?.tab;
  const merge = tab?.merge3;
  if (!merge) return false;
  const session = getMergeSession(merge.sessionId);
  if (!session) {
    getShell().setNotice(S.merge3.loadFail);
    return false;
  }
  let path = requestedPath ?? merge.outputPath;
  if (!path?.trim()) {
    const value = await new Promise<string | null>((resolve) =>
      getShell().openPrompt({
        title: S.merge3.saveTitle,
        initialValue: path ?? '',
        onSubmit: resolve,
      }),
    );
    if (!value?.trim()) {
      getShell().setNotice(S.merge3.saveCancelled);
      return false;
    }
    path = value.trim();
  }
  const out = await saveMergeSession(merge.sessionId, path, {
    save: saveMerge3,
    confirmOverwrite: (target, options = session.options) =>
      getShell().askConfirm({
        title: S.merge3.overwriteTitle,
        message: `${S.merge3.overwriteBody}：${target}${options.backup ? S.merge3.overwriteBackupSuffix : S.merge3.overwriteNoBackupSuffix}`,
        confirmLabel: S.merge3.saveOutput,
      }),
  });
  if (out.cancelled || out.unsupported || out.error !== null || !out.result) {
    getShell().setNotice(
      out.cancelled
        ? S.merge3.saveCancelled
        : out.unsupported
          ? S.merge3.saveUnsupported
          : `${S.merge3.saveFail}: ${out.error ?? ''}`,
    );
    return false;
  }
  // 不能用保存前的标签或 dirty 快照：期间新 decide / 格式变化必须继续守卫。
  const latest = getShell().findTab(tabId)?.tab;
  if (latest?.merge3?.sessionId !== merge.sessionId || session.released) return false;
  getShell().setMerge3OutputPath(tabId, out.result.path);
  const stillDirty = isMergeSessionDirty(session);
  getShell().markContentDirty(tabId, { left: stillDirty, right: false });
  const res = out.result;
  const backupNote =
    res.backupPath === undefined ? '' : `（${S.merge3.savedBackupSuffix} ${res.backupPath}）`;
  const conflictNote = res.hasConflicts
    ? `（${S.merge3.saveConflictHint}：${res.unresolvedChunks.join('、')}）`
    : '';
  getShell().setNotice(
    stillDirty
      ? S.edit.saveStillDirty
      : `${S.merge3.saved}：${res.path}${backupNote}${conflictNote}`,
  );
  return !stillDirty;
}
