import type { TextSaveEntry, TextSaveParams, TextSaveResult } from '../../protocol/types';
import { putTextSession, type TextSessionModel } from './textModel';
import { drainEditsInLock, queueEditSyncOp } from './editSync';
import { S } from '../../strings';

/**
 * 文本落盘控制器（R3-04，FR-TXT-020）。
 *
 * 逐侧显式保存而非 `side: 'both'`：引擎的 both 语义依赖引擎侧"未保存编辑"
 * 标记，而编码切换会重开会话（标记随之清零），此时 UI 仍持有编辑内容。
 * 由 UI 的脏标记决定写哪侧，避免"以为保存了其实没写"。
 */

export type SaveSide = 'left' | 'right';

export interface SaveRequest {
  side: SaveSide;
  /** 另存为目标；省略 = 写回该侧当前路径 */
  path?: string;
}

export interface TextSaveIO {
  save(params: TextSaveParams): Promise<TextSaveResult | null>;
}

export interface TextSaveOutcome {
  saved: TextSaveEntry[];
  /** 引擎无 text/save 能力：调用方必须提示"未保存"，不得当成已保存 */
  unsupported: boolean;
  /** 失败信息；已落盘侧仍留在 saved 中（部分成功必须可见） */
  error: string | null;
}

/** 脏侧 → 保存请求（顺序固定左先右后，与 BC 逐侧保存一致） */
export function saveRequestsFor(dirty: { left: boolean; right: boolean }): SaveRequest[] {
  return (['left', 'right'] as const).filter((s) => dirty[s]).map((side) => ({ side }));
}

export async function runTextSave(
  sessionId: string,
  requests: readonly SaveRequest[],
  io: TextSaveIO,
): Promise<TextSaveOutcome> {
  const saved: TextSaveEntry[] = [];
  for (const req of requests) {
    const target =
      req.path === undefined
        ? {}
        : req.side === 'left'
          ? { leftPath: req.path }
          : { rightPath: req.path };
    let res: TextSaveResult | null;
    try {
      res = await io.save({ sessionId, side: req.side, ...target });
    } catch (err) {
      return { saved, unsupported: false, error: err instanceof Error ? err.message : String(err) };
    }
    if (res === null) return { saved, unsupported: true, error: null };
    saved.push(...res.saved);
  }
  return { saved, unsupported: false, error: null };
}

/**
 * 工具栏与关闭守卫共用：同一会话内串行执行 drain → 快照 → 落盘。
 * 保存期间的输入立即入队/递增版本，但要等落盘结束才提交给引擎。
 */
export function saveTextSession(
  model: TextSessionModel,
  requests: readonly SaveRequest[],
  io: TextSaveIO,
): Promise<TextSaveOutcome> {
  return queueEditSyncOp(model.editSync, async () => {
    try {
      // 不调用 flushEdits：其共同 drain 可能正排在本次保存后面，锁内等它会死锁。
      do {
        const synced = await drainEditsInLock(model.editSync);
        if (synced !== 'ok') {
          return {
            saved: [],
            unsupported: false,
            error: synced === 'unsupported' ? S.edit.editUnsupported : S.text.rediffResyncFailed,
          };
        }
      } while (model.editSync.queue.length > 0);
    } catch (err) {
      return {
        saved: [],
        unsupported: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
    const version = { ...model.editSync.version };
    const out = await runTextSave(model.sessionId, requests, io);
    applySavedEntries(model, out.saved, version);
    return out;
  });
}

/** 仅清除落盘快照对应的侧；另存为仍按引擎回执改指。 */
function applySavedEntries(
  model: TextSessionModel,
  saved: readonly TextSaveEntry[],
  version: { left: number; right: number },
): void {
  for (const e of saved) {
    if (model.editSync.version[e.side] === version[e.side]) model.modifiedSides[e.side] = false;
    if (e.side === 'left') model.leftPath = e.path;
    else model.rightPath = e.path;
  }
  putTextSession(model);
}
