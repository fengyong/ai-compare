import type { TextEditOp, TextEditResult } from '../../protocol/types';
import { fullSideReplayOp } from './editPatch';

/** 编辑 → 引擎重 diff：每个缓存会话一份，卸载视图不会丢队列。 */
export type EditSyncOutcome = 'ok' | 'unsupported' | 'diverged';
export type EditSyncState = {
  queue: TextEditOp[];
  flushing: boolean;
  drain: Promise<EditSyncOutcome> | null;
  io: EditSyncIO | null;
  outcome: EditSyncOutcome;
  /** 入队即递增；保存只能清除自己快照对应的版本。 */
  version: { left: number; right: number };
};

export const newEditSyncState = (): EditSyncState => ({
  queue: [],
  flushing: false,
  drain: null,
  io: null,
  outcome: 'ok',
  version: { left: 0, right: 0 },
});

export type EditSyncIO = {
  /** text/edit；null = 引擎无此能力（只回落渲染，不代表可保存） */
  edit: (edits: TextEditOp[]) => Promise<TextEditResult | null>;
  lines: () => { left: readonly string[]; right: readonly string[] };
  adopt: (res: TextEditResult) => Promise<void>;
  fallback: () => Promise<void>;
  diverged: () => void;
};

/** 与独立文本编辑 queueDocOp 同模式：edit 与 save 排他，失败不阻塞下一次操作。 */
const operations = new WeakMap<EditSyncState, Promise<void>>();
export function queueEditSyncOp<T>(st: EditSyncState, op: () => Promise<T>): Promise<T> {
  const prev = operations.get(st) ?? Promise.resolve();
  const next = prev.then(op, op);
  operations.set(
    st,
    next.then(
      () => undefined,
      () => undefined,
    ),
  );
  return next;
}

/** 入队并等待共同 drain；不能在 queueEditSyncOp 的锁内调用（会自等待）。 */
export function flushEdits(
  st: EditSyncState,
  ops: TextEditOp[],
  io: EditSyncIO,
): Promise<EditSyncOutcome> {
  st.queue.push(...ops);
  for (const op of ops) st.version[op.side]++;
  st.io = io;
  if (!st.drain) {
    st.drain = queueEditSyncOp(st, async () => {
      try {
        // await 续跑前也可能再入队；完成判定与清除 drain 必须在同一个 tick。
        do {
          await drainEditsInLock(st);
        } while (st.queue.length > 0 && st.outcome === 'ok');
        return st.outcome;
      } finally {
        st.drain = null;
      }
    });
  }
  return st.drain;
}

/**
 * 仅在操作锁内消费队列。保存直接调用此函数而不等待 st.drain：后者可能排在
 * 本次保存之后。RPC 失败/行数分叉至多整侧重放一次，失败状态必须保留给保存。
 */
export async function drainEditsInLock(st: EditSyncState): Promise<EditSyncOutcome> {
  const io = st.io;
  if (!io) return st.outcome;
  const replaySides = () => {
    const { left, right } = io.lines();
    st.queue = [fullSideReplayOp('left', left), fullSideReplayOp('right', right)];
  };
  // 上轮丢弃的补丁不能再用增量接续；保存重试也必须先恢复完整内容。
  let resynced = st.outcome !== 'ok';
  if (resynced) replaySides();
  st.flushing = true;
  try {
    while (st.queue.length > 0) {
      const edits = st.queue;
      st.queue = [];
      let res: TextEditResult | null;
      try {
        res = await io.edit(edits);
      } catch {
        if (resynced) {
          st.outcome = 'diverged';
          break;
        }
        resynced = true;
        replaySides();
        continue;
      }
      if (!res) {
        st.outcome = 'unsupported';
        st.queue = [];
        await io.fallback();
        return st.outcome;
      }
      const { left, right } = io.lines();
      if (res.leftLineCount !== left.length || res.rightLineCount !== right.length) {
        if (resynced) {
          st.outcome = 'diverged';
          break;
        }
        resynced = true;
        replaySides();
        continue;
      }
      st.outcome = 'ok';
      // 重挂载后的输入可更新 IO，让最终渲染落到新视图，而不是已卸载的闭包。
      await (st.io ?? io).adopt(res);
    }
    if (st.outcome === 'diverged') {
      st.queue = [];
      io.diverged();
      await io.fallback();
    }
    return st.outcome;
  } catch (err) {
    st.outcome = 'diverged';
    throw err;
  } finally {
    st.flushing = false;
  }
}
