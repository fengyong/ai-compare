import type {
  DirMergeExecuteResult,
  DirMergePlannedOp,
  DirMergeRow,
  DirMergeTarget,
} from '../../protocol/types';
import type { DecisionMap, MergePreviewRow } from './mergeRows';

interface MergeViewState {
  error: string | null;
  rows: DirMergeRow[] | null;
  expanded: ReadonlySet<string>;
  target: DirMergeTarget;
  outputPath: string;
  decisions: DecisionMap;
  phase: 'tree' | 'plan' | 'running' | 'report';
  preview: MergePreviewRow[];
  planOps: DirMergePlannedOp[];
  progress: { done: number; total: number } | null;
  report: DirMergeExecuteResult | null;
}

/** 决策及在途扫描/执行属于会话，不属于当前挂载的 React 视图。 */
class MergeSession {
  released = false;
  scanPromise: Promise<void> | null = null;
  scanGeneration = 0;
  private listeners = new Set<() => void>();
  private state: MergeViewState = {
    error: null,
    rows: null,
    expanded: new Set(),
    target: 'right',
    outputPath: '',
    decisions: {},
    phase: 'tree',
    preview: [],
    planOps: [],
    progress: null,
    report: null,
  };
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
  getSnapshot = (): MergeViewState => this.state;
  field<K extends keyof MergeViewState>(
    key: K,
  ): [
    MergeViewState[K],
    (value: MergeViewState[K] | ((prev: MergeViewState[K]) => MergeViewState[K])) => void,
  ] {
    return [
      this.state[key],
      (value) => {
        if (this.released) return;
        const next = typeof value === 'function' ? value(this.state[key]) : value;
        this.state = { ...this.state, [key]: next };
        for (const listener of this.listeners) listener();
      },
    ];
  }
  release(): void {
    this.released = true;
    this.listeners.clear();
  }
}
const sessions = new Map<string, MergeSession>();
export function getFolderMergeSession(sessionId: string): MergeSession {
  let session = sessions.get(sessionId);
  if (!session) {
    session = new MergeSession();
    sessions.set(sessionId, session);
  }
  return session;
}
export function deleteFolderMergeSession(sessionId: string): void {
  sessions.get(sessionId)?.release();
  sessions.delete(sessionId);
}
