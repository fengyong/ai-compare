import type {
  ContentCompareMethod,
  ContentCompareResult,
  DiffSide,
  DiffSummary,
  DirCompareContentParams,
  DirCompareContentResult,
  DirContentCompareRow,
  DirDelta,
  DirEntryStatus,
  DirExecuteOp,
  DirExecuteResult,
  DirFilterParams,
  DirFilterResult,
  DirMergeCategory,
  DirMergeExecuteParams,
  DirMergeExecuteResult,
  DirMergePlanParams,
  DirMergePlanResult,
  DirMergeRow,
  DirMergeRowState,
  DirMergeScanParams,
  DirMergeScanResult,
  DirMergeScanStats,
  DirOpenParams,
  DirOpenResult,
  DirOperateParams,
  DirOperateResult,
  DirRow,
  DirStats,
  DisplayFilterSpec,
  EntryKind,
  InitializeResult,
  DirMergeDecision,
  DirMergeOpKind,
  DirMergePlannedOp,
  DirMergeTarget,
  NameFilterSpec,
  PlannedOperation,
  Section,
  SectionKind,
  SessionCloseParams,
  ShutdownResult,
  SideInfo,
  SyncPreset,
  TextEditParams,
  TextEditResult,
  TextLinesParams,
  TextLinesResult,
  TextOpenParams,
  TextOpenResult,
  TextSaveEntry,
  TextSaveParams,
  TextSaveResult,
  TextInlineDiffParams,
  TextInlineDiffResult,
  TextSectionsParams,
  TextSectionsResult,
  PictureOpenParams,
  TableOpenParams,
  TableSectionsParams,
  HexOpenParams,
  HexBytesParams,
  LineRange,
  MergeChunkDto,
  MergeChunkOrigin,
  MergeConflictKind,
  MergeConflictRowDto,
  MergeDecideParams,
  MergeDecideResult,
  MergeDecisionDto,
  MergeDecisionKind,
  MergeMarkerStyle,
  MergeOpenParams,
  MergeOpenResult,
  MergeOutputParams,
  MergeOutputResult,
  MergeSaveParams,
  MergeSaveResult,
  MergeSectionsParams,
  MergeSectionsResult,
  ReportGenerateParams,
  ReportGenerateResult,
} from '../protocol/types';
import type { InlineSpanDto } from '../protocol/generated/InlineSpanDto';
import { utf16ToScalar, wordDiff } from '../lib/inlineDiffCore';
import { diffLinesOps, toSections } from '../lib/lineDiffCore';
import { clipboardStore, parseClipSpec } from '../lib/clipboardStore';
import { hashString, mulberry32 } from '../lib/env';
import {
  applyDisplayToRows,
  fileAllowedBySpec,
  SHOW_ALL_DISPLAY_FILTER,
  wildcardMatch,
} from '../views/folder-compare/dirFilters';
import { parentOf } from '../views/folder-compare/dirTree';

/**
 * 内置演示引擎（纯 TypeScript 实现的协议子集）。
 *
 * 用途：
 * - 浏览器 `pnpm dev` 时无需引擎二进制即可体验完整闭环（目录扫描 → 双击 → 文本 diff）；
 * - Tauri 内引擎缺失时的优雅降级（见 ipc/engineProcess.ts）。
 *
 * 边界（重要）：这只影响 UI 开发体验，不参与任何测试断言与 golden 口径——
 * 协议正确性以引擎线（ai-engine）+ 协议录制回放测试为准（docs/04 §4.1 L3）。
 *
 * 方法集与真实 ai-engine 的 P0 子集严格对齐（handlers.rs）：initialize /
 * dir/open（应答后按批推 dir/delta）/ text/open / text/sections /
 * session/close / shutdown；错误码同 error.rs（-32601 方法不存在、411 会话已存在、
 * 410 会话不存在）。mock 扩展（引擎入口开放前的同形先行）：
 * - `text/lines`、`text/inlineDiff`（P3 生成类型，P3 已合入引擎）；
 * - `dir/expand`、`dir/filter`、`dir/operate`（P2 生成类型，真实引擎已开放；
 *   mock 同形实现供浏览器演示树展开/过滤器/同步计划）；
 * - `dir/execute`（P6 提案协议，protocol/types.ts 第 3 节；真实引擎待
 *   协议变更合入，mock 同形实现操作落盘到演示模型）。
 * 能力位 inlineDiff=true、linesRead=true、dirFilters=true、dirOperate=true。
 */

/**
 * mock 目录会话：树行（名称过滤后）+ 显示状态 + 平铺派生。
 * dir/expand/filter/execute 的落盘对象。
 */
interface MockDirSession {
  id: string;
  /** 名称过滤后保留的树形行（hidden/suppressed 为显示标记） */
  treeRows: DirRow[];
  nameFilter: NameFilterSpec | null;
  displayFilter: DisplayFilterSpec;
  suppress: boolean;
  flat: boolean;
  /** 会话判据的内容比较方法（R3-16：dir/compareContent 省略 method 时的缺省） */
  contentMethod: ContentCompareMethod;
  /** 手动内容比较后的行状态覆盖（平铺行 id 与树行不同，故按 id 记） */
  contentOverrides: Map<string, DirEntryStatus>;
}

interface MockTextSession {
  id: string;
  leftLines: string[];
  rightLines: string[];
  sections: Section[];
  summary: DiffSummary;
  /** 会话版本号（text/edit 每次成功 +1；与引擎 TextSessionData.rev 同口径） */
  rev: number;
  /** 两侧当前保存目标（另存为会改指；与引擎 TextSessionData.labels 同口径） */
  leftPath: string;
  rightPath: string;
  /** 未落盘编辑标记（text/edit 置位，text/save 清除） */
  modified: { left: boolean; right: boolean };
  /** A2：打开参数指纹（同参数重复 open 幂等，不同参数 411） */
  openParams: string;
  /** 打开时解析出的编码标签（幂等应答需要原样回传） */
  encoding: string;
  /** A3：两侧末行是否带行尾符（mock 生成的文本总以换行结尾） */
  trailingEol: { left: boolean; right: boolean };
}

/** P8：mock 三路合并会话（扫描行快照 + 计划/执行的落盘对象） */
interface MockMergeSession {
  id: string;
  rows: DirMergeRow[];
  /** target=output 的第三目录（plan 时记入，execute 可省略；与引擎会话态同口径） */
  outputPath?: string;
}

const MAX_BATCH_ROWS = 512;

const TEXT_EXTS = ['c', 'h', 'txt', 'md', 'json', 'ts', 'rs', 'xml', 'yml'];
const BIN_EXTS = ['png', 'so', 'dll', 'bin', 'dat'];

const TOP_DIRS = ['src', 'docs', 'config', 'tests', 'assets', 'scripts'];
const FILE_STEMS = [
  'main',
  'config',
  'utils',
  'handler',
  'service',
  'model',
  'index',
  'app',
  'parser',
  'render',
  'store',
  'types',
  'api',
  'core',
  'helper',
  'view',
];

/** JSON-RPC 错误码（与 ai-protocol error::codes 对齐） */
const CODE = {
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  SESSION_NOT_FOUND: 410,
  SESSION_EXISTS: 411,
  INVALID_ENCODING: 413,
} as const;

export class MockEngine {
  private sink?: (line: string) => void;
  private readonly dirSessions = new Map<string, MockDirSession>();
  private readonly textSessions = new Map<string, MockTextSession>();
  /** 演示用文件存储：text/save 的覆盖/备份语义在 mock 下也可推演 */
  private readonly files = new Map<string, string>();
  private readonly mergeSessions = new Map<string, MockMergeSession>();
  private readonly tableSessions = new Map<
    string,
    {
      seed: number;
      columns: Array<{ name: string; ty: string; left: number | null; right: number | null }>;
      rowCount?: number;
      emptySide?: DiffSide;
    }
  >();
  private readonly hexSessions = new Map<
    string,
    { seed: number; leftSize: number; rightSize: number; emptySide?: DiffSide }
  >();
  private readonly pictureSessions = new Map<
    string,
    { seed: number; width: number; height: number; emptySide?: DiffSide }
  >();
  /** P7：三向文本合并会话（块模板 + 显式决策表 + rev） */
  private readonly merge3Sessions = new Map<string, MockMerge3Session>();
  /** dir/filter 差分基线（会话 id -> 上次发出的行 id 集） */
  private readonly lastIds = new Map<string, string[]>();
  private disposed = false;

  attach(sink: (line: string) => void): void {
    this.sink = sink;
  }

  /** 收到一条来自客户端的 NDJSON 行 */
  receive(line: string): void {
    if (this.disposed) return;
    let msg: { id?: number | string; method?: string; params?: unknown };
    try {
      msg = JSON.parse(line);
    } catch {
      return;
    }
    const { id, method, params } = msg;
    if (!method) return;
    Promise.resolve()
      .then(() => this.dispatch(method, params))
      .then((outcome) => {
        // 与真实引擎一致（handlers.rs Handled）：先应答，再依序发通知
        if (id !== undefined && id !== null) {
          this.emit({ jsonrpc: '2.0', id, result: outcome.result });
        }
        for (const delta of outcome.notifications) {
          this.emit({ jsonrpc: '2.0', method: 'dir/delta', params: delta });
        }
      })
      .catch((err: { code?: number; message?: string }) => {
        if (id !== undefined && id !== null) {
          this.emit({
            jsonrpc: '2.0',
            id,
            error: {
              code: typeof err?.code === 'number' ? err.code : -32000,
              message: err instanceof Error ? err.message : String(err?.message ?? err),
            },
          });
        }
      });
  }

  /** 清理（传输关闭时） */
  dispose(): void {
    this.disposed = true;
  }

  // ------------------------------------------------------------------

  private emit(msg: unknown): void {
    if (this.disposed) return;
    this.sink?.(JSON.stringify(msg));
  }

  private dispatch(
    method: string,
    params: unknown,
  ): { result: unknown; notifications: DirDelta[] } {
    switch (method) {
      case 'initialize':
        return { result: this.initialize(), notifications: [] };
      case 'dir/open':
        return this.dirOpen(params as DirOpenParams);
      case 'dir/expand':
        return this.dirExpand(params as { sessionId: string; path: string; depth: number | null });
      case 'dir/filter':
        return this.dirFilter(params as DirFilterParams);
      case 'dir/operate':
        return { result: this.dirOperate(params as DirOperateParams), notifications: [] };
      case 'dir/compareContent':
        return this.dirCompareContent(params as DirCompareContentParams);
      case 'dir/execute':
        return this.dirExecute(
          params as { sessionId: string; ops: DirExecuteOp[]; dryRun?: boolean | null },
        );
      case 'dir/mergeScan':
        return { result: this.mergeScanP(params as DirMergeScanParams), notifications: [] };
      case 'dir/mergePlan':
        return { result: this.mergePlanP(params as DirMergePlanParams), notifications: [] };
      case 'dir/mergeExecute':
        return { result: this.mergeExecuteP(params as DirMergeExecuteParams), notifications: [] };
      case 'text/open':
        return { result: this.textOpen(params as TextOpenParams), notifications: [] };
      case 'text/sections':
        return { result: this.textSections(params as TextSectionsParams), notifications: [] };
      case 'text/lines':
        return { result: this.textLines(params as TextLinesParams), notifications: [] };
      case 'text/edit':
        return { result: this.textEdit(params as TextEditParams), notifications: [] };
      case 'text/save':
        return { result: this.textSave(params as TextSaveParams), notifications: [] };
      case 'picture/open':
        return { result: this.pictureOpen(params as PictureOpenParams), notifications: [] };
      case 'hex/open':
        return { result: this.hexOpen(params as HexOpenParams), notifications: [] };
      case 'hex/bytes':
        return { result: this.hexBytes(params as HexBytesParams), notifications: [] };
      case 'table/open':
        return { result: this.tableOpen(params as TableOpenParams), notifications: [] };
      case 'table/sections':
        return { result: this.tableSections(params as TableSectionsParams), notifications: [] };
      // P7：三向文本合并四方法（同形演示；与 handlers.rs merge3_* 语义一致）
      case 'text/merge3/open':
        return { result: this.merge3Open(params as MergeOpenParams), notifications: [] };
      case 'text/merge3/sections':
        return { result: this.merge3Sections(params as MergeSectionsParams), notifications: [] };
      case 'text/merge3/decide':
        return { result: this.merge3Decide(params as MergeDecideParams), notifications: [] };
      case 'text/merge3/output':
        return { result: this.merge3Output(params as MergeOutputParams), notifications: [] };
      case 'text/merge3/save':
        return { result: this.merge3Save(params as MergeSaveParams), notifications: [] };
      // P11：报告生成（report/generate；FR-RPT-001/002）
      case 'report/generate':
        return { result: this.reportGenerate(params as ReportGenerateParams), notifications: [] };
      case 'text/inlineDiff':
        return { result: this.textInlineDiff(params as TextInlineDiffParams), notifications: [] };
      case 'session/close':
        return { result: this.sessionClose(params as SessionCloseParams), notifications: [] };
      // R3-22：旧客户端仍可能无条件发 $/cancel；演示引擎如实忽略（无长任务），
      // 不抛 MethodNotFound 以免 .catch 里产生无应答的噪声。
      case '$/cancel':
        return { result: null, notifications: [] };
      case 'shutdown': {
        const result: ShutdownResult = null;
        this.dispose();
        return { result, notifications: [] };
      }
      default:
        throw new MethodNotFound(method);
    }
  }

  // ---------------- 握手 ----------------

  private initialize(): InitializeResult {
    return {
      protocolVersion: '1.0',
      engine: { name: 'mock-engine', version: '0.1.0' },
      capabilities: {
        dirCompare: true,
        textCompare: true,
        // mock 实现了 text/inlineDiff（P3 生成协议同形演示面）
        inlineDiff: true,
        linesRead: true,
        // R3-22：演示引擎没有可取消的长任务，如实声明精确清单为空；
        // 不得沿用真实引擎的清单冒充支持（UI 取消靠视图内本地标记）。
        cancel: true,
        cancelMethods: [],
        sessionCancel: false,
        deltaBatching: true,
        maxDeltaBatchRows: MAX_BATCH_ROWS,
        dirBackgroundScan: false,
        // P6：dir/filter / dir/operate mock 同形实现（演示树展开/过滤器/同步计划）
        dirFilters: true,
        dirOperate: true,
        // P7：text/merge3/* 四方法已同形实现
        threeWayMerge: true,
        // P11：report/generate 已同形实现
        reports: true,
        // R3-18：text/edit 已同形实现（编辑增量重 diff）
        textEdit: true,
        textSave: true,
        // R3-20：text/merge3/save 已同形实现（合并输出落盘）
        mergeSave: true,
        // R3-16：dir/compareContent 已同形实现（三方式 + 五态结果）
        dirCompareContent: true,
        // D2：text/open 省略 right 的单文件编辑会话
        textOpenOne: true,
      },
      license: { proUnlocked: true },
    };
  }

  // ---------------- 目录比较 ----------------

  private dirOpen(p: DirOpenParams): { result: DirOpenResult; notifications: DirDelta[] } {
    if (!p || typeof p.sessionId !== 'string' || p.sessionId === '') {
      throw new InvalidParams('sessionId 不能为空');
    }
    if (this.hasAnySession(p.sessionId)) {
      throw new RpcErr(CODE.SESSION_EXISTS, `会话已存在: ${p.sessionId}`);
    }
    const rows = buildDirModel(p.left, p.right);
    const session: MockDirSession = {
      id: p.sessionId,
      treeRows: rows,
      nameFilter: p.nameFilter ?? null,
      displayFilter: p.displayFilter ?? SHOW_ALL_DISPLAY_FILTER,
      suppress: false,
      flat: p.flat === true,
      contentMethod: p.criteria?.contentMethod ?? 'crc',
      contentOverrides: new Map(),
    };
    applyNameFilter(session);
    refreshDisplayFlags(session);
    this.dirSessions.set(p.sessionId, session);
    this.lastIds.set(
      p.sessionId,
      currentRows(session).map((r) => r.id),
    );
    return {
      result: this.openResultFor(p.sessionId, session),
      notifications: this.deltaBatchesFor(p.sessionId, session),
    };
  }

  /** 应答体（行数与扫描态；P2 语义：mock 全量即时完成） */
  private openResultFor(sessionId: string, session: MockDirSession): DirOpenResult {
    const rows = currentRows(session);
    return {
      sessionId,
      rowCount: rows.length,
      rev: 1,
      scanState: 'completed',
    };
  }

  /** dir/delta 批次（应答后推送；P6 起含过滤后的可见行与标记） */
  private deltaBatchesFor(sessionId: string, session: MockDirSession): DirDelta[] {
    const rows = currentRows(session);
    const stats = computeStats(rows);
    const batchCount = Math.max(1, Math.ceil(rows.length / MAX_BATCH_ROWS));
    const deltas: DirDelta[] = [];
    for (let i = 0; i < batchCount; i++) {
      const upserts = rows.slice(i * MAX_BATCH_ROWS, (i + 1) * MAX_BATCH_ROWS);
      deltas.push({
        sessionId,
        // R3-21：生成类型与 NDJSON 均为 JSON number
        rev: i + 1,
        upserts,
        removals: [],
        stats,
        progress: { scanned: Math.min((i + 1) * MAX_BATCH_ROWS, rows.length), total: rows.length },
        batch: { index: i, hasMore: i + 1 < batchCount },
        scanErrors: [],
      });
    }
    return deltas;
  }

  // ---------------- P6：dir/expand（树展开） ----------------

  /**
   * dir/expand 同形实现：返回直接子项数并重推这些子项（upsert 幂等，
   * UI 缓存按 id 合并）。真实引擎为惰性扫描出口；mock 全量预建后按需补推。
   */
  private dirExpand(p: { sessionId: string; path: string; depth: number | null }): {
    result: unknown;
    notifications: DirDelta[];
  } {
    const s = this.requireDir(p.sessionId);
    const depth = Math.max(1, p.depth ?? 1);
    const direct = s.treeRows.filter((r) => parentOf(r.id) === p.path && !r.hidden);
    const stats = computeStats(currentRows(s));
    const rev = 2;
    // depth>1 时同形补推更深层（mock 全量已在缓存，upsert 幂等无害）
    const all = new Map<string, DirRow>();
    const collect = (parent: string, level: number): void => {
      for (const row of s.treeRows) {
        if (parentOf(row.id) === parent) {
          all.set(row.id, row);
          if (row.kind === 'dir' && level + 1 < depth) collect(row.id, level + 1);
        }
      }
    };
    collect(p.path, 1);
    const upserts = [...all.values()];
    const delta: DirDelta = {
      sessionId: s.id,
      rev,
      upserts,
      removals: [],
      stats,
      progress: { scanned: stats.total, total: stats.total },
      batch: { index: 0, hasMore: false },
      scanErrors: [],
    };
    return {
      result: {
        sessionId: s.id,
        rev,
        newRows: direct.length,
        stats,
        progress: delta.progress,
      },
      notifications: [delta],
    };
  }

  // ---------------- P6：dir/filter（三类过滤器 + 平铺） ----------------

  /**
   * dir/filter 同形实现：名称过滤（重算保留行）/ 显示过滤 + 抑制（仅标记）/
   * 平铺切换（重派生行集），全量重推 delta（removals 携带被移除 id）。
   */
  private dirFilter(p: DirFilterParams): { result: DirFilterResult; notifications: DirDelta[] } {
    const s = this.requireDir(p.sessionId);
    let changed = false;
    if (p.nameFilter) {
      s.nameFilter = p.nameFilter;
      applyNameFilter(s);
      changed = true;
    }
    if (p.displayFilter) {
      s.displayFilter = p.displayFilter;
      changed = true;
    }
    if (p.suppress != null) {
      s.suppress = p.suppress;
      changed = true;
    }
    if (p.flat != null && p.flat !== s.flat) {
      s.flat = p.flat;
      changed = true;
    }
    // mock 无文件系统：强制重扫只能重推当前行集（真实引擎会重新扫描磁盘）
    if (p.rescan) {
      changed = true;
    }
    if (!changed) {
      const rows = currentRows(s);
      return {
        result: {
          sessionId: s.id,
          rev: 3,
          visibleRows: rows.filter((r) => !r.hidden).length,
          hiddenRows: rows.filter((r) => r.hidden).length,
          stats: computeStats(rows),
        },
        notifications: [],
      };
    }
    refreshDisplayFlags(s);
    // 全量切换语义：旧 id 集合与新 id 集合差分（树↔平铺/名称过滤后的行集变化）
    const before = new Set(this.lastIds.get(s.id) ?? []);
    const rows = currentRows(s);
    const after = new Set(rows.map((r) => r.id));
    const removals = [...before].filter((id) => !after.has(id));
    this.lastIds.set(s.id, [...after]);
    const stats = computeStats(rows);
    const delta: DirDelta = {
      sessionId: s.id,
      rev: 4,
      upserts: rows,
      removals,
      stats,
      progress: { scanned: stats.total, total: stats.total },
      batch: { index: 0, hasMore: false },
      scanErrors: [],
    };
    return {
      result: {
        sessionId: s.id,
        rev: 4,
        visibleRows: rows.filter((r) => !r.hidden).length,
        hiddenRows: rows.filter((r) => r.hidden).length,
        stats,
      },
      notifications: [delta],
    };
  }

  // ---------------- P6：dir/operate（同步计划，不执行） ----------------

  /**
   * dir/operate 同形实现（与引擎 sync.rs plan_operations 同口径的 5 预设；
   * FR-DIR-068：hidden 行不进入计划）。
   */
  private dirOperate(p: DirOperateParams): DirOperateResult {
    const s = this.requireDir(p.sessionId);
    const visible = currentRows(s).filter((r) => !r.hidden);
    const plan = mockPlanOperations(visible, p.preset ?? null, p.paths ?? null);
    return { sessionId: s.id, plan, total: plan.length };
  }

  // ---------------- R3-16：dir/compareContent（手动内容比较） ----------------

  /**
   * dir/compareContent 同形演示（FR-DIR-012 三方式 + 五态结果）。
   *
   * 演示模型不持有文件字节，判定口径按元数据近似：size+mtime 全等 = 二进制
   * 相同；规则模式下二进制扩展名的差异记为"重要差异"，文本扩展名按大小是否
   * 相同记为"基于规则相同"/"不重要的差异"（真实引擎读内容按重要性模型分类，
   * 见 ai-dir::verdict）。行状态回写后经 dir/delta 重推，与引擎一致。
   */
  private dirCompareContent(p: DirCompareContentParams): {
    result: DirCompareContentResult;
    notifications: DirDelta[];
  } {
    const s = this.requireDir(p.sessionId);
    const method: ContentCompareMethod = p.method ?? s.contentMethod;
    const rows = currentRows(s);
    const wanted = p.ids.length > 0 ? new Set(p.ids) : null;
    const targets = rows.filter(
      (r) =>
        r.kind === 'file' &&
        // R3-21：侧元数据为可选字段（缺键 = 该侧不存在），null/undefined 都要排除
        r.left != null &&
        r.right != null &&
        (wanted === null || wanted.has(r.id)),
    );
    const results: DirContentCompareRow[] = targets.map((row) => {
      const l = row.left!;
      const r = row.right!;
      const metaSame = l.size === r.size && l.mtimeMs === r.mtimeMs;
      let result: ContentCompareResult;
      if (method !== 'rulesBased') {
        result = metaSame ? 'binarySame' : 'binaryDiff';
      } else if (metaSame) {
        result = 'binarySame';
      } else {
        const ext = row.name.split('.').pop()?.toLowerCase() ?? '';
        // 演示无字节：文本扩展名 + 大小相同（仅时间戳不同）近似"规则判同"，
        // 大小不同近似"仅不重要差异"，二进制扩展名一律"重要差异"
        result = !TEXT_EXTS.includes(ext)
          ? 'importantDiff'
          : l.size === r.size
            ? 'rulesSame'
            : 'unimportantDiff';
      }
      const status: DirEntryStatus =
        result === 'binarySame' || result === 'rulesSame'
          ? 'same'
          : result === 'unimportantDiff'
            ? 'similar'
            : 'contentDiff';
      s.contentOverrides.set(row.id, status);
      const tree = s.treeRows.find((t) => t.id === row.id);
      if (tree) tree.status = status;
      return { id: row.id, result, status };
    });
    const stats = computeStats(currentRows(s));
    return { result: { results, stats }, notifications: this.deltaBatchesFor(s.id, s) };
  }

  // ---------------- P6 提案：dir/execute（操作执行，同形模拟） ----------------

  /**
   * dir/execute 同形模拟（提案协议见 protocol/types.ts 第 3 节）：
   * 把操作落盘到演示模型（copy→对侧补齐/move→删源/delete→移除侧/
   * rename→改 id 与 name（含子树前缀）/touch→对时/mkdir→新目录行），
   * 差异经 dir/delta 回推；dryRun 只校验不落盘。护栏与真实执行层同形：
   * 空/越界路径拒绝、源缺失失败、逐项收集部分成功。
   */
  private dirExecute(p: { sessionId: string; ops: DirExecuteOp[]; dryRun?: boolean | null }): {
    result: DirExecuteResult;
    notifications: DirDelta[];
  } {
    const s = this.requireDir(p.sessionId);
    const dryRun = p.dryRun === true;
    const succeeded: DirExecuteResult['succeeded'] = [];
    const failed: DirExecuteResult['failed'] = [];
    const skipped: DirExecuteResult['skipped'] = [];
    const before = new Map(s.treeRows.map((r) => [r.id, r] as const));
    const touched = new Set<string>();
    const removed = new Set<string>();

    for (const op of p.ops ?? []) {
      const guard = sanitizeOpPath(op);
      if (guard) {
        failed.push({ op, status: 'failed', detail: guard });
        continue;
      }
      const row = before.get(op.path);
      try {
        switch (op.kind) {
          case 'copy':
          case 'move': {
            if (!row || !row[op.side]) {
              failed.push({ op, status: 'failed', detail: `源不存在（${op.side}）: ${op.path}` });
              break;
            }
            const targetSide = op.targetSide ?? (op.side === 'left' ? 'right' : 'left');
            // R3-03：手动对齐左右异名时目标 rel 不同于源 rel —— 写到目标行，
            // 而不是把内容补到源行的目标侧（否则演示模型会"复制错文件"）。
            const targetRel = op.targetPath ?? op.path;
            const targetRow = targetRel === op.path ? row : (before.get(targetRel) ?? row);
            if (targetRow === row) {
              applyCopyToRow(row, targetSide);
            } else {
              const src = row[op.side]!;
              targetRow[targetSide] = { ...src };
              recomputeRowStatus(targetRow);
              touched.add(targetRow.id);
            }
            if (op.kind === 'move') {
              row[op.side] = undefined;
              recomputeRowStatus(row);
              if (!row.left && !row.right) removed.add(row.id);
            }
            touched.add(row.id);
            succeeded.push({ op, status: 'succeeded' });
            break;
          }
          case 'delete': {
            if (!row || !row[op.side]) {
              failed.push({ op, status: 'failed', detail: `目标不存在（${op.side}）: ${op.path}` });
              break;
            }
            row[op.side] = undefined;
            recomputeRowStatus(row);
            if (!row.left && !row.right) {
              removed.add(row.id);
            } else {
              touched.add(row.id);
            }
            succeeded.push({ op, status: 'succeeded' });
            break;
          }
          case 'rename': {
            if (!row) {
              failed.push({ op, status: 'failed', detail: `源不存在（${op.side}）: ${op.path}` });
              break;
            }
            if (
              !op.newName ||
              op.newName.includes('/') ||
              op.newName === '.' ||
              op.newName === '..'
            ) {
              failed.push({ op, status: 'failed', detail: `新名称非法: ${op.newName ?? ''}` });
              break;
            }
            if (
              before.has(`${parentOf(op.path)}/${op.newName}`) &&
              parentOf(op.path) + '/' + op.newName !== op.path
            ) {
              failed.push({ op, status: 'failed', detail: `目标名已存在: ${op.newName}` });
              break;
            }
            const newId = parentOf(op.path) ? `${parentOf(op.path)}/${op.newName}` : op.newName!;
            // 子树前缀重写
            for (const other of s.treeRows) {
              if (other.id === op.path) continue;
              if (other.id.startsWith(`${op.path}/`)) {
                other.id = newId + other.id.slice(op.path.length);
                syncSidePaths(other);
                touched.add(other.id);
              }
            }
            row.id = newId;
            row.name = op.newName;
            syncSidePaths(row);
            touched.add(row.id);
            succeeded.push({ op, status: 'succeeded' });
            break;
          }
          case 'touch': {
            if (!row || !row[op.side]) {
              failed.push({ op, status: 'failed', detail: `目标不存在（${op.side}）: ${op.path}` });
              break;
            }
            const otherSide = op.side === 'left' ? 'right' : 'left';
            const mtime =
              op.mtimeMs && op.mtimeMs > 0
                ? op.mtimeMs
                : (row[otherSide]?.mtimeMs ?? row[op.side]!.mtimeMs);
            row[op.side]!.mtimeMs = mtime;
            recomputeRowStatus(row);
            touched.add(row.id);
            succeeded.push({ op, status: 'succeeded' });
            break;
          }
          case 'mkdir': {
            if (row) {
              failed.push({ op, status: 'failed', detail: `目标已存在（${op.side}）: ${op.path}` });
              break;
            }
            const created: DirRow = {
              id: op.path,
              name: op.path.split('/').pop() ?? op.path,
              kind: 'dir',
              left: op.side === 'left' ? mockSideInfo() : undefined,
              right: op.side === 'right' ? mockSideInfo() : undefined,
              status: op.side === 'left' ? 'leftOnly' : 'rightOnly',
              hasChildren: false,
              hidden: false,
              suppressed: false,
              leftPath: op.side === 'left' ? op.path : undefined,
              rightPath: op.side === 'right' ? op.path : undefined,
            };
            s.treeRows.push(created);
            touched.add(created.id);
            succeeded.push({ op, status: 'succeeded' });
            break;
          }
        }
      } catch (err) {
        failed.push({
          op,
          status: 'failed',
          detail: err instanceof Error ? err.message : String(err),
        });
      }
    }

    if (!dryRun && (touched.size > 0 || removed.size > 0)) {
      s.treeRows = s.treeRows.filter((r) => !removed.has(r.id));
      refreshDisplayFlags(s);
    }
    const rows = currentRows(s);
    const stats = computeStats(rows);
    let notifications: DirDelta[] = [];
    if (!dryRun && (touched.size > 0 || removed.size > 0)) {
      const upserts = rows.filter((r) => touched.has(r.id));
      notifications = [
        {
          sessionId: s.id,
          rev: 5,
          upserts,
          removals: [...removed],
          stats,
          progress: { scanned: stats.total, total: stats.total },
          batch: { index: 0, hasMore: false },
          scanErrors: [],
        },
      ];
    }
    return {
      result: {
        sessionId: s.id,
        total: (p.ops ?? []).length,
        succeeded: dryRun
          ? succeeded.map((r) => ({ ...r, detail: `DRY: ${r.op.kind} ${r.op.path}` }))
          : succeeded,
        failed,
        skipped,
        dryRun,
        cancelled: false,
      },
      notifications,
    };
  }

  // ---------------- P8：dir/mergeScan / mergePlan / mergeExecute（同形模拟） ----------------

  /**
   * dir/mergeScan 同形实现：确定性生成 base/left/right 三树演示模型并做
   * 三方分类（与引擎 merge3way::scan_merge 的分类语义同口径：三方同 /
   * 单侧改 / 两侧同改 / 冲突 / 删除跟随 / 孤立）。
   */
  private mergeScanP(p: DirMergeScanParams): DirMergeScanResult {
    if (!p || typeof p.sessionId !== 'string' || p.sessionId === '') {
      throw new InvalidParams('sessionId 不能为空');
    }
    if (this.dirSessions.has(p.sessionId)) {
      throw new RpcErr(CODE.SESSION_EXISTS, `会话已存在: ${p.sessionId}`);
    }
    // 重扫描幂等（同 dir/expand upsert 语义）：刷新/StrictMode 双调用安全
    const rows = buildMergeModel(p.base, p.left, p.right);
    this.mergeSessions.set(p.sessionId, { id: p.sessionId, rows });
    return { sessionId: p.sessionId, rows, stats: mergeScanStats(rows) };
  }

  /** dir/mergePlan 同形实现：与引擎 plan_merge 同口径（决策继承 + 默认决策表） */
  private mergePlanP(p: DirMergePlanParams): DirMergePlanResult {
    const m = this.requireMerge(p.sessionId);
    if (p.outputPath !== undefined) m.outputPath = p.outputPath;
    if (p.target === 'output' && !m.outputPath) {
      throw new InvalidParams('target=output 需要提供 outputPath（第三输出目录）');
    }
    const ops = mockMergePlan(m.rows, p.target, p.decisions ?? {});
    const stats = { total: ops.length, copied: 0, deleted: 0, touched: 0, skipped: 0, failed: 0 };
    for (const op of ops) {
      if (op.kind === 'takeLeft' || op.kind === 'takeRight') stats.copied++;
      else if (op.kind === 'deleteTarget') stats.deleted++;
      else stats.skipped++;
    }
    return { sessionId: m.id, target: p.target, ops, stats };
  }

  /** dir/mergeExecute 同形模拟：对演示模型落盘（覆盖目标侧信息/删除），逐项收集结果 */
  private mergeExecuteP(p: DirMergeExecuteParams): DirMergeExecuteResult {
    const m = this.requireMerge(p.sessionId);
    if (p.outputPath !== undefined) m.outputPath = p.outputPath;
    if (p.target === 'output' && !m.outputPath) {
      throw new InvalidParams('target=output 需要提供 outputPath（第三输出目录）');
    }
    const byPath = new Map(m.rows.map((r) => [r.relPath, r]));
    const details: DirMergeExecuteResult['details'] = [];
    let copied = 0;
    let deleted = 0;
    let skipped = 0;
    let failed = 0;
    for (const op of p.ops ?? []) {
      const row = byPath.get(op.path);
      if (!row) {
        failed++;
        details.push({
          kind: op.kind,
          path: op.path,
          reason: op.reason,
          status: 'failed',
          detail: '路径不存在于合并模型',
        });
        continue;
      }
      if (op.kind === 'keep') {
        skipped++;
        details.push({ kind: op.kind, path: op.path, reason: op.reason, status: 'planned' });
        continue;
      }
      const targetSide: 'left' | 'right' = p.target === 'right' ? 'right' : 'left';
      const guard = sanitizeOpPath({
        kind: op.kind === 'deleteTarget' ? 'delete' : 'copy',
        path: op.path,
        side: targetSide,
      });
      if (guard) {
        failed++;
        details.push({
          kind: op.kind,
          path: op.path,
          reason: op.reason,
          status: 'failed',
          detail: guard,
        });
        continue;
      }
      if (op.kind === 'deleteTarget') {
        if (p.target === 'output') {
          deleted++;
          details.push({ kind: op.kind, path: op.path, reason: op.reason, status: 'deleted' });
          continue;
        }
        if (!row[targetSide]) {
          skipped++;
          details.push({
            kind: op.kind,
            path: op.path,
            reason: op.reason,
            status: 'skipped',
            detail: '目标侧不存在',
          });
          continue;
        }
        row[targetSide] = null;
        recomputeMergeRow(row);
        deleted++;
        details.push({ kind: op.kind, path: op.path, reason: op.reason, status: 'deleted' });
        continue;
      }
      // takeLeft / takeRight：目标侧被对应源覆盖（output 目标落第三目录，演示模型不持有）
      if (p.target === 'output') {
        copied++;
        details.push({
          kind: op.kind,
          path: op.path,
          reason: op.reason,
          status: 'copied',
          detail: '输出目录（演示模型不持有）',
        });
        continue;
      }
      const sourceSide: 'left' | 'right' = op.kind === 'takeLeft' ? 'left' : 'right';
      const src = row[sourceSide];
      if (!src) {
        failed++;
        details.push({
          kind: op.kind,
          path: op.path,
          reason: op.reason,
          status: 'failed',
          detail: `源侧不存在（${sourceSide}）`,
        });
        continue;
      }
      row[targetSide] = { ...src };
      recomputeMergeRow(row);
      copied++;
      details.push({ kind: op.kind, path: op.path, reason: op.reason, status: 'copied' });
    }
    const log: string[] = [
      `合并目标：${p.target === 'left' ? '左侧' : p.target === 'right' ? '右侧' : '输出文件夹'}`,
      `合并完成：${(p.ops ?? []).length} 项 — 复制 ${copied} / 删除 ${deleted} / 跳过 ${skipped} / 失败 ${failed}`,
    ];
    for (const d of details) {
      if (d.status === 'failed') log.push(`失败 ${d.path}: ${d.kind} — ${d.detail ?? ''}`);
    }
    return {
      sessionId: m.id,
      target: p.target,
      total: (p.ops ?? []).length,
      copied,
      deleted,
      touched: 0,
      skipped,
      failed,
      cancelled: false,
      details,
      log,
    };
  }

  private requireMerge(id: string): MockMergeSession {
    const m = this.mergeSessions.get(id);
    if (!m) {
      throw new RpcErr(CODE.SESSION_NOT_FOUND, `会话不存在: ${id}`);
    }
    return m;
  }

  // ---------------- 文本比较 ----------------

  private textOpen(p: TextOpenParams): TextOpenResult {
    if (!p || typeof p.sessionId !== 'string' || p.sessionId === '') {
      throw new InvalidParams('sessionId 不能为空');
    }
    // A2：同句柄重复 open 的契约与真实引擎同形——
    // 参数完全一致 → 幂等（按会话当前状态应答，不重读、不复位 rev、不丢编辑）；
    // 参数不同 → 411（绝不静默覆盖可能有未保存编辑的会话）。
    const openParams = JSON.stringify({
      left: p.left ?? null,
      right: p.right ?? null,
      emptySide: p.emptySide ?? null,
      encoding: p.encoding ?? null,
      rules: p.rules ?? null,
      options: p.options ?? null,
      importance: p.importance ?? null,
      manual: p.manual ?? null,
    });
    const live = this.textSessions.get(p.sessionId);
    if (live) {
      if (live.openParams === openParams) {
        return {
          sessionId: live.id,
          leftLineCount: live.leftLines.length,
          rightLineCount: live.rightLines.length,
          sectionCount: live.sections.length,
          summary: live.summary,
          leftEncoding: live.encoding,
          rightEncoding: live.rightPath === '' ? '' : live.encoding,
          leftTrailingEol: live.trailingEol.left,
          rightTrailingEol: live.rightPath === '' ? null : live.trailingEol.right,
        };
      }
      throw new RpcErr(
        CODE.SESSION_EXISTS,
        `会话已存在且打开参数不同: ${p.sessionId}（请先 session/close 再重开）`,
      );
    }
    if (this.hasAnySession(p.sessionId)) {
      throw new RpcErr(CODE.SESSION_EXISTS, `会话已存在: ${p.sessionId}`);
    }
    const encoding = resolveMockEncoding(p.encoding);
    // D2：省略 right = 单文件编辑会话（不建右表、不跑 diff）
    const single = p.right === undefined;
    const seed = baseName(p.left ?? '') || baseName(p.right ?? '') || 'file';
    // 队列 4：clipboard://N 规格（FR-CLIP-004）在 mock 下直接取剪贴板历史文本，
    // 使浏览器 dev 的演示数据与真实剪贴板内容一致（Tauri 侧已物化为临时文件）。
    const leftSpec = parseClipSpec(p.left ?? '');
    const rightSpec = parseClipSpec(p.right ?? '');
    const gen: { leftLines: string[]; rightLines: string[]; sections: Section[] } =
      leftSpec !== null || rightSpec !== null
        ? genTextPairFromClipboard(
            leftSpec !== null ? (clipboardStore.getText(leftSpec) ?? '') : '',
            rightSpec !== null ? (clipboardStore.getText(rightSpec) ?? '') : '',
          )
        : genTextPair(seed);
    if (p.emptySide === 'left') gen.leftLines = [];
    if (p.emptySide === 'right') gen.rightLines = [];
    if (p.emptySide) {
      gen.sections = toSections(diffLinesOps(gen.leftLines, gen.rightLines));
    }
    const effective = single
      ? { leftLines: gen.leftLines, rightLines: [] as string[], sections: [] as Section[] }
      : gen;
    const summary = summarize(effective.sections);
    this.textSessions.set(p.sessionId, {
      id: p.sessionId,
      leftLines: effective.leftLines,
      rightLines: effective.rightLines,
      sections: effective.sections,
      summary,
      rev: 0,
      leftPath: p.left ?? '',
      rightPath: p.right ?? '',
      modified: { left: false, right: false },
      openParams,
      encoding,
      // mock 落盘序列化总以换行结尾（见 mockTextOf）→ 非空即 true
      trailingEol: { left: effective.leftLines.length > 0, right: true },
    });
    if (p.left) this.files.set(p.left, mockTextOf(effective.leftLines));
    if (p.right) this.files.set(p.right, mockTextOf(effective.rightLines));
    return {
      sessionId: p.sessionId,
      leftLineCount: effective.leftLines.length,
      rightLineCount: effective.rightLines.length,
      sectionCount: effective.sections.length,
      summary,
      leftEncoding: encoding,
      rightEncoding: single ? '' : encoding,
      leftTrailingEol: effective.leftLines.length > 0,
      rightTrailingEol: single
        ? null
        : p.emptySide === 'right'
          ? false
          : effective.rightLines.length === 0
            ? null
            : true,
    };
  }

  private textSections(p: TextSectionsParams): TextSectionsResult {
    const s = this.requireText(p.sessionId);
    const total = s.sections.length;
    const start = Math.max(0, Math.min(p.offset, total));
    const end = Math.min(start + Math.max(0, p.count), total);
    return {
      sessionId: s.id,
      offset: start,
      total,
      hasMore: end < total,
      sections: s.sections.slice(start, end),
    };
  }

  /**
   * text/edit 同形实现（R3-18）：按序应用行区间补丁 -> 重 diff -> 应答权威 sections。
   * 与引擎 handlers.rs::text_edit 同口径：先整批校验区间（原子语义），
   * 任一越界则整批不落会话；end 省略 = 到该侧末尾（整侧重放）。
   */
  private textEdit(p: TextEditParams): TextEditResult {
    const s = this.requireText(p.sessionId);
    // A3：只有 EOF 标记变化（空 edits）也是合法编辑
    if (
      (!Array.isArray(p.edits) || p.edits.length === 0) &&
      p.leftTrailingEol == null &&
      p.rightTrailingEol == null
    ) {
      throw new InvalidParams('edits 不能为空');
    }
    const lens: Record<'left' | 'right', number> = {
      left: s.leftLines.length,
      right: s.rightLines.length,
    };
    const spans: Array<{ side: 'left' | 'right'; start: number; end: number; lines: string[] }> =
      [];
    for (const op of p.edits) {
      if (op.side !== 'left' && op.side !== 'right') {
        throw new InvalidParams(`非法 side: ${String(op.side)}`);
      }
      const cur = lens[op.side];
      const start = op.start;
      const end = op.end ?? cur;
      if (!Number.isInteger(start) || start < 0 || start > end || end > cur) {
        throw new InvalidParams(
          `编辑区间越界: side=${op.side} start=${start} end=${end} 当前行数=${cur}`,
        );
      }
      // 与引擎 LineTable::from_text 同口径：结尾换行不产生空行；空串 = 零行
      const parts = op.text === '' ? [] : op.text.split('\n');
      if (parts.length > 1 && parts[parts.length - 1] === '') parts.pop();
      lens[op.side] = cur - (end - start) + parts.length;
      spans.push({ side: op.side, start, end, lines: parts });
    }
    for (const sp of spans) {
      const arr = sp.side === 'left' ? s.leftLines : s.rightLines;
      arr.splice(sp.start, sp.end - sp.start, ...sp.lines);
      s.modified[sp.side] = true;
    }
    // A3：EOF 标记（只有真的变化才置 dirty，与引擎同口径）
    if (p.leftTrailingEol != null && s.trailingEol.left !== p.leftTrailingEol) {
      if (p.leftTrailingEol && s.leftLines.length === 0) {
        throw new InvalidParams('左侧没有行（空文件），无法设置末行行尾符');
      }
      s.trailingEol.left = p.leftTrailingEol;
      s.modified.left = true;
    }
    if (p.rightTrailingEol != null && s.trailingEol.right !== p.rightTrailingEol) {
      if (p.rightTrailingEol && s.rightLines.length === 0) {
        throw new InvalidParams('右侧没有行（空文件），无法设置末行行尾符');
      }
      s.trailingEol.right = p.rightTrailingEol;
      s.modified.right = true;
    }
    s.sections = toSections(diffLinesOps(s.leftLines, s.rightLines));
    s.summary = summarize(s.sections);
    s.rev += 1;
    return {
      sessionId: s.id,
      rev: s.rev,
      leftLineCount: s.leftLines.length,
      rightLineCount: s.rightLines.length,
      sectionCount: s.sections.length,
      summary: s.summary,
      sections: s.sections,
    };
  }

  /**
   * text/save 同形实现（R3-04）：both 只写被编辑过的侧、显式侧无条件写；
   * 备份缺省开启（目标存在才产生 `.bak`）；另存为改指该侧保存目标。
   * 与引擎的口径差异：mock 无行尾/BOM 信息，一律按 LF + 末尾换行序列化。
   */
  private textSave(p: TextSaveParams): TextSaveResult {
    const s = this.requireText(p.sessionId);
    const side = p.side ?? 'both';
    const sel: [boolean, boolean] =
      side === 'left'
        ? [true, false]
        : side === 'right'
          ? [false, true]
          : [s.modified.left, s.modified.right];
    const backup = p.backup !== false;
    const saved: TextSaveEntry[] = [];
    for (const [i, sd] of (['left', 'right'] as const).entries()) {
      if (!sel[i]) continue;
      const target =
        (sd === 'left' ? p.leftPath : p.rightPath) ?? (sd === 'left' ? s.leftPath : s.rightPath);
      const lines = sd === 'left' ? s.leftLines : s.rightLines;
      const text = mockTextOf(lines);
      let backupPath: string | undefined;
      if (backup) {
        const orig = this.files.get(target);
        if (orig !== undefined) {
          backupPath = `${target}.bak`;
          this.files.set(backupPath, orig);
        }
      }
      this.files.set(target, text);
      saved.push({
        side: sd,
        path: target,
        bytes: text.length,
        lineCount: lines.length,
        ...(backupPath === undefined ? {} : { backupPath }),
      });
      s.modified[sd] = false;
      if (sd === 'left' && p.leftPath !== undefined) s.leftPath = target;
      if (sd === 'right' && p.rightPath !== undefined) s.rightPath = target;
    }
    return {
      sessionId: s.id,
      saved,
      rev: s.rev,
      leftModified: s.modified.left,
      rightModified: s.modified.right,
    };
  }

  /** mock 扩展（引擎 P1 开放）：行内容分页 */
  private textLines(p: TextLinesParams): TextLinesResult {
    const s = this.requireText(p.sessionId);
    const all = p.side === 'left' ? s.leftLines : s.rightLines;
    const start = Math.max(0, Math.min(p.start, all.length));
    const end = Math.min(start + Math.max(0, p.count), all.length);
    return { side: p.side, start, lines: all.slice(start, end), done: end >= all.length };
  }

  /**
   * text/inlineDiff（P3 生成协议同形实现）：按 section 懒计算行内差异。
   * 复用客户端 wordDiff 词级 LCS，产出 InlineSpanDto（绝对行号 + 成对区间）；
   * 超长行（>1000 字符，与引擎 DEFAULT_INLINE_MAX_LINE_CHARS 对齐）返回
   * spans 空 + truncated=true（Partial 状态语义）。
   */
  private textInlineDiff(p: TextInlineDiffParams): TextInlineDiffResult {
    const s = this.requireText(p.sessionId);
    const section = s.sections.find((sec) => sec.id === p.sectionId);
    if (!section || !section.left || !section.right) {
      throw new InvalidParams(`section 不存在或非双侧替换段: ${p.sectionId}`);
    }
    const lineCount = Math.min(
      section.left.end - section.left.start,
      section.right.end - section.right.start,
    );
    const lines = [];
    let anyTruncated = false;
    for (let k = 0; k < lineCount; k++) {
      const li = section.left.start + k;
      const ri = section.right.start + k;
      const l = s.leftLines[li] ?? '';
      const r = s.rightLines[ri] ?? '';
      if (l.length > 1000 || r.length > 1000) {
        lines.push({ leftLine: li, rightLine: ri, spans: [], truncated: true });
        anyTruncated = true;
        continue;
      }
      const pairs = wordDiff(l, r);
      const spans: InlineSpanDto[] = [];
      for (const pair of pairs) {
        if (pair.equal) continue;
        // wordDiff 产出 UTF-16 索引；协议 CharRange 是 Unicode scalar
        // （与真实引擎同口径），消费端统一按 scalar→UTF-16 换算
        const left = pair.left
          ? { start: utf16ToScalar(l, pair.left.start), end: utf16ToScalar(l, pair.left.end) }
          : null;
        const right = pair.right
          ? { start: utf16ToScalar(r, pair.right.start), end: utf16ToScalar(r, pair.right.end) }
          : null;
        spans.push({
          left,
          right,
          kind: pair.left && pair.right ? 'replace' : pair.right ? 'insert' : 'delete',
        });
      }
      lines.push({ leftLine: li, rightLine: ri, spans, truncated: false });
    }
    return {
      sessionId: s.id,
      sectionId: p.sectionId,
      kind: section.kind,
      state: anyTruncated ? 'partial' : 'full',
      lines,
    };
  }

  /** P14：图片比较演示（确定性伪随机差异块；不产真实像素——浏览器演示走视图 canvas 合成图） */
  private pictureOpen(p: PictureOpenParams): {
    sessionId: string;
    width: number;
    height: number;
    leftWidth: number;
    leftHeight: number;
    rightWidth: number;
    rightHeight: number;
    diffPixels: number;
    totalPixels: number;
    similarityPct: number;
    blocks: Array<{ x: number; y: number; w: number; h: number; diffRatio: number }>;
    truncated: boolean;
  } {
    if (!p || typeof p.sessionId !== 'string' || p.sessionId === '') {
      throw new InvalidParams('sessionId 不能为空');
    }
    if (this.hasAnySession(p.sessionId)) {
      throw new RpcErr(CODE.SESSION_EXISTS, `会话已存在: ${p.sessionId}`);
    }
    const seed = (p.left ?? '').length + (p.right ?? '').length;
    const w = 512 + (seed % 3) * 128;
    const h = 384 + (seed % 2) * 64;
    this.pictureSessions.set(p.sessionId, {
      seed,
      width: w,
      height: h,
      emptySide: p.emptySide,
    });
    const block = p.options?.block ?? 32;
    const tolerance = p.options?.tolerance ?? 8;
    const bx = Math.ceil(w / block);
    const by = Math.ceil(h / block);
    const blocks: Array<{ x: number; y: number; w: number; h: number; diffRatio: number }> = [];
    let diffPixels = 0;
    let rnd = (seed * 2654435761) % 4294967296 || 1;
    for (let iy = 0; iy < by; iy++) {
      for (let ix = 0; ix < bx; ix++) {
        rnd = (rnd * 1103515245 + 12345) % 2147483648;
        if (p.emptySide || rnd % 10 < 2) {
          const ratio = p.emptySide ? 1 : 0.1 + (rnd % 100) / 250; // 空侧全差异
          const bw = Math.min(block, w - ix * block);
          const bh = Math.min(block, h - iy * block);
          const cnt = Math.round(ratio * bw * bh);
          diffPixels += cnt;
          blocks.push({ x: ix * block, y: iy * block, w: bw, h: bh, diffRatio: ratio });
        }
      }
    }
    const total = w * h;
    return {
      sessionId: p.sessionId,
      width: w,
      height: h,
      leftWidth: p.emptySide === 'left' ? 0 : w,
      leftHeight: p.emptySide === 'left' ? 0 : h,
      rightWidth: p.emptySide === 'right' ? 0 : w,
      rightHeight: p.emptySide === 'right' ? 0 : h,
      diffPixels,
      totalPixels: total,
      similarityPct: Math.round((1 - diffPixels / total) * 10000) / 100,
      blocks,
      truncated: false,
    };
    void tolerance;
  }

  /** P14：表格比较演示（确定性 CSV 演示数据；与引擎 table/open|sections 同形） */
  private tableOpen(p: TableOpenParams): {
    sessionId: string;
    rowCount: number;
    leftRowCount: number;
    rightRowCount: number;
    columns: Array<{ name: string; ty: string; left: number | null; right: number | null }>;
    summary: {
      sameRows: number;
      changedRows: number;
      addedRows: number;
      removedRows: number;
      unimportantRows: number;
    };
  } {
    if (!p || typeof p.sessionId !== 'string' || p.sessionId === '') {
      throw new InvalidParams('sessionId 不能为空');
    }
    if (this.hasAnySession(p.sessionId)) {
      throw new RpcErr(CODE.SESSION_EXISTS, `会话已存在: ${p.sessionId}`);
    }
    const seed = (p.left ?? '').length + (p.right ?? '').length;
    const columns = [
      {
        name: 'ID',
        ty: 'number',
        left: p.emptySide === 'left' ? null : 0,
        right: p.emptySide === 'right' ? null : 0,
      },
      {
        name: '名称',
        ty: 'text',
        left: p.emptySide === 'left' ? null : 1,
        right: p.emptySide === 'right' ? null : 1,
      },
      {
        name: '数量',
        ty: 'number',
        left: p.emptySide === 'left' ? null : 2,
        right: p.emptySide === 'right' ? null : 2,
      },
    ];
    const baseRowCount = 40 + (seed % 5) * 8;
    const leftRowCount = p.emptySide === 'left' ? 0 : baseRowCount;
    const rightRowCount = p.emptySide === 'right' ? 0 : baseRowCount + (seed % 3);
    const rowCount = p.emptySide ? Math.max(leftRowCount, rightRowCount) : baseRowCount;
    this.tableSessions.set(p.sessionId, {
      seed,
      columns,
      rowCount,
      emptySide: p.emptySide,
    });
    const summary = p.emptySide
      ? {
          sameRows: 0,
          changedRows: 0,
          addedRows: p.emptySide === 'left' ? rowCount : 0,
          removedRows: p.emptySide === 'right' ? rowCount : 0,
          unimportantRows: 0,
        }
      : {
          sameRows: Math.floor(rowCount * 0.6),
          changedRows: Math.floor(rowCount * 0.15),
          addedRows: Math.floor(rowCount * 0.1),
          removedRows: Math.floor(rowCount * 0.1),
          unimportantRows: Math.floor(rowCount * 0.05),
        };
    return {
      sessionId: p.sessionId,
      rowCount,
      leftRowCount,
      rightRowCount,
      columns: this.tableOpenColumns(p.sessionId),
      summary,
    };
  }

  private tableOpenColumns(
    sessionId: string,
  ): Array<{ name: string; ty: string; left: number | null; right: number | null }> {
    return (
      this.tableSessions.get(sessionId)?.columns ?? [
        { name: 'ID', ty: 'number', left: 0, right: 0 },
        { name: '名称', ty: 'text', left: 1, right: 1 },
        { name: '数量', ty: 'number', left: 2, right: 2 },
      ]
    );
  }

  private tableSections(p: TableSectionsParams): {
    sessionId: string;
    offset: number;
    rowCount: number;
    hasMore: boolean;
    rows: Array<{
      kind: string;
      left: number | null;
      right: number | null;
      important: boolean;
      cells: Array<{ left: string | null; right: string | null; status: string }>;
    }>;
  } {
    const meta = this.tableSessions.get(p.sessionId);
    if (!meta) {
      throw new RpcErr(CODE.SESSION_NOT_FOUND, `会话不存在: ${p.sessionId}`);
    }
    const seed = meta.seed;
    const rowCount = meta.rowCount ?? 40;
    let rnd = (seed * 40503) % 2147483648 || 1;
    const rows: Array<{
      kind: string;
      left: number | null;
      right: number | null;
      important: boolean;
      cells: Array<{ left: string | null; right: string | null; status: string }>;
    }> = [];
    const start = Math.max(0, Math.min(p.offset, rowCount));
    const end = Math.min(start + Math.max(0, p.count), rowCount);
    for (let i = start; i < end; i++) {
      rnd = (rnd * 1103515245 + 12345) % 2147483648;
      const bucket = rnd % 10;
      const kind = bucket < 6 ? 'same' : bucket < 8 ? 'changed' : bucket < 9 ? 'added' : 'removed';
      const id = String(i + 1);
      const name = `项目-${i + 1}`;
      const qtyL = String(10 + ((rnd >> 3) % 90));
      const qtyR = String(10 + ((rnd >> 5) % 90));
      if (meta.emptySide) {
        const kind = meta.emptySide === 'left' ? 'added' : 'removed';
        const status = meta.emptySide === 'left' ? 'rightOnly' : 'leftOnly';
        const missingLeft = meta.emptySide === 'left';
        rows.push({
          kind,
          left: missingLeft ? null : i,
          right: missingLeft ? i : null,
          important: true,
          cells: [
            { left: missingLeft ? null : id, right: missingLeft ? id : null, status },
            { left: missingLeft ? null : name, right: missingLeft ? name : null, status },
            {
              left: missingLeft ? null : qtyL,
              right: missingLeft ? qtyR : null,
              status,
            },
          ],
        });
        continue;
      }
      const important = bucket >= 6;
      rows.push({
        kind,
        left: kind === 'added' ? null : i,
        right: kind === 'removed' ? null : i,
        important,
        cells: [
          { left: id, right: id, status: 'same' },
          { left: name, right: name, status: 'same' },
          {
            left: kind === 'added' ? null : qtyL,
            right: kind === 'removed' ? null : qtyR,
            status:
              kind === 'same'
                ? 'same'
                : kind === 'added'
                  ? 'rightOnly'
                  : kind === 'removed'
                    ? 'leftOnly'
                    : qtyL === qtyR
                      ? 'unimportantDiff'
                      : 'importantDiff',
          },
        ],
      });
    }
    return { sessionId: p.sessionId, offset: start, rowCount, hasMore: end < rowCount, rows };
  }

  /** P14：十六进制比较演示（确定性字节；与引擎 hex/open|bytes 同形） */
  private hexOpen(p: HexOpenParams): {
    sessionId: string;
    leftSize: number;
    rightSize: number;
    blockCount: number;
    summary: {
      sameBytes: number;
      changedBytes: number;
      insertedBytes: number;
      deletedBytes: number;
    };
  } {
    if (!p || typeof p.sessionId !== 'string' || p.sessionId === '') {
      throw new InvalidParams('sessionId 不能为空');
    }
    if (this.hasAnySession(p.sessionId)) {
      throw new RpcErr(CODE.SESSION_EXISTS, `会话已存在: ${p.sessionId}`);
    }
    const seed = (p.left ?? '').length + (p.right ?? '').length;
    const baseSize = 256 + (seed % 4) * 64;
    const leftSize = p.emptySide === 'left' ? 0 : baseSize;
    const rightSize = p.emptySide === 'right' ? 0 : baseSize + 16;
    this.hexSessions.set(p.sessionId, { seed, leftSize, rightSize, emptySide: p.emptySide });
    return {
      sessionId: p.sessionId,
      leftSize,
      rightSize,
      blockCount: p.emptySide ? 1 : 2,
      summary: p.emptySide
        ? {
            sameBytes: 0,
            changedBytes: 0,
            insertedBytes: p.emptySide === 'left' ? rightSize : 0,
            deletedBytes: p.emptySide === 'right' ? leftSize : 0,
          }
        : { sameBytes: leftSize - 8, changedBytes: 4, insertedBytes: 0, deletedBytes: 0 },
    };
  }

  private hexBytes(p: HexBytesParams): {
    lines: Array<{ addr: number; hex: string; ascii: string; status: string }>;
    done: boolean;
  } {
    const meta = this.hexSessions.get(p.sessionId);
    if (!meta) {
      throw new RpcErr(CODE.SESSION_NOT_FOUND, `会话不存在: ${p.sessionId}`);
    }
    const total = p.side === 'left' ? meta.leftSize : meta.rightSize;
    const lines: Array<{ addr: number; hex: string; ascii: string; status: string }> = [];
    // 16 字节/行；确定性：每第 9 字节 +1（演示 changed），右尾 16 字节 inserted
    const start = Math.max(0, Math.min(Number(p.offset), total));
    const len = Math.max(0, Math.min(p.length, total - start));
    while (len > 0 && lines.length * 16 < len) {
      const addr = start + lines.length * 16;
      const rowLen = Math.min(16, total - addr);
      if (rowLen <= 0) break;
      const hexParts: string[] = [];
      let ascii = '';
      let status = '';
      for (let k = 0; k < rowLen; k++) {
        const b = (addr + k) % 256;
        const changed = b % 16 === 8 && addr + k >= meta.leftSize - 8 ? false : b % 16 === 8;
        hexParts.push(b.toString(16).padStart(2, '0'));
        ascii += b >= 0x20 && b < 0x7f ? String.fromCharCode(b) : '.';
        status +=
          meta.emptySide === 'left' ? '+' : meta.emptySide === 'right' ? '-' : changed ? 'x' : '=';
      }
      lines.push({ addr, hex: hexParts.join(' '), ascii, status });
    }
    return { lines, done: start + lines.length * 16 >= total };
  }

  // ---------------- P7：三向文本合并（text/merge3/*） ----------------

  /** text/merge3/open：确定性三路演示模型 + 会话（同形于 handlers.rs merge3_open） */
  private merge3Open(p: MergeOpenParams): MockMerge3OpenResult {
    if (!p || typeof p.sessionId !== 'string' || p.sessionId === '') {
      throw new InvalidParams('sessionId 不能为空');
    }
    if (this.hasAnySession(p.sessionId)) {
      throw new RpcErr(CODE.SESSION_EXISTS, `会话已存在: ${p.sessionId}`);
    }
    const chunks = [...MERGE3_TEMPLATE];
    this.merge3Sessions.set(p.sessionId, {
      id: p.sessionId,
      chunks,
      decisions: new Map(),
      rev: 0,
      labels: { base: p.base ?? '', left: p.left ?? '', right: p.right ?? '' },
    });
    return {
      sessionId: p.sessionId,
      baseLineCount: Math.max(...chunks.map((c) => c.base.end)),
      leftLineCount: Math.max(...chunks.map((c) => c.left.end)),
      rightLineCount: Math.max(...chunks.map((c) => c.right.end)),
      chunkCount: chunks.length,
      conflictCount: chunks.filter((c) => c.origin === 'conflict').length,
      rev: 0,
    };
  }

  /** text/merge3/sections：块清单分批窗口（决策状态实时派生） */
  private merge3Sections(p: MergeSectionsParams): MockMerge3SectionsResult {
    const s = this.requireMerge3(p.sessionId);
    const start = Math.max(0, Math.min(Number(p.offset), s.chunks.length));
    const end = Math.min(start + Math.max(0, Number(p.count)), s.chunks.length);
    return {
      sessionId: p.sessionId,
      offset: start,
      total: s.chunks.length,
      hasMore: end < s.chunks.length,
      rev: s.rev,
      chunks: s.chunks.slice(start, end).map((t) => deriveMergeChunk(t, s.decisions)),
    };
  }

  /** text/merge3/decide：整批校验 + 幂等提交（决策内容不变时 rev 不递增） */
  private merge3Decide(p: MergeDecideParams): MockMerge3DecideResult {
    const s = this.requireMerge3(p.sessionId);
    const list = Array.isArray(p.decisions) ? p.decisions : [];
    for (const d of list) {
      if (!Number.isInteger(d.chunkId) || d.chunkId < 0 || d.chunkId >= s.chunks.length) {
        throw new InvalidParams(`块不存在: ${String(d.chunkId)}`);
      }
      if (!MERGE3_ACTIONS.includes(d.action)) {
        throw new InvalidParams(`未知决策动作: ${String(d.action)}`);
      }
      if (d.action === 'manual' && (d.text === null || d.text === undefined)) {
        throw new InvalidParams('manual 决策必须提供 text');
      }
    }
    let changed = false;
    for (const d of list) {
      const next: MergeDecisionDto = {
        chunkId: d.chunkId,
        action: d.action,
        text: d.text ?? undefined,
      };
      const prev = s.decisions.get(d.chunkId);
      // R3-21：text 是可选字段（缺键 = 无文本），两侧必须同样归一化，
      // 否则 null 与 undefined 混用会把「内容未变」误判成「决策变更」。
      if (!prev || prev.action !== next.action || (prev.text ?? null) !== (next.text ?? null)) {
        s.decisions.set(d.chunkId, next);
        changed = true;
      }
    }
    if (changed) s.rev += 1;
    return {
      sessionId: p.sessionId,
      rev: s.rev,
      decided: list.length,
      conflictCount: s.chunks.filter((c) => c.origin === 'conflict').length,
      unresolvedChunks: merge3UnresolvedIds(s),
    };
  }

  /** text/merge3/output：plain 合成 / marker（Merge 与 Diff3 两种风格） */
  private merge3Output(p: MergeOutputParams): MergeOutputResult {
    const s = this.requireMerge3(p.sessionId);
    const marker = p.mode === 'marker';
    const style: MergeMarkerStyle = p.markerStyle ?? 'merge';
    const lines: string[] = [];
    for (const t of s.chunks) {
      const chunk = deriveMergeChunk(t, s.decisions);
      if (marker && chunk.unresolved) {
        lines.push(`<<<<<<< ${s.labels.left}`);
        lines.push(...(chunk.leftLines ?? []));
        if (style === 'diff3') {
          lines.push(`||||||| ${s.labels.base}`);
          lines.push(...(chunk.baseLines ?? []));
        }
        lines.push('=======');
        lines.push(...(chunk.rightLines ?? []));
        lines.push(`>>>>>>> ${s.labels.right}`);
      } else {
        lines.push(...chunk.outputLines);
      }
    }
    const unresolved = merge3UnresolvedIds(s);
    return {
      sessionId: p.sessionId,
      text: lines.length > 0 ? `${lines.join('\n')}\n` : '',
      conflictCount: s.chunks.filter((c) => c.origin === 'conflict').length,
      unresolvedChunks: unresolved,
      hasConflicts: unresolved.length > 0,
      decidedCount: s.decisions.size,
    };
  }

  /**
   * text/merge3/save 同形实现（R3-20）：输出由会话决策现场合成（复用 output），
   * 覆盖目标前按 backup 缺省把原内容写到 `.bak`；保存不改决策，rev 不递增。
   * 与引擎的口径差异：mock 无 BOM/行尾信息，一律按 LF + 末尾换行序列化。
   */
  private merge3Save(p: MergeSaveParams): MergeSaveResult {
    if (!p.path) throw new InvalidParams('合并输出目标路径不能为空');
    const s = this.requireMerge3(p.sessionId);
    const out = this.merge3Output({
      sessionId: p.sessionId,
      mode: p.mode ?? undefined,
      markerStyle: p.markerStyle ?? undefined,
    });
    let backupPath: string | undefined;
    if (p.backup !== false) {
      const orig = this.files.get(p.path);
      if (orig !== undefined) {
        backupPath = `${p.path}.bak`;
        this.files.set(backupPath, orig);
      }
    }
    this.files.set(p.path, out.text);
    return {
      sessionId: p.sessionId,
      path: p.path,
      bytes: out.text.length,
      lineCount: out.text === '' ? 0 : out.text.split('\n').length - 1,
      ...(backupPath === undefined ? {} : { backupPath }),
      conflictCount: out.conflictCount,
      unresolvedChunks: out.unresolvedChunks,
      hasConflicts: out.hasConflicts,
      rev: s.rev,
    };
  }

  // ---------------- P11：报告生成（report/generate） ----------------

  /** report/generate：确定性演示报告 + offset/limit 分块（同形于 handlers.rs） */
  private reportGenerate(p: ReportGenerateParams): ReportGenerateResult {
    if (!p || typeof p.sessionId !== 'string' || p.sessionId === '') {
      throw new InvalidParams('sessionId 不能为空');
    }
    if (!this.hasAnySession(p.sessionId)) {
      throw new RpcErr(CODE.SESSION_NOT_FOUND, `会话不存在: ${p.sessionId}`);
    }
    const layout = p.layout ?? 'summary';
    const chars = Array.from(this.mockReportContent(layout, p));
    const total = chars.length;
    const offset = Math.max(0, Math.min(p.offset ?? 0, total));
    const limit = p.limit === undefined || p.limit === null ? total : Math.max(0, Number(p.limit));
    const slice = chars.slice(offset, offset + limit).join('');
    return {
      layout,
      content: slice,
      totalChars: total,
      offset,
      hasMore: offset + Array.from(slice).length < total,
    };
  }

  /** 演示报告内容：布局决定格式，选项回显进正文以便 UI 验证参数生效 */
  private mockReportContent(layout: string, p: ReportGenerateParams): string {
    const title = p.title ?? 'ai-compare report';
    const opts = [
      `display=${p.display ?? 'all'}`,
      `dirDisplay=${p.dirDisplay ?? 'all'}`,
      `ignoreUnimportant=${p.ignoreUnimportant ?? false}`,
      `lineNumbers=${p.lineNumbers ?? false}`,
      `color=${p.color ?? 'color'}`,
      `wrap=${p.wrap ?? 'none'}`,
      `patchStyle=${p.patchStyle ?? 'unified'}`,
      `delimiter=${p.delimiter ?? 'csv'}`,
      `contextLines=${p.contextLines ?? 3}`,
    ].join(' ');
    switch (layout) {
      case 'html':
        return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body><h1>${title}</h1><p>${opts}</p><table><tr><th>左</th><th>右</th><th>状态</th></tr><tr><td>alpha</td><td>ALPHA</td><td>change</td></tr></table></body></html>`;
      case 'xml':
        return `<report kind="text" layout="xml"><title>${title}</title><options>${opts}</options><row left="alpha" right="ALPHA" kind="change"/></report>`;
      case 'csv': {
        const sep = p.delimiter === 'tsv' ? '\t' : ',';
        return `left${sep}right${sep}kind\nalpha${sep}ALPHA${sep}change\nshared${sep}shared${sep}equal\n`;
      }
      case 'patch':
        return `--- ${title} (left)\n+++ ${title} (right)\n@@ -1,3 +1,3 @@\n shared\n-alpha\n+ALPHA\n`;
      case 'sideBySide':
        return `${title}\n${opts}\n左\t右\t状态\nalpha\tALPHA\tchange\nshared\tshared\tequal\n`;
      case 'interleaved':
        return `${title}\n${opts}\n  shared\n- alpha\n+ ALPHA\n`;
      case 'tree':
        return `${title}\n${opts}\nL/\n  alpha\n  shared\nR/\n  ALPHA\n  shared\n`;
      default:
        return `${title}\n布局: ${layout}\n${opts}\n差异清单:\n  alpha ⇄ ALPHA (change)\n  shared (equal)\n统计: 3 行 / 1 处差异\n`;
    }
  }

  private requireMerge3(id: string): MockMerge3Session {
    const s = this.merge3Sessions.get(id);
    if (!s) {
      if (this.hasAnySession(id)) throw new InvalidParams(`会话不是三向合并会话: ${id}`);
      throw new RpcErr(CODE.SESSION_NOT_FOUND, `会话不存在: ${id}`);
    }
    return s;
  }

  /** 会话句柄全局唯一（客户端分配；所有会话表共用命名空间） */
  private hasAnySession(id: string): boolean {
    return (
      this.dirSessions.has(id) ||
      this.textSessions.has(id) ||
      this.mergeSessions.has(id) ||
      this.tableSessions.has(id) ||
      this.hexSessions.has(id) ||
      this.pictureSessions.has(id) ||
      this.merge3Sessions.has(id)
    );
  }

  private sessionClose(p: SessionCloseParams): null {
    this.dirSessions.delete(p.sessionId);
    this.textSessions.delete(p.sessionId);
    this.mergeSessions.delete(p.sessionId);
    this.merge3Sessions.delete(p.sessionId);
    this.pictureSessions.delete(p.sessionId);
    this.tableSessions.delete(p.sessionId);
    this.hexSessions.delete(p.sessionId);
    this.lastIds.delete(p.sessionId);
    return null;
  }

  private requireText(id: string): MockTextSession {
    const s = this.textSessions.get(id);
    if (!s) {
      if (this.dirSessions.has(id)) throw new InvalidParams(`会话不是文本会话: ${id}`);
      throw new RpcErr(CODE.SESSION_NOT_FOUND, `会话不存在: ${id}`);
    }
    return s;
  }

  private requireDir(id: string): MockDirSession {
    const s = this.dirSessions.get(id);
    if (!s) {
      if (this.textSessions.has(id)) throw new InvalidParams(`会话不是目录会话: ${id}`);
      throw new RpcErr(CODE.SESSION_NOT_FOUND, `会话不存在: ${id}`);
    }
    return s;
  }
}

// ==================================================================
// mock 目录会话数据面（P6：过滤/平铺/操作落盘的辅助纯函数）
// ==================================================================

/** 当前表示（平铺 = 派生行；树 = 名称过滤后的树行） */
function currentRows(s: MockDirSession): DirRow[] {
  const rows = s.flat ? deriveFlatRows(s) : s.treeRows;
  if (s.contentOverrides.size === 0) return rows;
  return rows.map((r) => {
    const status = s.contentOverrides.get(r.id);
    return status ? { ...r, status } : r;
  });
}

/** 名称过滤（FR-DIR-031 子集：include/exclude 文件掩码 + 排除目录掩码） */
function applyNameFilter(s: MockDirSession): void {
  const spec = s.nameFilter;
  if (
    !spec ||
    (spec.includeFiles.length === 0 &&
      spec.excludeFiles.length === 0 &&
      spec.excludeDirs.length === 0 &&
      spec.includeDirs.length === 0)
  ) {
    return;
  }
  s.treeRows = s.treeRows.filter((row) => {
    const segments = row.id.split('/').filter((p) => p.length > 0);
    if (row.kind === 'dir') {
      // 目录仅按排除掩码裁剪（include 目录语义由引擎全集承担；mock 近似保留）
      if (spec.excludeDirs.length > 0 && segments.length > 0) {
        for (const mask of spec.excludeDirs) {
          if (wildcard(mask, segments[segments.length - 1])) return false;
        }
      }
      return true;
    }
    return fileAllowedBySpec(segments, spec);
  });
}

/** 显示标记重算（FR-DIR-033/035：hidden 与 suppressed 互斥，抑制模式青绿显示） */
function refreshDisplayFlags(s: MockDirSession): void {
  s.treeRows = applyDisplayToRows(s.treeRows, s.displayFilter, s.suppress);
}

/** 平铺派生（FR-DIR-021 近似：跨目录按名对齐文件；目录行不出现） */
function deriveFlatRows(s: MockDirSession): DirRow[] {
  type Occ = { rel: string; name: string; info: SideInfo | null };
  const groups = new Map<string, { ls: Occ[]; rs: Occ[] }>();
  for (const row of s.treeRows) {
    if (row.kind !== 'file' || row.hidden) continue;
    const key = row.name.toLowerCase();
    const g = groups.get(key) ?? { ls: [], rs: [] };
    if (row.left) g.ls.push({ rel: row.leftPath ?? row.id, name: row.name, info: row.left });
    if (row.right) g.rs.push({ rel: row.rightPath ?? row.id, name: row.name, info: row.right });
    groups.set(key, g);
  }
  const out: DirRow[] = [];
  for (const [key, g] of groups) {
    const n = Math.max(g.ls.length, g.rs.length);
    for (let i = 0; i < n; i++) {
      const l = g.ls[i];
      const r = g.rs[i];
      const name = l?.name ?? r?.name ?? key;
      const id = n === 1 ? key : `${key}#${i}`;
      const status: DirEntryStatus =
        l && r ? statusForPair(l.info!, r.info!) : l ? 'leftOnly' : 'rightOnly';
      out.push({
        id,
        name,
        kind: 'file',
        left: l?.info ?? undefined,
        right: r?.info ?? undefined,
        status,
        hasChildren: false,
        hidden: false,
        suppressed: false,
        leftPath: l?.rel,
        rightPath: r?.rel,
      });
    }
  }
  return out;
}

function statusForPair(l: SideInfo, r: SideInfo): DirEntryStatus {
  return l.size === r.size && l.mtimeMs === r.mtimeMs ? 'same' : 'contentDiff';
}

/** 操作路径护栏（与引擎 sanitize_rel 同形） */
function sanitizeOpPath(op: DirExecuteOp): string | null {
  // R3-03：目标侧真实路径同为外部输入，必须一起做词法校验（与引擎
  // execute_one::all_rels 的逐一 sanitize_rel 同形），否则新增字段会成为
  // 绕过 `..` / 绝对路径护栏的入口。
  // 注意不能用 truthy 过滤：空字符串本身就是要被拒绝的输入。
  for (const path of [op.path, op.targetPath].filter(
    (p): p is string => p !== undefined && p !== null,
  )) {
    if (!path) return '拒绝空路径（根目录不可作为操作目标）';
    if (path.startsWith('/') || path.includes('\\')) return `拒绝绝对/反斜杠路径: ${path}`;
    for (const seg of path.split('/')) {
      if (!seg || seg === '.' || seg === '..') return `拒绝相对引用段: ${path}`;
    }
  }
  return null;
}

/** 复制/移动落盘：目标侧补齐源信息（演示模型内即"文件已复制"） */
function applyCopyToRow(row: DirRow, targetSide: 'left' | 'right'): void {
  const sourceSide = targetSide === 'left' ? 'right' : 'left';
  const src = row[sourceSide];
  if (!src) return;
  row[targetSide] = { ...src };
  recomputeRowStatus(row);
}

/** 简化状态重算（mock 演示口径：size+mtime 相等 = same，否则 contentDiff；单侧 = 孤立） */
function recomputeRowStatus(row: DirRow): void {
  syncSidePaths(row);
  if (row.kind === 'dir') {
    row.status =
      row.left && row.right
        ? 'dirSame'
        : row.left
          ? 'leftOnly'
          : row.right
            ? 'rightOnly'
            : 'unknown';
    return;
  }
  if (row.left && row.right) {
    row.status = statusForPair(row.left, row.right);
  } else if (row.left) {
    row.status = 'leftOnly';
  } else if (row.right) {
    row.status = 'rightOnly';
  } else {
    row.status = 'unknown';
  }
}

function mockSideInfo(): SideInfo {
  return { size: 0, mtimeMs: Date.now(), unixMode: 0, uid: 0, gid: 0 };
}

/** mock 树行两侧同名（id 即 rel）：侧存在性/行地址变化后同步真实路径 */
function syncSidePaths(row: DirRow): void {
  row.leftPath = row.left ? row.id : undefined;
  row.rightPath = row.right ? row.id : undefined;
}

/**
 * mock 同步计划（与引擎 sync.rs plan_operations 同口径的 5 预设子集；
 * 目录聚合状态 DirDiff 参与 copy 语义、mirroring 删除另一侧孤立项）。
 */
function mockPlanOperations(
  rows: DirRow[],
  preset: SyncPreset | null,
  paths: string[] | null,
): PlannedOperation[] {
  if (!preset) return [];
  const sel = paths && paths.length > 0 ? new Set(paths) : null;
  const plan: PlannedOperation[] = [];
  const isDiff = (st: DirEntryStatus) =>
    st === 'contentDiff' || st === 'quickDiff' || st === 'dirDiff';
  for (const row of rows) {
    if (sel && !sel.has(row.id)) continue;
    const reason = `preset:${preset}`;
    const push = (op: PlannedOperation['op']) => {
      // R3-03：与引擎 sync.rs::push 完全同形。
      // path = 行 id（关联/改写键）；真实地址拆成 source/target/operation/display，
      // 由 mock 在计划阶段解析好，UI 不重新猜测。
      const lp = row.leftPath ?? row.id;
      const rp = row.rightPath ?? row.id;
      const leftTarget = row.leftPath ? lp : rp;
      const rightTarget = row.rightPath ? rp : lp;
      let sourcePath: string | undefined;
      let targetPath: string | undefined;
      let operationPath: string | undefined;
      switch (op) {
        case 'copyLeftToRight':
          sourcePath = lp;
          targetPath = rightTarget;
          break;
        case 'copyRightToLeft':
          sourcePath = rp;
          targetPath = leftTarget;
          break;
        case 'deleteLeft':
          operationPath = lp;
          break;
        case 'deleteRight':
          operationPath = rp;
          break;
        case 'touchLeft':
          sourcePath = rp;
          operationPath = lp;
          break;
        case 'touchRight':
          sourcePath = lp;
          operationPath = rp;
          break;
      }
      plan.push({
        op,
        path: row.id,
        reason,
        sourcePath,
        targetPath,
        operationPath,
        displayPath: targetPath ?? operationPath ?? sourcePath,
      });
    };
    const mt = (info: SideInfo | undefined) => info?.mtimeMs ?? 0;
    switch (row.status) {
      case 'leftOnly':
        if (preset === 'mirrorLeftToRight' || preset === 'updateLeftToRight')
          push('copyLeftToRight');
        else if (preset === 'mirrorRightToLeft') push('deleteLeft');
        break;
      case 'rightOnly':
        if (preset === 'mirrorRightToLeft' || preset === 'updateRightToLeft')
          push('copyRightToLeft');
        else if (preset === 'mirrorLeftToRight') push('deleteRight');
        break;
      default:
        if (isDiff(row.status)) {
          const leftOlder = mt(row.left) < mt(row.right);
          if (preset === 'mirrorLeftToRight') push('copyLeftToRight');
          else if (preset === 'updateLeftToRight') {
            if (!leftOlder) push('copyLeftToRight');
          } else if (preset === 'mirrorRightToLeft') push('copyRightToLeft');
          else if (preset === 'updateRightToLeft') {
            if (mt(row.right) >= mt(row.left)) push('copyRightToLeft');
          } else if (preset === 'updateBoth') {
            if (mt(row.left) > mt(row.right)) push('copyLeftToRight');
            else if (mt(row.right) > mt(row.left)) push('copyRightToLeft');
            else push('copyLeftToRight');
          }
        }
        break;
    }
  }
  return plan;
}

/** 本文件内通配符别名（dirFilters.wildcardMatch） */
function wildcard(mask: string, name: string): boolean {
  return wildcardMatch(mask, name, true);
}

// ==================================================================
// P8：mock 三路合并模型（确定性；分类语义与引擎 merge3way 同口径）
// ==================================================================

/**
 * 三方演示树：以 rel 路径为键对齐三侧；形态涵盖全部分类
 * （三方同/单侧改/两侧同改/冲突/删除跟随/孤立/类型冲突/空目录）。
 */
function buildMergeModel(base: string, left: string, right: string): DirMergeRow[] {
  const rand = mulberry32(hashString(`${base}|${left}|${right}`));
  const now = Date.now();
  const day = 24 * 3600 * 1000;
  type Spec = { name: string; kind: 'file' | 'dir'; content?: string };
  // (rel, base形态, left形态, right形态)：null=缺失；'same'=与 base 相同内容
  type Entry = [string, Spec | null, Spec | null, Spec | null];
  const catalog: Entry[] = [
    [
      'README.md',
      { name: 'README.md', kind: 'file', content: '# demo\nshared\n' },
      { name: 'README.md', kind: 'file', content: '# demo\nshared\n' },
      { name: 'README.md', kind: 'file', content: '# demo\nshared\n' },
    ],
    [
      'version.json',
      { name: 'version.json', kind: 'file', content: '{"v":1}' },
      { name: 'version.json', kind: 'file', content: '{"v":2}' },
      { name: 'version.json', kind: 'file', content: '{"v":1}' },
    ],
    [
      'config.yml',
      { name: 'config.yml', kind: 'file', content: 'mode: basic\n' },
      { name: 'config.yml', kind: 'file', content: 'mode: basic\n' },
      { name: 'config.yml', kind: 'file', content: 'mode: pro\n' },
    ],
    [
      'conflict.c',
      { name: 'conflict.c', kind: 'file', content: 'int a = 0;\n' },
      { name: 'conflict.c', kind: 'file', content: 'int a = 1;\n' },
      { name: 'conflict.c', kind: 'file', content: 'int a = 2;\n' },
    ],
    [
      'both.c',
      { name: 'both.c', kind: 'file', content: 'int b = 0;\n' },
      { name: 'both.c', kind: 'file', content: 'int b = 9;\n' },
      { name: 'both.c', kind: 'file', content: 'int b = 9;\n' },
    ],
    [
      'deleted-r.txt',
      { name: 'deleted-r.txt', kind: 'file', content: 'kept\n' },
      { name: 'deleted-r.txt', kind: 'file', content: 'kept\n' },
      null,
    ],
    [
      'deleted-mod.txt',
      { name: 'deleted-mod.txt', kind: 'file', content: 'v0\n' },
      { name: 'deleted-mod.txt', kind: 'file', content: 'v1\n' },
      null,
    ],
    ['lonly.txt', null, { name: 'lonly.txt', kind: 'file', content: 'left only\n' }, null],
    ['ronly.txt', null, null, { name: 'ronly.txt', kind: 'file', content: 'right only\n' }],
    [
      'both-new.txt',
      null,
      { name: 'both-new.txt', kind: 'file', content: 'identical\n' },
      { name: 'both-new.txt', kind: 'file', content: 'identical\n' },
    ],
    ['gone.txt', { name: 'gone.txt', kind: 'file', content: 'deleted both sides\n' }, null, null],
    [
      'clash',
      { name: 'clash', kind: 'file', content: 'file\n' },
      { name: 'clash', kind: 'dir' },
      { name: 'clash', kind: 'file', content: 'file\n' },
    ],
    [
      'src',
      { name: 'src', kind: 'dir' },
      { name: 'src', kind: 'dir' },
      { name: 'src', kind: 'dir' },
    ],
    [
      'src/main.c',
      { name: 'main.c', kind: 'file', content: 'void main() {}\n' },
      { name: 'src/main.c', kind: 'file', content: 'void main() { /* fixed */ }\n' },
      { name: 'src/main.c', kind: 'file', content: 'void main() {}\n' },
    ],
    [
      'src/util.c',
      { name: 'src/util.c', kind: 'file', content: 'util v0\n' },
      { name: 'src/util.c', kind: 'file', content: 'util v0\n' },
      { name: 'src/util.c', kind: 'file', content: 'util v1\n' },
    ],
    ['src/orphan-dir', null, { name: 'orphan-dir', kind: 'dir' }, null],
    [
      'src/orphan-dir/inner.txt',
      null,
      { name: 'inner.txt', kind: 'file', content: 'nested orphan\n' },
      null,
    ],
    ['src/empty-orphan', null, { name: 'empty-orphan', kind: 'dir' }, null],
  ];
  const mkInfo = (size: number): SideInfo => ({
    size,
    // mtime 保留随机相位（不参与分类判定；演示列表展示用）
    mtimeMs: now - Math.floor(rand() * 30 * day),
    unixMode: 0,
    uid: 0,
    gid: 0,
  });
  // size 确定性 = 内容长度（三方同内容 → 同 size；分类判定不引入随机）
  const infoOf = (spec: Spec | null): { info: SideInfo | null; size: number } => {
    if (!spec) return { info: null, size: 0 };
    const size = spec.kind === 'dir' ? 0 : (spec.content?.length ?? 0);
    return { info: mkInfo(size), size };
  };
  const rows: DirMergeRow[] = [];
  for (const [rel, b, l, r] of catalog) {
    const name = rel.split('/').pop() ?? rel;
    // 展示形态：任一侧为目录即按目录行（BC 语义）；file↔dir 同名 = 冲突叶
    const kind: EntryKind = [b, l, r].some((x) => x?.kind === 'dir') ? 'dir' : 'file';
    const bi = infoOf(b);
    const li = infoOf(l);
    const ri = infoOf(r);
    const { category, rowState, conflictLeaf } = classifyMockEntry(
      kind,
      b,
      l,
      r,
      bi.size,
      li.size,
      ri.size,
    );
    const parent = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : null;
    rows.push({
      relPath: rel,
      name,
      kind,
      base: bi.info,
      left: li.info,
      right: ri.info,
      category,
      rowState,
      parent,
      depth: rel.split('/').length,
      conflictLeaf,
    });
  }
  // 目录行聚合（自底向上：Conflict > Orphan > Auto > Same）
  aggregateMockRows(rows);
  return rows;
}

/** mock 三方分类（叶级；与 merge3way::classify_file 同口径，演示以内容/size 代替 CRC） */
function classifyMockEntry(
  kind: EntryKind,
  b: { kind?: 'file' | 'dir'; content?: string } | null,
  l: { kind?: 'file' | 'dir'; content?: string } | null,
  r: { kind?: 'file' | 'dir'; content?: string } | null,
  bSize: number,
  lSize: number,
  rSize: number,
): { category: DirMergeCategory; rowState: DirMergeRowState; conflictLeaf: boolean } {
  // 类型冲突：同名 file↔dir（与引擎 walk 的 clash 同口径）
  const anyDir = [b, l, r].some((x) => x?.kind === 'dir');
  const anyFile = [b, l, r].some((x) => x != null && x.kind !== 'dir');
  if (anyDir && anyFile) {
    return { category: 'conflict', rowState: 'conflict', conflictLeaf: false };
  }
  if (kind === 'dir') {
    // 目录初始按存在性；聚合后重算（空目录孤立也覆盖）
    const cat: DirMergeCategory =
      !b && l && !r
        ? 'leftOnly'
        : !b && !l && r
          ? 'rightOnly'
          : b && !l && !r
            ? 'baseOnly'
            : 'same';
    return { category: cat, rowState: cat === 'same' ? 'same' : 'orphan', conflictLeaf: false };
  }
  const eq = (
    a: { content?: string } | null,
    b2: { content?: string } | null,
    as: number,
    bs: number,
  ): boolean => {
    if (!a && !b2) return true;
    if (!a || !b2) return false;
    if (as !== bs) return false;
    return (a.content ?? '') === (b2.content ?? '');
  };
  const hasB = b != null;
  const hasL = l != null;
  const hasR = r != null;
  let category: DirMergeCategory;
  if (hasB && hasL && hasR) {
    const bl = eq(b, l, bSize, lSize);
    if (bl) {
      const br = eq(b, r, bSize, rSize);
      category = br ? 'same' : 'rightChanged';
    } else {
      const br = eq(b, r, bSize, rSize);
      if (br) category = 'leftChanged';
      else {
        const lr = eq(l, r, lSize, rSize);
        category = lr ? 'bothSame' : 'conflict';
      }
    }
  } else if (hasB && hasL) {
    category = eq(b, l, bSize, lSize) ? 'deletedRight' : 'conflict';
  } else if (hasB && hasR) {
    category = eq(b, r, bSize, rSize) ? 'deletedLeft' : 'conflict';
  } else if (hasL && hasR) {
    category = eq(l, r, lSize, rSize) ? 'bothSame' : 'conflict';
  } else if (hasL) {
    category = 'leftOnly';
  } else if (hasR) {
    category = 'rightOnly';
  } else {
    category = 'baseOnly';
  }
  const rowState: DirMergeRowState =
    category === 'conflict'
      ? 'conflict'
      : category === 'leftOnly' || category === 'rightOnly' || category === 'baseOnly'
        ? 'orphan'
        : category === 'same'
          ? 'same'
          : 'auto';
  return { category, rowState, conflictLeaf: category === 'conflict' };
}

/** mock 目录聚合（Conflict > Orphan > Auto > Same；叠加自身存在性） */
function aggregateMockRows(rows: DirMergeRow[]): void {
  const depthOrder = [...rows].sort((a, b) => b.depth - a.depth);
  const rank = (st: DirMergeRowState): number =>
    st === 'conflict' ? 0 : st === 'orphan' ? 1 : st === 'auto' ? 2 : 3;
  const worse = (a: DirMergeRowState, b2: DirMergeRowState): DirMergeRowState =>
    rank(a) <= rank(b2) ? a : b2;
  for (const row of depthOrder) {
    if (row.kind !== 'dir') continue;
    const children = rows.filter((r) => r.parent === row.relPath);
    let state: DirMergeRowState = row.rowState;
    for (const c of children) state = worse(state, c.rowState);
    row.rowState = state;
    const catRank = (c: DirMergeCategory): number =>
      c === 'conflict'
        ? 0
        : c === 'leftOnly' || c === 'rightOnly' || c === 'baseOnly'
          ? 1
          : c === 'same'
            ? 3
            : 2;
    let cat = row.category;
    for (const c of children) {
      if (catRank(c.category) < catRank(cat)) cat = c.category;
    }
    row.category = cat;
    row.conflictLeaf = false;
  }
}

function mergeScanStats(rows: DirMergeRow[]): DirMergeScanStats {
  const stats: DirMergeScanStats = {
    total: rows.length,
    files: 0,
    dirs: 0,
    same: 0,
    auto: 0,
    conflict: 0,
    orphan: 0,
  };
  for (const r of rows) {
    if (r.kind === 'dir') stats.dirs++;
    else stats.files++;
    switch (r.rowState) {
      case 'same':
        stats.same++;
        break;
      case 'auto':
        stats.auto++;
        break;
      case 'conflict':
        stats.conflict++;
        break;
      case 'orphan':
        stats.orphan++;
        break;
    }
  }
  return stats;
}

/** mock 执行后的行状态重算（演示口径：目标侧对齐源后 = same；单侧 = 孤立） */
function recomputeMergeRow(row: DirMergeRow): void {
  if (row.kind === 'dir') {
    row.category =
      row.left && row.right ? 'same' : row.left ? 'leftOnly' : row.right ? 'rightOnly' : 'baseOnly';
    row.rowState = row.category === 'same' ? 'same' : 'orphan';
    return;
  }
  if (row.left && row.right) {
    const sameContent = row.left.size === row.right.size && row.left.mtimeMs === row.right.mtimeMs;
    row.category = sameContent ? 'same' : 'conflict';
  } else if (row.left) {
    row.category = 'leftOnly';
  } else if (row.right) {
    row.category = 'rightOnly';
  } else {
    row.category = 'baseOnly';
  }
  row.rowState =
    row.category === 'conflict'
      ? 'conflict'
      : row.category === 'same'
        ? 'same'
        : row.category === 'leftOnly' || row.category === 'rightOnly' || row.category === 'baseOnly'
          ? 'orphan'
          : 'auto';
  row.conflictLeaf = row.kind === 'file' && row.category === 'conflict';
}

/**
 * mock 合并计划（与引擎 merge3way::plan_merge 同口径）：
 * 有效决策 = 显式决策 > 祖先继承 > Auto；目录决策递归展开；Auto 走默认决策表。
 */
function mockMergePlan(
  rows: DirMergeRow[],
  target: DirMergeTarget,
  decisions: DirMergePlanParams['decisions'],
): DirMergePlannedOp[] {
  const childrenOf = new Map<string | null, DirMergeRow[]>();
  for (const r of rows) {
    const list = childrenOf.get(r.parent) ?? [];
    list.push(r);
    childrenOf.set(r.parent, list);
  }
  const ops: DirMergePlannedOp[] = [];

  const effective = (row: DirMergeRow, inherit: DirMergeDecision | null): DirMergeDecision => {
    const own = decisions[row.relPath];
    return own ?? inherit ?? 'auto';
  };

  const autoDefault = (
    row: DirMergeRow,
    t: DirMergeTarget,
  ): { kind: DirMergeOpKind; reason: string } => {
    const cat = row.category;
    switch (cat) {
      case 'same':
        return t === 'output'
          ? { kind: 'takeLeft', reason: '三方一致（输出取左）' }
          : { kind: 'keep', reason: '三方一致' };
      case 'leftChanged':
        return t === 'left'
          ? { kind: 'keep', reason: '目标侧即左侧（已含修改）' }
          : { kind: 'takeLeft', reason: '仅左改 → 取左' };
      case 'rightChanged':
        return t === 'right'
          ? { kind: 'keep', reason: '目标侧即右侧（已含修改）' }
          : { kind: 'takeRight', reason: '仅右改 → 取右' };
      case 'bothSame':
        return t === 'output'
          ? { kind: 'takeLeft', reason: '两侧同改一致（输出取左，等价取右）' }
          : { kind: 'keep', reason: '两侧同改一致' };
      case 'deletedRight':
        return t === 'right'
          ? { kind: 'keep', reason: '目标侧已删除' }
          : t === 'left'
            ? { kind: 'deleteTarget', reason: '跟随右侧删除' }
            : { kind: 'keep', reason: '右侧已删除（输出不含该项）' };
      case 'deletedLeft':
        return t === 'left'
          ? { kind: 'keep', reason: '目标侧已删除' }
          : t === 'right'
            ? { kind: 'deleteTarget', reason: '跟随左侧删除' }
            : { kind: 'keep', reason: '左侧已删除（输出不含该项）' };
      case 'conflict':
        return { kind: 'keep', reason: '冲突需人工处理' };
      case 'leftOnly':
        return t === 'left'
          ? { kind: 'keep', reason: '目标侧即左侧' }
          : { kind: 'takeLeft', reason: t === 'output' ? '左孤立并入输出' : '左孤立并入目标' };
      case 'rightOnly':
        return t === 'right'
          ? { kind: 'keep', reason: '目标侧即右侧' }
          : { kind: 'takeRight', reason: t === 'output' ? '右孤立并入输出' : '右孤立并入目标' };
      case 'baseOnly':
        return { kind: 'keep', reason: '两侧均已删除' };
    }
  };

  const walk = (row: DirMergeRow, inherit: DirMergeDecision | null): void => {
    const eff = effective(row, inherit);
    if (row.kind === 'dir' && !row.conflictLeaf && row.category !== 'conflict') {
      // 目录节点（类型冲突叶按文件处理）
      if (eff === 'skip') {
        ops.push({ kind: 'keep', path: row.relPath, reason: '决策:跳过（含子树）' });
        return;
      }
      // 空孤立目录并入
      const kids = childrenOf.get(row.relPath) ?? [];
      const absentOnTarget =
        (target === 'right' && row.category === 'leftOnly') ||
        (target === 'left' && row.category === 'rightOnly') ||
        (target === 'output' && (row.category === 'leftOnly' || row.category === 'rightOnly'));
      if (kids.length === 0 && absentOnTarget) {
        const explicit = eff === 'takeLeft' || eff === 'takeRight' || eff === 'both';
        const kind: DirMergeOpKind =
          eff === 'takeRight' || (!explicit && row.category === 'rightOnly')
            ? 'takeRight'
            : 'takeLeft';
        ops.push({
          kind,
          path: row.relPath,
          reason: explicit ? '决策:目录并入（空目录）' : '孤立空目录并入',
        });
      }
      const passDown: DirMergeDecision | null = eff === 'auto' ? null : eff;
      for (const c of kids) walk(c, passDown);
      return;
    }
    // 文件叶 / 类型冲突叶
    let kind: DirMergeOpKind;
    let reason: string;
    switch (eff) {
      case 'skip':
        kind = 'keep';
        reason = '决策:跳过';
        break;
      case 'takeLeft':
        if (!row.left) {
          kind = 'keep';
          reason = '决策:取左（左侧缺失，保持现状）';
        } else if (target === 'left') {
          kind = 'keep';
          reason = '决策:取左（目标侧即左侧）';
        } else {
          kind = 'takeLeft';
          reason = '决策:取左';
        }
        break;
      case 'takeRight':
        if (!row.right) {
          kind = 'keep';
          reason = '决策:取右（右侧缺失，保持现状）';
        } else if (target === 'right') {
          kind = 'keep';
          reason = '决策:取右（目标侧即右侧）';
        } else {
          kind = 'takeRight';
          reason = '决策:取右';
        }
        break;
      case 'both': {
        const d = autoDefault(row, target);
        kind = d.kind;
        reason = `决策:both（单文件降级默认）· ${d.reason}`;
        break;
      }
      default: {
        const d = autoDefault(row, target);
        kind = d.kind;
        reason = d.reason;
      }
    }
    if (kind === 'keep') {
      // 显式决策的 Keep 记录入计划（预览可解释）；Auto 的 Keep 不入（对齐引擎口径）
      if (eff !== 'auto') ops.push({ kind, path: row.relPath, reason });
      return;
    }
    ops.push({ kind, path: row.relPath, reason });
  };

  for (const root of childrenOf.get(null) ?? []) walk(root, null);
  return ops;
}

class RpcErr extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
    this.name = 'RpcErr';
  }
}

class MethodNotFound extends RpcErr {
  constructor(method: string) {
    super(CODE.METHOD_NOT_FOUND, `未知方法: ${method}`);
  }
}

class InvalidParams extends RpcErr {
  constructor(message: string) {
    super(CODE.INVALID_PARAMS, message);
  }
}

// ---------------- 目录模型生成（确定性） ----------------

function computeStats(rows: DirRow[]): DirStats {
  // 局部累计器不标 DirStats：`dirDiff` / `similar` 在协议里是零值省略键（D1A），
  // 标上生成类型会让累加逻辑到处判 undefined；返回值仍是 DirStats。
  const stats = {
    total: rows.length,
    same: 0,
    quickDiff: 0,
    contentDiff: 0,
    leftOnly: 0,
    rightOnly: 0,
    dirSame: 0,
    dirDiff: 0,
    similar: 0,
  };
  for (const row of rows) {
    switch (row.status) {
      case 'same':
        stats.same++;
        break;
      case 'quickDiff':
        stats.quickDiff++;
        break;
      case 'contentDiff':
        stats.contentDiff++;
        break;
      case 'similar':
        stats.similar++;
        break;
      case 'leftOnly':
        stats.leftOnly++;
        break;
      case 'rightOnly':
        stats.rightOnly++;
        break;
      case 'dirSame':
        stats.dirSame++;
        break;
      // 'unknown'：DirStats 无对应桶，演示模型不产生该状态
    }
  }
  return stats;
}

function pickStatus(rand: () => number): DirEntryStatus {
  const r = rand();
  // 演示权重：同 50% / 内容不同 16% / 快速不同 8% / 孤立左右各 8% / 目录 10%
  if (r < 0.5) return 'same';
  if (r < 0.66) return 'contentDiff';
  if (r < 0.74) return 'quickDiff';
  if (r < 0.82) return 'leftOnly';
  if (r < 0.9) return 'rightOnly';
  return 'dirSame';
}

function sideInfo(rand: () => number, missing: boolean): SideInfo | undefined {
  if (missing) return undefined;
  return {
    size: Math.floor(rand() * 4_000_000),
    mtimeMs: Date.now() - Math.floor(rand() * 90 * 24 * 3600 * 1000),
    unixMode: 0,
    uid: 0,
    gid: 0,
  };
}

function buildDirModel(left: string, right: string): DirRow[] {
  const rand = mulberry32(hashString(`${left}|${right}`));
  const rows: DirRow[] = [];

  const pushRow = (
    name: string,
    id: string,
    kind: DirRow['kind'],
    status: DirEntryStatus,
    hasChildren: boolean,
  ) => {
    rows.push({
      id,
      name,
      kind,
      left: sideInfo(rand, status === 'rightOnly'),
      right: sideInfo(rand, status === 'leftOnly'),
      status,
      hasChildren,
      hidden: false,
      suppressed: false,
      leftPath: status === 'rightOnly' ? undefined : id,
      rightPath: status === 'leftOnly' ? undefined : id,
    });
  };

  // 顶层散文件
  const rootFiles = ['README.md', 'Makefile', 'version.json', 'main.c'];
  for (const name of rootFiles) {
    pushRow(name, name, 'file', name === 'main.c' ? 'contentDiff' : pickStatus(rand), false);
  }

  // 顶层目录 + 子项 + 少量三级
  for (const dir of TOP_DIRS) {
    pushRow(dir, dir, 'dir', 'dirSame', true);
    const childCount = 6 + Math.floor(rand() * 18);
    for (let i = 0; i < childCount; i++) {
      const ext =
        rand() < 0.6
          ? TEXT_EXTS[Math.floor(rand() * TEXT_EXTS.length)]
          : BIN_EXTS[Math.floor(rand() * BIN_EXTS.length)];
      const name = `${FILE_STEMS[Math.floor(rand() * FILE_STEMS.length)]}${i}.${ext}`;
      const id = `${dir}/${name}`;
      let status = pickStatus(rand);
      // 文本文件更高概率为内容差异，便于演示双击链路
      if (TEXT_EXTS.includes(ext) && status !== 'contentDiff' && rand() < 0.35)
        status = 'contentDiff';
      if (rand() < 0.08) {
        // 少量二级目录（含孙项）
        pushRow(name, id, 'dir', 'dirSame', true);
        const subCount = 2 + Math.floor(rand() * 4);
        for (let j = 0; j < subCount; j++) {
          const sub = `sub_${j}.${TEXT_EXTS[Math.floor(rand() * TEXT_EXTS.length)]}`;
          pushRow(sub, `${id}/${sub}`, 'file', pickStatus(rand), false);
        }
      } else {
        pushRow(name, id, 'file', status, false);
      }
    }
  }
  return rows;
}

function baseName(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i >= 0 ? p.slice(i + 1) : p;
}

/**
 * 编码标签解析（R3-15）：与引擎同一套 WHATWG 标签表，未知标签 -> 413。
 * mock 内容是合成文本（没有真实文件字节），因此只解析并回传生效标签，
 * 不做字节转码——字节级回环由引擎侧回归覆盖。
 */
function resolveMockEncoding(label?: string): string {
  const l = (label ?? '').trim();
  if (l === '' || l.toLowerCase() === 'auto') return 'utf-8';
  try {
    return new TextDecoder(l).encoding;
  } catch {
    throw new RpcErr(CODE.INVALID_ENCODING, `编码错误: 未知编码标签: ${l}`);
  }
}

/** mock 落盘序列化：LF + 末尾换行（空行表 = 空文件） */
function mockTextOf(lines: readonly string[]): string {
  return lines.length === 0 ? '' : `${lines.join('\n')}\n`;
}

// ---------------- 文本对生成（记录式生成，无需跑 LCS） ----------------

interface GenTextPairResult {
  leftLines: string[];
  rightLines: string[];
  sections: Section[];
}

function contentLine(n: number, ext: string): string {
  const k = 1 + (n % 7);
  switch (ext) {
    case 'json':
    case 'jsonc':
      return `  "key_${n}": ${n * k},`;
    case 'md':
    case 'markdown':
      return n % 5 === 0 ? `## Section ${n}` : `Body text ${n} with \`code_${n}\` and *emph*.`;
    case 'py':
    case 'pyi':
      return `def func_${n}():  # total ${n % 100}\n    return ${n} * ${k}`;
    case 'rs':
      return `    let value_${n}: i32 = ${n} * ${k};`;
    case 'yml':
      return `  key_${n}: ${n * k}`;
    default:
      return `    int value_${n} = ${n} * ${k};  /* total = ${n % 100} */`;
  }
}

/** 行内变化：把行中最后一个数字改写（确定性 rand），保持行结构不变 */
function mutateLine(line: string, rand: () => number): string {
  const m = line.match(/(\d+)(?!\d)/g);
  if (!m || m.length === 0) return line;
  const last = m[m.length - 1];
  const idx = line.lastIndexOf(last);
  return line.slice(0, idx) + String(Math.floor(rand() * 100)) + line.slice(idx + last.length);
}

function genTextPair(seed: string): GenTextPairResult {
  const ext = seed.includes('.') ? seed.split('.').pop()!.toLowerCase() : '';
  const rand = mulberry32(hashString(`text:${seed}`));
  const target = 600 + Math.floor(rand() * 800);
  const leftLines: string[] = [];
  const rightLines: string[] = [];
  const sections: Section[] = [];
  let secId = 0;
  let li = 0;
  let ri = 0;

  const push = (kind: SectionKind, n: number) => {
    const sl = li;
    const sr = ri;
    if (kind === 'equal') {
      for (let k = 0; k < n; k++) {
        const t = contentLine(li, ext);
        leftLines.push(t);
        rightLines.push(t);
        li++;
        ri++;
      }
      sections.push({
        id: secId++,
        kind,
        left: { start: sl, end: li },
        right: { start: sr, end: ri },
        important: 'important',
        inline: 'notComputed',
      });
    } else if (kind === 'change') {
      for (let k = 0; k < n; k++) {
        const t = contentLine(li, ext);
        leftLines.push(t);
        rightLines.push(mutateLine(t, rand));
        li++;
        ri++;
      }
      sections.push({
        id: secId++,
        kind,
        left: { start: sl, end: li },
        right: { start: sr, end: ri },
        important: 'important',
        inline: 'notComputed',
      });
    } else if (kind === 'insert') {
      for (let k = 0; k < n; k++) {
        rightLines.push(`+ ${contentLine(ri, ext).trim()}  (右侧新增)`);
        ri++;
      }
      sections.push({
        id: secId++,
        kind,
        left: undefined,
        right: { start: sr, end: ri },
        important: 'important',
        inline: 'notComputed',
      });
    } else {
      for (let k = 0; k < n; k++) {
        leftLines.push(`- ${contentLine(li, ext).trim()}  (左侧独有)`);
        li++;
      }
      sections.push({
        id: secId++,
        kind,
        left: { start: sl, end: li },
        right: undefined,
        important: 'important',
        inline: 'notComputed',
      });
    }
  };

  // 文件头（相同）
  push('equal', 4 + Math.floor(rand() * 4));
  while (li + ri < target) {
    const roll = rand();
    if (roll < 0.62) push('equal', 8 + Math.floor(rand() * 40));
    else if (roll < 0.8) push('change', 2 + Math.floor(rand() * 6));
    else if (roll < 0.9) push('insert', 1 + Math.floor(rand() * 5));
    else push('delete', 1 + Math.floor(rand() * 5));
  }
  // 文件尾（相同）
  push('equal', 3 + Math.floor(rand() * 3));

  return { leftLines, rightLines, sections };
}

/** 与引擎 DiffSummary 口径一致：按 section 类别与行数统计 */
function summarize(sections: Section[]): DiffSummary {
  const summary: DiffSummary = {
    sectionCount: sections.length,
    equalSections: 0,
    insertSections: 0,
    deleteSections: 0,
    changeSections: 0,
    equalLines: 0,
    insertedLines: 0,
    deletedLines: 0,
  };
  for (const s of sections) {
    if (s.kind === 'equal') {
      summary.equalSections++;
      summary.equalLines += (s.left?.end ?? 0) - (s.left?.start ?? 0);
    } else if (s.kind === 'insert') {
      summary.insertSections++;
      summary.insertedLines += (s.right?.end ?? 0) - (s.right?.start ?? 0);
    } else if (s.kind === 'delete') {
      summary.deleteSections++;
      summary.deletedLines += (s.left?.end ?? 0) - (s.left?.start ?? 0);
    } else {
      summary.changeSections++;
    }
  }
  return summary;
}

// ==================================================================
// P7：mock 三向文本合并演示模型（确定性；与 ai-core::merge3 的块序列、
//      handlers.rs text/merge3/* 的决策/合成语义同形）
// ==================================================================
//
// 三方行区间各自完备划分全表（插入块 base 为空区间占位）；决策不落模板，
// 只记 decisions 表，sections/output 每次实时派生 → 幂等天然成立。
// 块来源覆盖 FR-TMRG-002 全部状态：stable / leftOnly / rightOnly /
// bothChanged（相同更改自动合并）/ conflict（含 addAdd、不重要冲突自动采用）。

/** R3-21：u64 rev 在生成类型与 NDJSON 上均为 number，无需再收窄 */
type MockMerge3OpenResult = MergeOpenResult;
type MockMerge3SectionsResult = MergeSectionsResult;
type MockMerge3DecideResult = MergeDecideResult;

type Merge3Template = Omit<
  MergeChunkDto,
  'decided' | 'decision' | 'autoResolved' | 'unresolved' | 'outputLines'
> & {
  autoResolved: boolean;
  /** 无显式决策时的输出（FR-TMRG-004：非冲突自动采用；冲突保持中间内容） */
  defaultOutput: string[];
};

interface MockMerge3Session {
  id: string;
  chunks: Merge3Template[];
  decisions: Map<number, MergeDecisionDto>;
  rev: number;
  labels: { base: string; left: string; right: string };
}

const MERGE3_ACTIONS: readonly MergeDecisionKind[] = [
  'left',
  'right',
  'base',
  'leftThenRight',
  'rightThenLeft',
  'manual',
];

const rg = (start: number, end: number): LineRange => ({ start, end });

function merge3Tpl(
  id: number,
  origin: MergeChunkOrigin,
  base: LineRange,
  left: LineRange,
  right: LineRange,
  baseLines: string[],
  leftLines: string[],
  rightLines: string[],
  opts: {
    conflictKind?: MergeConflictKind;
    conflictRows?: MergeConflictRowDto[];
    unimportant?: boolean;
    autoResolved?: boolean;
    defaultOutput?: string[];
  } = {},
): Merge3Template {
  const defaultOutput =
    opts.defaultOutput ??
    (origin === 'leftOnly' || origin === 'bothChanged'
      ? leftLines
      : origin === 'rightOnly'
        ? rightLines
        : baseLines);
  return {
    id,
    origin,
    base,
    left,
    right,
    conflictKind: opts.conflictKind ?? undefined,
    conflictRows: opts.conflictRows ?? undefined,
    conflictUnimportant: opts.unimportant ?? undefined,
    baseLines,
    leftLines,
    rightLines,
    autoResolved: opts.autoResolved ?? false,
    defaultOutput: [...defaultOutput],
  };
}

const SAME_HEAD = ['// ai-compare 三向合并演示', 'export function boot() {'];
const SAME_BODY = ['  const label = "boot";'];
const SAME_TAIL = ['  return run(label, retries, timeout);'];
const SAME_END = ['}'];

/** 10 个块：base 10 行 / left 11 行 / right 11 行；冲突 3（其中 1 个不重要自动采用） */
const MERGE3_TEMPLATE: Merge3Template[] = [
  merge3Tpl(0, 'stable', rg(0, 2), rg(0, 2), rg(0, 2), SAME_HEAD, SAME_HEAD, SAME_HEAD),
  merge3Tpl(
    1,
    'leftOnly',
    rg(2, 3),
    rg(2, 3),
    rg(2, 3),
    ['  const retries = 2;'],
    ['  const retries = 5;'],
    ['  const retries = 2;'],
  ),
  merge3Tpl(2, 'stable', rg(3, 4), rg(3, 4), rg(3, 4), SAME_BODY, SAME_BODY, SAME_BODY),
  merge3Tpl(
    3,
    'conflict',
    rg(4, 5),
    rg(4, 5),
    rg(4, 5),
    ['  const mode = "safe";'],
    ['  const mode = "fast";'],
    ['  const mode = "strict";'],
    {
      conflictKind: 'modifyModify',
      conflictRows: [{ left: 4, right: 4, unimportant: false }],
      unimportant: false,
    },
  ),
  merge3Tpl(
    4,
    'rightOnly',
    rg(5, 6),
    rg(5, 6),
    rg(5, 6),
    ['  const timeout = 30;'],
    ['  const timeout = 30;'],
    ['  const timeout = 60;'],
  ),
  merge3Tpl(
    5,
    'bothChanged',
    rg(6, 7),
    rg(6, 7),
    rg(6, 7),
    ['  const tag = "v0";'],
    ['  const tag = "v1";'],
    ['  const tag = "v1";'],
  ),
  merge3Tpl(6, 'stable', rg(7, 8), rg(7, 8), rg(7, 8), SAME_TAIL, SAME_TAIL, SAME_TAIL),
  merge3Tpl(
    7,
    'conflict',
    rg(8, 8),
    rg(8, 9),
    rg(8, 9),
    [],
    ['  // 本地新增：灰度开关'],
    ['  // 远端新增：熔断开关'],
    {
      conflictKind: 'addAdd',
      conflictRows: [{ left: 8, right: 8, unimportant: false }],
      unimportant: false,
    },
  ),
  merge3Tpl(
    8,
    'conflict',
    rg(8, 9),
    rg(9, 10),
    rg(9, 10),
    ['  log("done");'],
    ['  log("done" );'],
    ['  log("done");'],
    {
      conflictKind: 'modifyModify',
      conflictRows: [{ left: 9, right: 9, unimportant: true }],
      unimportant: true,
      autoResolved: true,
      defaultOutput: ['  log("done" );'],
    },
  ),
  merge3Tpl(9, 'stable', rg(9, 10), rg(10, 11), rg(10, 11), SAME_END, SAME_END, SAME_END),
];

/** 未决冲突块 id（升序）：冲突且无显式决策、也未自动采用 */
function merge3UnresolvedIds(s: MockMerge3Session): number[] {
  return s.chunks
    .filter((t) => t.origin === 'conflict' && !s.decisions.has(t.id) && !t.autoResolved)
    .map((t) => t.id)
    .sort((a, b) => a - b);
}

/** 与引擎 LineTable::from_text 同口径：结尾换行不产生空行，去掉行尾 \r */
function merge3SplitLines(text: string): string[] {
  if (text === '') return [];
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
}

/** 采用命令 → 输出行（FR-TMRG-004 六动作族） */
function merge3OutputForDecision(t: Merge3Template, d: MergeDecisionDto): string[] {
  switch (d.action) {
    case 'left':
      return [...(t.leftLines ?? [])];
    case 'right':
      return [...(t.rightLines ?? [])];
    case 'base':
      return [...(t.baseLines ?? [])];
    case 'leftThenRight':
      return [...(t.leftLines ?? []), ...(t.rightLines ?? [])];
    case 'rightThenLeft':
      return [...(t.rightLines ?? []), ...(t.leftLines ?? [])];
    case 'manual':
      return merge3SplitLines(d.text ?? '');
  }
}

/** 模板 + 决策表 → 引擎 MergeChunkDto（sections/output 共用派生口径） */
function deriveMergeChunk(
  t: Merge3Template,
  decisions: Map<number, MergeDecisionDto>,
): MergeChunkDto {
  const d = decisions.get(t.id);
  return {
    id: t.id,
    origin: t.origin,
    base: t.base,
    left: t.left,
    right: t.right,
    conflictKind: t.conflictKind ?? undefined,
    conflictRows: t.conflictRows ?? undefined,
    conflictUnimportant: t.conflictUnimportant ?? undefined,
    baseLines: t.baseLines,
    leftLines: t.leftLines,
    rightLines: t.rightLines,
    decided: d !== undefined,
    decision: d?.action ?? undefined,
    autoResolved: t.autoResolved,
    unresolved: t.origin === 'conflict' && d === undefined && !t.autoResolved,
    outputLines: d ? merge3OutputForDecision(t, d) : [...t.defaultOutput],
  };
}

// ==================================================================
// 队列 4：剪贴板规格 text/open 的演示数据（FR-CLIP-002/004）
// ==================================================================

/** 与引擎 LineTable::from_text 同口径：结尾换行不产生空行，去掉行尾 \r */
function splitClipText(text: string): string[] {
  if (text === '') return [];
  const parts = text.split('\n');
  if (parts[parts.length - 1] === '') parts.pop();
  return parts.map((l) => (l.endsWith('\r') ? l.slice(0, -1) : l));
}

/** 两侧剪贴板文本 → 行表 + 差异段（复用 P1 行 diff 的 UI 侧同形实现） */
function genTextPairFromClipboard(
  left: string,
  right: string,
): {
  leftLines: string[];
  rightLines: string[];
  sections: Section[];
} {
  const leftLines = splitClipText(left);
  const rightLines = splitClipText(right);
  return { leftLines, rightLines, sections: toSections(diffLinesOps(leftLines, rightLines)) };
}
