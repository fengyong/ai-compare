import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import {
  type ContentCompareMethod,
  type DirExecuteOp,
  type DirExecuteResult,
  type DirRow,
  type SyncPreset,
} from '../../protocol/types';
import type { Tab } from '../../shell/store';
import { useShell } from '../../shell/store';
import { ContextMenu, type ContextMenuItem } from '../../shell/ContextMenu';
import {
  alignDir,
  cancelEngineSession,
  compareDirContent,
  executeOperations,
  expandDir,
  filterDir,
  getEngineCapabilities,
  openFolder,
  planOperations,
  trackSession,
} from '../../ipc/engineProcess';
import { formatSize, formatTime, joinPath } from '../../lib/env';
import { sessionService } from '../../session/service';
import { S } from '../../strings';
import { ensureDirCacheAttached } from './dirRowCache';
import { DirStatsBar } from './DirStatsBar';
import {
  buildManualAlignParams,
  rowKeyForSide,
  unalignKeyForRow,
  type ManualAlignPick,
} from './manualAlign';
import { statusVisual, toneClass } from './statusDisplay';
import {
  buildOpsForCommand,
  hasIrreversible,
  opsFromPlan,
  otherSide,
  summarizeOps,
  SYNC_PRESETS,
  SYNC_PRESET_LABELS,
  type OpCommandKind,
  type Side,
} from './dirOps';
import { displayFilterPreset, parseMaskInput, SHOW_ALL_DISPLAY_FILTER } from './dirFilters';
import {
  buildTreeIndex,
  orderedFlatRows,
  orderedTreeRows,
  toggleExpanded,
  collapseAll,
  rowDepth,
  type DirSortKey,
  type DirSortSpec,
} from './dirTree';
import {
  gutterCopyDirs,
  nextSortSpec,
  paneColumns,
  scrollSyncPlan,
  sidePresent,
  withPaneSelection,
  type PaneSelections,
  type PaneSide,
} from './dirPanes';
import {
  clearSelection,
  emptySelection,
  invertSelection,
  onRowClick,
  runEditSelectCommand,
  selectAll,
  type EditSelectCommand,
  type SelectionState,
} from './dirSelection';
import {
  ConfirmOpsDialog,
  PlanPreviewDialog,
  RenameDialog,
  type ConfirmOpsDialogState,
  type PlanPreviewDialogState,
  type RenameDialogState,
} from './DirOpsDialogs';
import { BatchRenameDialog, type BatchRenameDialogState } from './BatchRenameDialog';
import { QuickCompareDialog, type QuickCompareDialogState } from './QuickCompareDialog';
import { ContentCompareDialog, type ContentCompareDialogState } from './ContentCompareDialog';
import { effectiveDirCriteria, effectiveDirRules } from './dirCriteria';
import {
  buildCompareContentParams,
  compareSideSummary,
  compareTargetIdsWithOptions,
  contentCompareSupported,
  isContentComparable,
} from './contentCompare';
import { ContentComparePickDialog, type ContentComparePickState } from './ContentComparePickDialog';
import { PathCombo, SwapSidesButton } from './BasePathBar';
import { DirCaret, SystemRowIcon } from './rowIcons';
import { clearSystemIconCache } from './systemIcon';
import { renamesToOps } from './renameTemplate';
import { copyText } from './clipboard';
import { F } from './localStrings';
import { registerFolderView, type FolderViewActions } from './folderViewBus';
import { nextDirDiffIndex } from './dirDiffNav';
import { usePaneDrop } from './usePaneDrop';
import { FolderToolbar } from './FolderToolbar';
import { DirLogPanel, formatLogTime, type DirLogEntry } from './DirLogPanel';
import { probePathKind } from '../../lib/nativeDrop';

/**
 * 文件夹比较视图（docs/03 §3.4.2 folder-compare / P6 完备化 + P6b 遗留批）：
 * - BC 双窗格（FR-DIR-001/003）：左右各自成列（名称/大小/已修改）、各自选择集、
 *   各自横向滚动；中间 gutter 显示内容状态图标 + 左右复制箭头。
 *   行按名称对齐（FR-DIR-020，一份 DirRow 两侧渲染），孤立项在缺侧整行留白；
 *   纵向滚动三列同步（dirPanes.scrollSyncPlan，跳过源与已对齐者防事件回环）；
 * - 虚拟滚动表（TanStack Virtual）：10 万行目标级窗口渲染（PB-04），
 *   虚拟窗口挂在左窗格，右窗格与 gutter 复用同一批 virtual items；
 * - 树形/平铺切换（FR-DIR-021）：树形按展开状态 DFS 序（dirTree.ts），
 *   惰性会话（lazyScan:true）双击目录消费 dir/expand；展开状态两侧共用；
 * - 选择模型（FR-DIR-050）：单击/Ctrl 累加/Shift 连选（dirSelection.ts），
 *   工具栏选择命令/空格标记/右键操作作用于「活动窗格」（最后一次点击的那侧）；
 * - P6b 编辑菜单（§3.1.6）：选择较新的/较旧的/孤立的（左右/两侧）/
 *   所有文件/全选/反选——runEditSelectCommand 数据面 + 计数反馈；
 * - P6b 空格标记：Space 切换选中行标记集（会话缓存层持久，
 *   橙色角标；仅显示标记过滤；与表头排序正交——均以行 id 为键）；
 * - P6b 批量重命名（FR-DIR-064）：DOS 掩码/正则模板 + 预览冲突拦截
 *   → rename ops 走既有确认 → dir/execute 批次链；
 * - P6b 快速比较（FR-DIR-013）：摘要对话框（size/mtime/状态 + 快速判定说明）；
 * - P6b 复制文件名/路径（FR-DIR-066）：右键菜单 + navigator.clipboard（降级提示）；
 * - P6b 基文件夹导航（FR-DIR-003）：可编辑面包屑，点击层级/上一级/交换侧
 *   → openFolderTab 打开新会话（两侧基路径可各自独立切换）；
 * - 右键操作（FR-DIR-060~066）：复制/移动/删除/重命名/对时 → 确认对话框
 *   （含不可逆警示）→ dir/execute（mock 同形；真实引擎待协议合入）；
 * - 同步预设（FR-DIR-067）：5 预设按钮 → dir/operate 计划预览 → 执行；
 * - 过滤器（FR-DIR-031/033/035）：名称过滤输入栏 + 显示过滤预设 + 抑制
 *   （青绿还原）→ dir/filter（引擎侧求值；mock 同形实现）；
 * - P6b 表头排序（FR-DIR-042）：点击任一侧列标题循环 升序→降序→默认，
 *   两侧共用一份排序规格以保持行对齐，标记不受影响。
 */

interface ExecReport {
  ok: number;
  failed: number;
  skipped: number;
  /** 明细（detail 是零值省略字段：成功项通常没有该键） */
  details: { status: string; kind: string; path: string; detail?: string }[];
}

/** P6b 标记角标橙色（BC 标记惯例；CSS 归 theme/global.css（他线独占），内联样式） */
const MARK_ORANGE = '#e8842c';

const markBadgeStyle: React.CSSProperties = {
  fontSize: 10,
  color: MARK_ORANGE,
  border: `1px solid ${MARK_ORANGE}`,
  borderRadius: 8,
  padding: '0 5px',
  marginLeft: 6,
  flex: 'none',
};

/** 编辑菜单命令表（§3.1.6：较新的/较旧的/孤立的，左/右/两侧；全选等复用既有按钮文案） */
const EDIT_MENU_ITEMS: { key: string; label: string; cmd?: EditSelectCommand; sep?: boolean }[] = [
  { key: 'files', label: F.editSelectFiles, cmd: 'selectFiles' },
  { key: 'sep1', label: '', sep: true },
  { key: 'newerL', label: F.editSelectNewer('左'), cmd: 'selectNewerLeft' },
  { key: 'newerR', label: F.editSelectNewer('右'), cmd: 'selectNewerRight' },
  { key: 'newerB', label: F.editSelectNewer('两侧'), cmd: 'selectNewerBoth' },
  { key: 'sep2', label: '', sep: true },
  { key: 'olderL', label: F.editSelectOlder('左'), cmd: 'selectOlderLeft' },
  { key: 'olderR', label: F.editSelectOlder('右'), cmd: 'selectOlderRight' },
  { key: 'olderB', label: F.editSelectOlder('两侧'), cmd: 'selectOlderBoth' },
  { key: 'sep3', label: '', sep: true },
  { key: 'orphanL', label: F.editSelectOrphan('左'), cmd: 'selectOrphanLeft' },
  { key: 'orphanR', label: F.editSelectOrphan('右'), cmd: 'selectOrphanRight' },
  { key: 'orphanB', label: F.editSelectOrphan('两侧'), cmd: 'selectOrphanBoth' },
];

/** 单侧窗格最小内容宽度（名称 200 + 大小 92 + 已修改 132 + 间距 16 + 内边距 24）：
 *  窗格窄于此值时出现该侧独立的横向滚动条（FR-DIR-003 两侧互不牵连） */
const PANE_MIN_WIDTH = 464;

/** 活动窗格标识（工具栏选择命令/空格标记/右键操作的作用侧） */
const SIDE_LABEL: Record<PaneSide, string> = { left: S.folder.leftTag, right: S.folder.rightTag };

export function FolderCompareView({ tab }: { tab: Tab }) {
  const folder = tab.folder!;
  const openChild = useShell((st) => st.openChild);
  const setNotice = useShell((st) => st.setNotice);
  // 拖放换基文件夹（BC 语义：拖到哪一侧就换哪一侧，在当前标签内重开比较）
  const retargetFolderSide = useShell((st) => st.retargetFolderSide);
  // 路径栏「交换左右」：两侧一起换（一次换句柄 → 一次重开比较）
  const retargetFolderSides = useShell((st) => st.retargetFolderSides);
  // 重新比较（BC 工具栏「刷新」）：换新会话句柄 → 引擎全递归重扫
  const restartFolderCompare = useShell((st) => st.restartFolderCompare);

  // BC 式路径栏的「最近使用」下拉：全类型 MRU 合并（目录与文件同列）
  const [pathHistory, setPathHistory] = useState(() => sessionService.getMruPathsAll());
  useEffect(
    () => sessionService.subscribe(() => setPathHistory(sessionService.getMruPathsAll())),
    [],
  );

  // ---- 拖放：把目录拖到某个窗格 → 替换该侧基文件夹并重开比较 ----
  const { hoverSide } = usePaneDrop({
    onDropOnPane: (side, path) => {
      void (async () => {
        // 基文件夹只能是目录：拖文件进来会得到一个跑不起来的会话，
        // 视图只能报错，用户还得再拖一次才能恢复。
        const kind = await probePathKind(path);
        if (kind === 'missing') {
          setNotice(S.folder.dropPathMissing);
          return;
        }
        if (kind !== null && kind !== 'dir') {
          setNotice(S.folder.dropNotFolder);
          return;
        }
        // 拖回同一个路径＝无变化：不重开会话（换句柄重扫一遍纯属浪费）
        if (folder[side] === path) return;
        if (!retargetFolderSide(tab.id, side, path)) return;
        setNotice(
          S.folder.dropReplacedBase(side === 'left' ? S.folder.leftTag : S.folder.rightTag, path),
        );
      })();
    },
  });

  // sessionId 由客户端分配（生成协议 DirOpenParams），标签创建时即确定；
  // delta 前送在 dir/open 之前挂好，无应答/首批通知的竞态
  const cache = ensureDirCacheAttached(folder.sessionId!);
  // R3-28：视图偏好从会话缓存 rehydrate（切换标签卸载视图不丢；首次为 null → 默认）
  const savedView = cache.getViewState();

  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  // 两侧独立选择集 + 活动窗格（FR-DIR-003/050）
  const [paneSel, setPaneSel] = useState<PaneSelections>(
    savedView?.paneSel ?? { left: emptySelection, right: emptySelection },
  );
  const [activeSide, setActiveSide] = useState<PaneSide>(savedView?.activeSide ?? 'left');
  const [expanded, setExpanded] = useState<ReadonlySet<string>>(savedView?.expanded ?? new Set());
  const [flat, setFlat] = useState(savedView?.flat ?? false);
  const [suppress, setSuppress] = useState(savedView?.suppress ?? false);
  const [displayPreset, setDisplayPreset] = useState(savedView?.displayPreset ?? 'all');
  const [filterText, setFilterText] = useState(savedView?.filterText ?? '');
  const [appliedFilterText, setAppliedFilterText] = useState(savedView?.appliedFilterText ?? '');
  const [execReport, setExecReport] = useState<ExecReport | null>(null);

  // ---- BC 式底部操作日志（BC 版式：时间戳 + 事件行）----
  const [logEntries, setLogEntries] = useState<DirLogEntry[]>([]);
  const logSeqRef = useRef(0);
  const scanStartedRef = useRef(Date.now());
  const loggedDoneRef = useRef(false);
  const pushLog = useCallback((text: string): void => {
    const id = ++logSeqRef.current;
    setLogEntries((prev) => [...prev.slice(-200), { id, time: formatLogTime(new Date()), text }]);
  }, []);
  const [showDetail, setShowDetail] = useState(false);
  const [running, setRunning] = useState<number | null>(null);
  const [confirmState, setConfirmState] = useState<ConfirmOpsDialogState | null>(null);
  const [planState, setPlanState] = useState<PlanPreviewDialogState | null>(null);
  const [renameState, setRenameState] = useState<RenameDialogState | null>(null);
  const [ctxMenu, setCtxMenu] = useState<{
    x: number;
    y: number;
    rowId: string;
    side?: 'left' | 'right';
  } | null>(null);
  const [alignPick, setAlignPick] = useState<ManualAlignPick | null>(null);
  const [alignBusy, setAlignBusy] = useState(false);
  const alignBusyRef = useRef(false);
  const alignSuppressOpenUntilRef = useRef(0);
  // ---- P6b：标记过滤 / 表头排序 / 批量重命名 / 快速比较 ----
  const [markOnly, setMarkOnly] = useState(savedView?.markOnly ?? false);
  const [sortSpec, setSortSpec] = useState<DirSortSpec | null>(savedView?.sortSpec ?? null);
  const [batchRenameState, setBatchRenameState] = useState<BatchRenameDialogState | null>(null);
  const [quickCompareState, setQuickCompareState] = useState<QuickCompareDialogState | null>(null);
  const [contentCompareState, setContentCompareState] = useState<ContentCompareDialogState | null>(
    null,
  );

  // 活动窗格的选择集 = 工具栏/键盘/右键操作的默认目标
  const selection = paneSel[activeSide];
  const setSelection = (next: SelectionState, side: PaneSide = activeSide): void => {
    setPaneSel((all) => withPaneSelection(all, side, next));
  };

  const version = useSyncExternalStore(cache.subscribe, cache.getSnapshot);
  // 标记集（会话缓存层持久；toggle/setMarks 推版本号触发重渲染）
  const marks = cache.getMarks();
  const markCount = cache.getMarkCount();

  // R3-28：视图偏好回写会话缓存（切换标签卸载视图前持久；不推版本号，无谓重渲染）。
  // 仅视图偏好，不含瞬态对话框/执行反馈；会话关闭随 releaseDirCache 一并释放。
  useLayoutEffect(() => {
    cache.setViewState({
      expanded,
      flat,
      suppress,
      displayPreset,
      filterText,
      appliedFilterText,
      sortSpec,
      markOnly,
      paneSel,
      activeSide,
    });
  }, [
    cache,
    expanded,
    flat,
    suppress,
    displayPreset,
    filterText,
    appliedFilterText,
    sortSpec,
    markOnly,
    paneSel,
    activeSide,
  ]);

  // ---- 会话建立（ensureOpened 幂等：StrictMode 双调用安全；P6 惰性会话） ----
  // 本次挂载是否真的发起了 dir/open。切回标签时视图重挂但会话还在（false）：
  // 那次挂载并没有发起比较，不该再记一条「成功比较 … 在 0.00 秒内完成」。
  const openedHereRef = useRef(false);
  useEffect(() => {
    let disposed = false;
    // 视图不在前台时，别的标签或外部程序可能已经改过文件（复制/替换/改名）：
    // 图标缓存整体失效，按当前磁盘状态重取（壳侧缓存带指纹，没变的文件不会重算）。
    clearSystemIconCache();
    if (!cache.isOpened()) openedHereRef.current = true;
    // R3-16：判据来自生效设置（含内容比较方法），不再硬编码默认值
    const criteria = effectiveDirCriteria(tab.sessionLink?.sessionId);
    const rules = effectiveDirRules(tab.sessionLink?.sessionId);
    // 计时起点（BC 日志的「在 X 秒内完成」）
    scanStartedRef.current = Date.now();
    loggedDoneRef.current = false;
    void cache
      .ensureOpened(() =>
        openFolder({
          sessionId: cache.sessionId,
          left: folder.left,
          right: folder.right,
          // 不传 depth = **全递归**（BC 语义）：顶层立即应答，后台把整棵树扫完，
          // 目录状态由其内容聚合（FR-DIR-002）。此前固定 depth:1 → 只比较顶层，
          // 子目录必须逐个展开才能看到差异，等于没有「全面比较」。
          criteria,
          rules,
          // P6：惰性会话 —— 顶层立即应答，后续经 dir/delta + dir/progress 补推
          lazyScan: true,
        }),
      )
      .then(() => {
        if (!disposed) {
          trackSession(cache.sessionId, 'dir', {
            left: folder.left,
            right: folder.right,
            criteria,
            rules,
            lazyScan: true,
          });
          setReady(true);
          setError(null);
          pushLog(S.folder.logLoadCompare(folder.left, folder.right));
        }
      })
      .catch((err: unknown) => {
        if (!disposed) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      disposed = true;
    };
  }, [cache, folder.left, folder.right, tab.sessionLink?.sessionId, pushLog]);

  // 扫描结束 → 记一条 BC 式汇总（「成功比较 N 个项目。在 X 秒内完成。」）
  const scanState = ready ? cache.getStats().scanState : 'running';
  const scanCancelled = ready && cache.getStats().scanCancelled;
  useEffect(() => {
    if (!ready) return;
    if (scanState === 'running') {
      loggedDoneRef.current = false;
      return;
    }
    if (loggedDoneRef.current) return;
    loggedDoneRef.current = true;
    // 会话不是本次挂载发起的（切回标签）：这次没有比较发生，不记汇总
    if (!openedHereRef.current) return;
    const total = cache.getStats().total;
    const secs = Math.max(0, (Date.now() - scanStartedRef.current) / 1000);
    // 被「停止」取消的扫描不是成功比较
    pushLog(
      scanCancelled ? S.folder.logCompareCancelled(total) : S.folder.logCompareDone(total, secs),
    );
  }, [scanState, scanCancelled, ready, cache, version, pushLog]);

  // ---- 可见行（树形 DFS 序 / 平铺名称序；表头排序 + 仅显示标记过滤；版本号触发重算） ----
  const allRows = cache.getRows();
  const visibleRows = useMemo(() => {
    void version; // 依赖版本号触发重算（rows 数组原地更新）
    // 表头排序（FR-DIR-042）：树形=逐层排序（目录先、父先于子不变）；平铺=全列表排序。
    // 标记/选择均以行 id 为键，与排序正交。
    const base = flat
      ? orderedFlatRows(allRows, sortSpec)
      : orderedTreeRows(buildTreeIndex(allRows, sortSpec), expanded);
    // 仅显示标记（P6b）：客户端过滤，不影响引擎侧显示过滤器
    return markOnly ? base.filter((r) => marks.has(r.id)) : base;
  }, [allRows, flat, expanded, version, sortSpec, markOnly, marks]);
  const visibleIds = useMemo(() => visibleRows.map((r) => r.id), [visibleRows]);
  const visibleIdSet = useMemo(() => new Set(visibleIds), [visibleIds]);

  /** 编辑菜单数据面：全量行 + 当前可见性（显示过滤/标记过滤后的实际可见） */
  const editMenuRows = useMemo(
    () =>
      allRows.map((r) =>
        visibleIdSet.has(r.id) ? { ...r, visible: true } : { ...r, visible: false },
      ),
    // version 驱动 visibleIdSet 变化（allRows 原地更新时引用不变），显式声明意图
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [allRows, visibleIdSet, version],
  );

  // ---- 虚拟滚动（窗口挂左窗格；右窗格与 gutter 复用同一批 items） ----
  const leftScrollRef = useRef<HTMLDivElement>(null);
  const rightScrollRef = useRef<HTMLDivElement>(null);
  const gutterScrollRef = useRef<HTMLDivElement>(null);
  const leftHeadRef = useRef<HTMLDivElement>(null);
  const rightHeadRef = useRef<HTMLDivElement>(null);
  const virtualizer = useVirtualizer({
    count: ready ? visibleRows.length : 0,
    getScrollElement: () => leftScrollRef.current,
    estimateSize: () => 28,
    overscan: 12,
  });
  const items = virtualizer.getVirtualItems();

  useLayoutEffect(() => {
    virtualizer.measure();
  }, [virtualizer, visibleRows.length]);

  // ---- 滚动同步：纵向三列对齐（行对齐的前提），横向各侧表头跟随本格 ----
  const syncVertical = (sourceId: string, el: HTMLElement): void => {
    const nodes: Record<string, HTMLDivElement | null> = {
      left: leftScrollRef.current,
      gutter: gutterScrollRef.current,
      right: rightScrollRef.current,
    };
    const present = Object.entries(nodes).filter(
      (entry): entry is [string, HTMLDivElement] => entry[1] !== null,
    );
    const plan = scrollSyncPlan(
      sourceId,
      el.scrollTop,
      present.map(([id, node]) => ({ id, top: node.scrollTop })),
    );
    for (const p of plan) nodes[p.id]!.scrollTop = p.top;
  };

  const syncHorizontal = (side: PaneSide, el: HTMLElement): void => {
    const head = side === 'left' ? leftHeadRef.current : rightHeadRef.current;
    if (!head) return;
    for (const p of scrollSyncPlan('body', el.scrollLeft, [{ id: 'head', top: head.scrollLeft }])) {
      head.scrollLeft = p.top;
    }
  };

  const onPaneScroll = (side: PaneSide, el: HTMLElement): void => {
    syncVertical(side, el);
    syncHorizontal(side, el);
  };

  // ---- 展开/折叠（dir/expand；mock/真实引擎 upsert 幂等） ----
  const expandGeneration = useRef(0);
  useEffect(
    () => () => {
      expandGeneration.current++;
    },
    [cache],
  );
  const expandAllLazy = async (): Promise<void> => {
    const generation = ++expandGeneration.current;
    const current = () =>
      generation === expandGeneration.current && !useShell.getState().findTab(tab.id)?.tab.closing;
    const visited = new Set<string>();
    try {
      while (current()) {
        // delta 在 expand 应答前合入缓存；每轮重新取目录，直至没有新目录。
        const next = cache.getRows().find((r) => r.kind === 'dir' && !visited.has(r.id));
        if (!next) break;
        visited.add(next.id);
        setExpanded((prev) => new Set([...prev, next.id]));
        const path = next.leftPath ?? next.rightPath;
        if (path && next.hasChildren)
          await expandDir({ sessionId: cache.sessionId, path, depth: 1 });
      }
    } catch (err) {
      if (current())
        setNotice(S.folder.expandFailed(err instanceof Error ? err.message : String(err)));
    }
  };
  const toggleDir = (row: DirRow): void => {
    if (!row.hasChildren) return;
    // 展开地址取真实 rel（树形 id 恰好等于 rel，但地址模型以侧路径为准，R3-03）
    const path = row.leftPath ?? row.rightPath;
    if (!path) return;
    const isOpen = expanded.has(row.id);
    setExpanded(toggleExpanded(expanded, row.id));
    if (!isOpen) {
      // 惰性会话消费 dir/expand（真实引擎推子项 delta；mock 重推幂等）
      expandDir({ sessionId: cache.sessionId, path, depth: 1 }).catch((err: unknown) => {
        setNotice(S.folder.expandFailed(err instanceof Error ? err.message : String(err)));
      });
    }
  };

  // ---- 选择（按窗格独立；点击即把该侧设为活动窗格） ----
  const runManualAlign = async (
    pick: ManualAlignPick,
    targetSide: 'left' | 'right',
    row: DirRow,
  ): Promise<void> => {
    const built = buildManualAlignParams(pick, targetSide, row);
    if ('error' in built) {
      setNotice(built.error);
      return;
    }
    if (alignBusyRef.current) return;
    alignBusyRef.current = true;
    alignSuppressOpenUntilRef.current = Number.POSITIVE_INFINITY;
    setAlignBusy(true);
    try {
      const res = await alignDir({
        sessionId: cache.sessionId,
        left: built.left,
        right: built.right,
      });
      if (!res) {
        setNotice('当前引擎不支持目录手动对齐（dir/align 不可用）');
      } else {
        const msg = `手动对齐已生效：${built.left} ↔ ${built.right}（更新 ${res.updatedRows} 行）`;
        setNotice(msg);
        pushLog(msg);
        setAlignPick(null);
      }
    } catch (err: unknown) {
      setNotice(`手动对齐失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      alignSuppressOpenUntilRef.current = Date.now() + 350;
      alignBusyRef.current = false;
      setAlignBusy(false);
    }
  };

  const runManualUnalign = async (row: DirRow): Promise<void> => {
    const key = unalignKeyForRow(row);
    setAlignBusy(true);
    try {
      const res = await alignDir({ sessionId: cache.sessionId, unalign: key });
      if (!res) {
        setNotice('当前引擎不支持解除手动对齐（dir/align 不可用）');
      } else {
        const msg = `已解除手动对齐：${key}`;
        setNotice(msg);
        pushLog(msg);
      }
    } catch (err: unknown) {
      setNotice(`解除对齐失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setAlignBusy(false);
    }
  };

  useEffect(() => {
    if (!alignPick) return;
    const onKey = (ev: KeyboardEvent): void => {
      if (ev.key === 'Escape') setAlignPick(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [alignPick]);

  const rowClick = (side: PaneSide, row: DirRow, e: React.MouseEvent): void => {
    if (alignPick) {
      if (alignBusyRef.current) return;
      if (side === alignPick.side) {
        setAlignPick({ side, key: rowKeyForSide(row, side), label: row.name });
      } else {
        alignSuppressOpenUntilRef.current = Number.POSITIVE_INFINITY;
        void runManualAlign(alignPick, side, row);
      }
      return;
    }
    setActiveSide(side);
    const next = onRowClick(
      paneSel[side],
      row.id,
      { ctrl: e.ctrlKey || e.metaKey, shift: e.shiftKey },
      visibleIds,
    );
    setSelection(next, side);
  };

  const selectedCount = selection.selected.size;

  const targetRows = (): { rows: readonly DirRow[]; ids: Set<string> } => {
    // 右键单行（不在选择中）= 以该行为目标的临时单选
    if (selectedCount === 0 && ctxMenu) {
      return { rows: allRows, ids: new Set([ctxMenu.rowId]) };
    }
    return { rows: allRows, ids: new Set(selection.selected) };
  };

  // ---- 过滤器（dir/filter：名称 + 显示 + 抑制 + 平铺） ----
  const applyFilters = async (patch?: {
    flat?: boolean;
    suppress?: boolean;
    display?: string;
    filterText?: string;
    rescan?: boolean;
  }): Promise<void> => {
    const nextFlat = patch?.flat ?? flat;
    const nextSuppress = patch?.suppress ?? suppress;
    const nextDisplay = patch?.display ?? displayPreset;
    const nextFilterText = patch?.filterText ?? appliedFilterText;
    const spec = displayFilterPreset(nextDisplay);
    const df = nextDisplay === 'all' ? SHOW_ALL_DISPLAY_FILTER : spec;
    try {
      const result = await filterDir({
        sessionId: cache.sessionId,
        nameFilter: parseMaskInput(nextFilterText),
        displayFilter: df,
        suppress: nextSuppress,
        flat: nextFlat,
        rescan: patch?.rescan ?? undefined,
      });
      setNotice(S.folder.filterResult(result.visibleRows, result.hiddenRows));
    } catch (err: unknown) {
      setNotice(S.folder.opsExecuteFailed(err instanceof Error ? err.message : String(err)));
    }
  };

  // ---- 操作执行（确认 -> dir/execute -> 反馈条） ----
  const runOps = (ops: DirExecuteOp[], title: string): void => {
    const summary = summarizeOps(ops);
    setConfirmState({
      title,
      ops,
      summary,
      irreversible: hasIrreversible(ops),
      onConfirm: () => {
        setConfirmState(null);
        void doExecute(ops);
      },
      onCancel: () => setConfirmState(null),
    });
  };

  const doExecute = async (ops: DirExecuteOp[]): Promise<void> => {
    setRunning(ops.length);
    setShowDetail(false);
    try {
      const result: DirExecuteResult = await executeOperations({ sessionId: cache.sessionId, ops });
      // 文件已经被复制/移动/删除：图标与缩略图缓存全部过期
      clearSystemIconCache();
      setExecReport({
        ok: result.succeeded.length,
        failed: result.failed.length,
        skipped: result.skipped.length,
        details: [...result.failed, ...result.skipped, ...result.succeeded].map((r) => ({
          status: r.status,
          kind: r.op.kind,
          path: r.op.path,
          detail: r.detail,
        })),
      });
      if (result.failed.length > 0) setShowDetail(true);
    } catch (err: unknown) {
      const isMethodNotFound =
        err instanceof Error && 'code' in err && (err as { code?: number }).code === -32601;
      setNotice(
        isMethodNotFound
          ? S.folder.opsEngineUnsupported
          : S.folder.opsExecuteFailed(err instanceof Error ? err.message : String(err)),
      );
    } finally {
      setRunning(null);
    }
  };

  const commandOps = (
    cmd: OpCommandKind,
    arg?: { newName?: string; side?: Side },
  ): DirExecuteOp[] => {
    const { rows, ids } = targetRows();
    return buildOpsForCommand(cmd, rows, ids, arg);
  };

  // ---- P6b：编辑菜单命令（§3.1.6）→ 选择状态更新 + 计数反馈 ----
  const applyEditCommand = (cmd: EditSelectCommand, label: string): void => {
    const next = runEditSelectCommand(cmd, selection, editMenuRows, visibleIds);
    setSelection(next);
    // 文案局部常量（待并入 strings.ts）
    setNotice(`${label} — ${F.editSelectedByCommand(next.selected.size)}`);
  };

  // ---- P6b：空格标记（BC 键盘惯例；Space 切换选中行标记集） ----
  const toggleSelectionMarks = (): void => {
    const ids = [...selection.selected];
    if (ids.length === 0) return;
    const target = !cache.isMarked(ids[0]);
    cache.setMarks(ids, target);
    // 文案局部常量（待并入 strings.ts）
    setNotice(target ? F.markedCount(ids.length) : `已取消 ${ids.length} 项标记`);
  };
  const gotoDirDiff = (direction: 1 | -1): void => {
    const currentId = selection.anchor ?? [...selection.selected][0] ?? null;
    const index = nextDirDiffIndex(visibleRows, currentId, direction);
    if (index < 0) {
      setNotice('没有更多差异项');
      return;
    }
    const row = visibleRows[index];
    const side =
      activeSide === 'left' && !row.left
        ? 'right'
        : activeSide === 'right' && !row.right
          ? 'left'
          : activeSide;
    setActiveSide(side);
    setPaneSel((all) =>
      withPaneSelection(all, side, { anchor: row.id, selected: new Set([row.id]) }),
    );
    virtualizer.scrollToIndex(index, { align: 'auto' });
  };

  // ---- 壳级命令总线（Ctrl+L/Ctrl+R 复制到对侧、Space 标记；附录 G / FR-DIR-050）----
  // 动作闭包每次渲染刷新到 ref，注册只做一次：多标签下重复注册会把本视图顶到
  // 栈顶，抢走仍在挂载的其它目录视图的命令。
  const folderActionsRef = useRef<FolderViewActions | null>(null);
  folderActionsRef.current = {
    copyToLeft: () => runOps(commandOps('copyToLeft'), S.folder.ctxCopyToLeft),
    copyToRight: () => runOps(commandOps('copyToRight'), S.folder.ctxCopyToRight),
    markSelection: toggleSelectionMarks,
    prevDiff: () => gotoDirDiff(-1),
    nextDiff: () => gotoDirDiff(1),
    compareContent: () => openContentComparePick(),
  };
  useEffect(
    () =>
      registerFolderView({
        copyToLeft: () => folderActionsRef.current?.copyToLeft(),
        copyToRight: () => folderActionsRef.current?.copyToRight(),
        markSelection: () => folderActionsRef.current?.markSelection(),
        prevDiff: () => folderActionsRef.current?.prevDiff(),
        nextDiff: () => folderActionsRef.current?.nextDiff(),
        compareContent: () => folderActionsRef.current?.compareContent(),
      }),
    [],
  );

  // ---- P6b：表头排序（FR-DIR-042）升序→降序→默认 循环（两侧表头共用规格） ----
  const headerSortClick = (key: DirSortKey): void => {
    setSortSpec((prev) => nextSortSpec(prev, key));
  };

  // ---- gutter 复制箭头：单行操作走既有确认 → dir/execute 链 ----
  const runRowOp = (row: DirRow, cmd: OpCommandKind, title: string): void => {
    runOps(buildOpsForCommand(cmd, allRows, new Set([row.id])), title);
  };

  // ---- BC 式基路径栏：输入/历史下拉 → **就地**重比较（换该侧基文件夹） ----
  // BC 改基路径不是「新开会话」，而是当前标签内换掉这一侧并重开比较；
  // 引擎 dir/open 按参数指纹幂等，换路径必须换 sessionId（retargetFolderSide 负责）。
  const applyBasePath = (side: 'left' | 'right', raw: string): void => {
    const p = raw.trim();
    if (!p) {
      setNotice(S.folder.pathInvalid);
      return;
    }
    void (async () => {
      // 基路径必须是目录（引擎只接受目录根）：文件/不存在 → 明确提示，不换会话
      const kind = await probePathKind(p);
      if (kind === 'missing') {
        setNotice(S.folder.pathInvalid);
        return;
      }
      if (kind !== null && kind !== 'dir') {
        setNotice(S.folder.pathNotDir);
        return;
      }
      if (folder[side] === p) return;
      if (!retargetFolderSide(tab.id, side, p)) return;
      setNotice(S.folder.pathChanged(side === 'left' ? S.folder.pathLeft : S.folder.pathRight, p));
    })();
  };

  // ---- BC 式路径栏「交换左右」：两侧一起换（一次换句柄 → 一次重开比较） ----
  const swapBaseSides = (): void => {
    const st = useShell.getState();
    const t = st.findTab(tab.id)?.tab;
    if (!t?.folder) return;
    if (!retargetFolderSides(tab.id, t.folder.right, t.folder.left)) return;
    // 命名会话的参数变了 → 标脏（关闭守卫/保存闭环据此提示）
    if (t.sessionLink) st.markDirty(tab.id, true);
  };

  // ---- P6b：复制文件名/路径（FR-DIR-066；clipboard 降级提示） ----
  const copyRowText = async (label: string, getText: (row: DirRow) => string): Promise<void> => {
    const { rows, ids } = targetRows();
    const picked = rows.filter((r) => ids.has(r.id));
    if (picked.length === 0) return;
    const text = picked.map(getText).join('\n');
    const outcome = await copyText(text);
    if (outcome === 'failed') {
      // Tauri WebView 剪贴板受限时：内容打印到控制台，提示手动复制
      console.log(`[ai-compare ${label}]\n${text}`);
      setNotice(F.copyFailed);
    } else {
      setNotice(F.copyDone(picked.length));
    }
  };

  const trimSlash = (p: string): string =>
    p.endsWith('/') || p.endsWith('\\') ? p.slice(0, -1) : p;

  // ---- P6b：批量重命名（FR-DIR-064）对话框与执行链 ----
  const openBatchRename = (): void => {
    const { rows, ids } = targetRows();
    const picked = rows.filter((r) => ids.has(r.id));
    if (picked.length === 0) return;
    setBatchRenameState({
      rows: picked,
      allRows,
      onOk: (renames) => {
        setBatchRenameState(null);
        runOps(renamesToOps(renames), F.batchRenameTitle);
      },
      onCancel: () => setBatchRenameState(null),
    });
  };

  // ---- P6b：快速比较（FR-DIR-013）——单行两侧 / 两行互比 ----
  const openQuickCompare = (): void => {
    const { rows, ids } = targetRows();
    const picked = rows.filter((r) => ids.has(r.id));
    const pickedFiles = picked.filter((r) => r.kind !== 'dir');
    const target = pickedFiles.length >= 1 ? pickedFiles.slice(0, 2) : [];
    if (target.length === 0) return;
    setQuickCompareState({ rows: target, onClose: () => setQuickCompareState(null) });
  };

  // ---- R3-16：手动内容比较（FR-DIR-012「操作 > 比较内容」）——
  // BC 是**两步**：先弹「选择内容」前置对话框（两侧摘要 + 三选一 + 开始），
  // 点「开始」才真正比较。此处保留该前置步骤，并允许用户在开始前改方法。
  const [pickState, setPickState] = useState<ContentComparePickState | null>(null);
  // 「在操作中包含隐藏的项目」：记住上次的选法，下次开对话框沿用
  const [includeHidden, setIncludeHidden] = useState(false);

  /** 打开前置对话框（不直接比较） */
  const openContentComparePick = (): void => {
    // 后台扫描没结束时行表只有已扫到的部分：这时比较内容会静默漏掉还没进来的文件。
    if (cache.getStats().scanState === 'running') {
      setNotice(S.folder.contentCompareScanning);
      return;
    }
    const { rows, ids } = targetRows();
    const picked = rows.filter((r) => ids.has(r.id));
    const hasPickable = picked.some((r) =>
      r.kind === 'dir' ? r.left != null && r.right != null : isContentComparable(r),
    );
    if (picked.length > 0 && !hasPickable) {
      setNotice(S.folder.contentCompareNoComparable);
      return;
    }
    const summary = compareSideSummary(rows, ids);
    const method = effectiveDirCriteria(tab.sessionLink?.sessionId).contentMethod;
    setPickState({
      method,
      onMethodChange: (m) => setPickState((prev) => (prev ? { ...prev, method: m } : prev)),
      left: {
        files: summary.left.files,
        folders: summary.left.folders,
        size: formatSize(summary.left.bytes),
      },
      right: {
        files: summary.right.files,
        folders: summary.right.folders,
        size: formatSize(summary.right.bytes),
      },
      scopeLabel:
        ids.size > 0 ? S.folder.contentPickScopeSelected(ids.size) : S.folder.contentPickScopeAll,
      includeHidden,
      onIncludeHiddenChange: (v) => {
        setIncludeHidden(v);
        // 对话框的显示值与「开始」时读到的值都来自 pickState：必须同步更新它
        setPickState((prev) => (prev ? { ...prev, includeHidden: v } : prev));
      },
      // 方法与隐藏项开关都由对话框按**它当前的值**传进来。
      // 不能在这里读闭包里的 includeHidden：那是打开对话框那一刻的旧值，
      // 用户在对话框里勾选后并不生效。
      onStart: (m, withHidden) => {
        void runContentCompare(m, withHidden);
      },
      onCancel: () => setPickState(null),
    });
  };

  const runContentCompare = async (
    methodOverride?: ContentCompareMethod,
    includeHiddenOverride?: boolean,
  ): Promise<void> => {
    const { rows, ids } = targetRows();
    // 客户端展开目录 → 才能按「在操作中包含隐藏的项目」过滤隐藏行
    const targets = compareTargetIdsWithOptions(rows, ids, {
      expandDirs: true,
      includeHidden: includeHiddenOverride ?? includeHidden,
    });
    // 明确选了东西却没有一个可比目标（如选中目录下的文件全被过滤隐藏）：
    // 空列表在引擎里是「比较全部已配对文件」，发出去就把范围放大了。
    if (ids.size > 0 && targets.length === 0) {
      setPickState(null);
      setNotice(S.folder.contentCompareNoComparable);
      return;
    }
    const method = methodOverride ?? effectiveDirCriteria(tab.sessionLink?.sessionId).contentMethod;
    const scopeLabel =
      targets.length > 0 ? F.contentCompareScopeSelected(targets.length) : F.contentCompareScopeAll;
    const onClose = () => setContentCompareState(null);
    if (!contentCompareSupported(getEngineCapabilities())) {
      setContentCompareState({
        method,
        scopeLabel,
        results: null,
        error: F.contentCompareUnsupported,
        onClose,
      });
      return;
    }
    setPickState(null);
    setContentCompareState({ method, scopeLabel, results: null, error: null, onClose });
    try {
      const result = await compareDirContent(
        buildCompareContentParams(cache.sessionId, targets, method),
      );
      // null = 旧引擎无该入口（能力位缺失或 METHOD_NOT_FOUND）：不得当成"已比较"
      setContentCompareState(
        result === null
          ? { method, scopeLabel, results: null, error: F.contentCompareUnsupported, onClose }
          : { method, scopeLabel, results: result.results, error: null, onClose },
      );
    } catch (err: unknown) {
      setContentCompareState({
        method,
        scopeLabel,
        results: null,
        error: F.contentCompareFailed(err instanceof Error ? err.message : String(err)),
        onClose,
      });
    }
  };

  // ---- 同步预设（dir/operate 计划预览 -> 确认执行） ----
  const openPreset = async (preset: SyncPreset): Promise<void> => {
    try {
      const paths = selectedCount > 0 ? [...selection.selected] : undefined;
      const result = await planOperations({
        sessionId: cache.sessionId,
        preset,
        paths,
      });
      setPlanState({
        presetLabel: SYNC_PRESET_LABELS[preset],
        plan: result.plan,
        onConfirm: () => {
          setPlanState(null);
          void doExecute(opsFromPlan(result.plan));
        },
        onCancel: () => setPlanState(null),
      });
    } catch (err: unknown) {
      setNotice(S.folder.opsExecuteFailed(err instanceof Error ? err.message : String(err)));
    }
  };

  // ---- 右键菜单（FR-DIR-060~066 子集） ----
  const buildContextMenu = (rowId: string): ContextMenuItem[] => {
    const { rows } = targetRows();
    const row = rows.find((r) => r.id === rowId);
    const sourceSide: Side | null = row ? (row.left ? 'left' : row.right ? 'right' : null) : null;
    const hasSource = (target: 'left' | 'right') => {
      if (!row) return false;
      if (target === 'left') return row.right != null;
      return row.left != null;
    };
    const sep: ContextMenuItem = { label: '', onSelect: () => {}, separator: true };
    const items: ContextMenuItem[] = [];
    if (row?.kind === 'dir') {
      items.push({
        label: expanded.has(rowId) ? S.folder.collapse : S.folder.expand,
        onSelect: () => toggleDir(row),
      });
      items.push(sep);
    }
    items.push({
      label: S.folder.ctxCopyToRight,
      disabled: !hasSource('right'),
      onSelect: () => runOps(commandOps('copyToRight'), S.folder.ctxCopyToRight),
    });
    items.push({
      label: S.folder.ctxCopyToLeft,
      disabled: !hasSource('left'),
      onSelect: () => runOps(commandOps('copyToLeft'), S.folder.ctxCopyToLeft),
    });
    items.push({
      label: S.folder.ctxMoveToRight,
      disabled: !hasSource('right'),
      onSelect: () => runOps(commandOps('moveToRight'), S.folder.ctxMoveToRight),
    });
    items.push({
      label: S.folder.ctxMoveToLeft,
      disabled: !hasSource('left'),
      onSelect: () => runOps(commandOps('moveToLeft'), S.folder.ctxMoveToLeft),
    });
    items.push({
      label: S.folder.ctxDelete,
      onSelect: () => runOps(commandOps('delete'), S.folder.ctxDelete),
    });
    items.push({
      label: S.folder.ctxTouch,
      disabled: !sourceSide || !row?.[otherSide(sourceSide)],
      onSelect: () => runOps(commandOps('touch'), S.folder.ctxTouch),
    });
    items.push(sep);
    // ---- FR-DIR-022 手动对齐（两步点选 / 解除） ----
    items.push({
      label: '手动对齐：以此行为起点（再点目标行）',
      disabled: alignBusy,
      onSelect: () => {
        const paneSide: 'left' | 'right' = ctxMenu?.side ?? sourceSide ?? 'left';
        setAlignPick({
          side: paneSide,
          key: rowKeyForSide(row!, paneSide),
          label: row?.name ?? rowId,
        });
        setNotice('请点击对侧窗格中要与之配对的文件行（Esc 取消）');
      },
    });
    if (alignPick) {
      items.push({
        label: `完成与「${alignPick.label}」的手动对齐`,
        disabled: alignBusy || alignPick.side === (ctxMenu?.side ?? sourceSide),
        onSelect: () => {
          const paneSide: 'left' | 'right' = ctxMenu?.side ?? sourceSide ?? 'right';
          if (row) void runManualAlign(alignPick, paneSide, row);
        },
      });
    }
    items.push({
      label: '解除手动对齐',
      disabled: alignBusy || !row?.left || !row?.right,
      onSelect: () => {
        if (row) void runManualUnalign(row);
      },
    });
    items.push(sep);
    // ---- P6b：快速比较（FR-DIR-013）/ 批量重命名（FR-DIR-064） ----
    const { ids: targetIds } = targetRows();
    const pickedFiles = rows.filter((r) => targetIds.has(r.id) && r.kind !== 'dir');
    items.push({
      label: F.quickCompare,
      disabled: pickedFiles.length === 0 || pickedFiles.length > 2,
      onSelect: () => openQuickCompare(),
    });
    items.push({
      label: F.batchRename,
      disabled: pickedFiles.length === 0 && !row,
      onSelect: () => openBatchRename(),
    });
    items.push({
      label: F.contentCompare,
      // 目录也可比（BC 语义：选中文件夹 → 递归比较其下所有文件）；
      // 未选中任何项时 = 比较全部已配对文件（引擎 ids 空语义）。
      disabled: false,
      onSelect: () => openContentComparePick(),
    });
    items.push(sep);
    // ---- P6b：复制文件名/完整路径/相对路径（FR-DIR-066） ----
    items.push({
      label: F.ctxCopyName,
      disabled: !row,
      onSelect: () => void copyRowText(F.ctxCopyName, (r) => r.name),
    });
    items.push({
      label: F.ctxCopyFullPath,
      disabled: !row,
      onSelect: () =>
        void copyRowText(F.ctxCopyFullPath, (r) => {
          const base = trimSlash(r.left ? folder.left : folder.right);
          return `${base}/${r.id}`;
        }),
    });
    items.push({
      label: F.ctxCopyRelPath,
      disabled: !row,
      onSelect: () => void copyRowText(F.ctxCopyRelPath, (r) => r.id),
    });
    items.push(sep);
    items.push({
      label: S.folder.ctxRename,
      disabled: !row,
      onSelect: () => {
        if (!row) return;
        setRenameState({
          currentName: row.name,
          onOk: (newName) => {
            setRenameState(null);
            runOps(commandOps('rename', { newName }), S.folder.ctxRename);
          },
          onCancel: () => setRenameState(null),
        });
      },
    });
    items.push({
      // D2：单文件编辑入口。地址必须取 leftPath/rightPath——平铺模式的 id 是
      // 显示消歧名、手动对齐时左右异名，都不能当文件地址（R3-03）。
      label: S.folder.ctxOpenInEditor,
      disabled: !row || row.kind !== 'file' || (!row.leftPath && !row.rightPath),
      onSelect: () => {
        if (!row) return;
        const rel = row.leftPath ?? row.rightPath;
        if (!rel) return;
        const base = trimSlash(row.leftPath ? folder.left : folder.right);
        void useShell.getState().openEditTab(`${base}/${rel}`);
      },
    });
    items.push({ label: S.folder.ctxRefresh, onSelect: () => void applyFilters({ rescan: true }) });
    return items;
  };

  // ---- 键盘：Ctrl/Cmd+A 全选本格（Space 标记走壳级 shortcutEngine → folderViewBus） ----
  const onPaneKeyDown = (side: PaneSide, e: React.KeyboardEvent): void => {
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'a') {
      e.preventDefault();
      setActiveSide(side);
      setSelection(selectAll(visibleIds), side);
    }
  };

  // ---- 单侧窗格：独立表头 + 独立横向滚动 + 独立选择集（FR-DIR-001/003） ----
  const renderPane = (side: PaneSide): React.ReactNode => {
    const scrollRef = side === 'left' ? leftScrollRef : rightScrollRef;
    const headRef = side === 'left' ? leftHeadRef : rightHeadRef;
    const sel = paneSel[side];
    return (
      <div
        className={`aic-dir-pane${activeSide === side ? ' active' : ''}${hoverSide === side ? ' drop-hover' : ''}`}
        data-side={side}
      >
        {/* BC：每一侧的基路径就在**自己这侧窗格的正上方**（地址栏 ⇄ 目录区一一对应） */}
        <div className="aic-dir-pane-path">
          <PathCombo
            side={side}
            value={folder[side]}
            entries={pathHistory[side]}
            onCommit={(p) => applyBasePath(side, p)}
          />
        </div>
        <div className="aic-dir-pane-head" ref={headRef}>
          <div className="aic-dir-grid" style={{ minWidth: PANE_MIN_WIDTH }}>
            {/* P6b：表头排序（FR-DIR-042）——两侧共用排序规格以保持行对齐 */}
            {paneColumns(side).map((col, i) => {
              const active = col.key !== null && sortSpec?.key === col.key;
              const arrow = active ? (sortSpec!.dir === 1 ? ' ▲' : ' ▼') : '';
              const style: React.CSSProperties = col.key
                ? {
                    cursor: 'pointer',
                    userSelect: 'none',
                    color: active ? 'var(--aic-text)' : undefined,
                  }
                : {};
              return (
                <span
                  key={col.label}
                  className={col.align}
                  style={style}
                  title={col.key ? F.sortHint : undefined}
                  onClick={() => col.key && headerSortClick(col.key)}
                >
                  {i === 0 ? `${SIDE_LABEL[side]} · ${col.label}` : col.label}
                  {arrow}
                </span>
              );
            })}
          </div>
        </div>

        <div
          className="aic-dir-scroll"
          ref={scrollRef}
          data-side={side}
          data-version={side === 'left' ? version : undefined}
          tabIndex={0}
          onKeyDown={(e) => onPaneKeyDown(side, e)}
          onFocus={() => setActiveSide(side)}
          onScroll={(e) => onPaneScroll(side, e.currentTarget)}
        >
          <div
            style={{
              height: virtualizer.getTotalSize(),
              position: 'relative',
              minWidth: PANE_MIN_WIDTH,
            }}
          >
            {items.map((item) => {
              const row = visibleRows[item.index];
              const present = row ? sidePresent(row, side) : false;
              const selected = row ? sel.selected.has(row.id) : false;
              return (
                <div
                  key={row?.id ?? item.key}
                  className={`aic-dir-row aic-dir-grid${selected ? ' selected' : ''}${row && !present ? ' missing' : ''}${alignPick && row && rowKeyForSide(row, side) === alignPick.key && side === alignPick.side ? ' aic-align-pick' : ''}`}
                  data-row-id={row?.id}
                  style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    width: '100%',
                    height: item.size,
                    transform: `translateY(${item.start}px)`,
                  }}
                  onClick={(e) => row && present && rowClick(side, row, e)}
                  onDoubleClick={() => {
                    if (Date.now() < alignSuppressOpenUntilRef.current) return;
                    if (row && present) openRow(row);
                  }}
                  onContextMenu={(e) => {
                    e.preventDefault();
                    if (!row || !present) return;
                    setActiveSide(side);
                    if (!sel.selected.has(row.id)) {
                      setSelection(
                        onRowClick(sel, row.id, { ctrl: false, shift: false }, visibleIds),
                        side,
                      );
                    }
                    setCtxMenu({ x: e.clientX, y: e.clientY, rowId: row.id, side });
                  }}
                >
                  {row && present ? (
                    <PaneRowCells
                      row={row}
                      side={side}
                      basePath={side === 'left' ? folder.left : folder.right}
                      depth={rowDepth(row.id)}
                      expanded={expanded.has(row.id)}
                      marked={marks.has(row.id)}
                      onToggleDir={() => toggleDir(row)}
                    />
                  ) : (
                    <>
                      <span className="aic-dir-cell" />
                      <span className="aic-dir-cell r" />
                      <span className="aic-dir-cell r" />
                    </>
                  )}
                </div>
              );
            })}
          </div>
        </div>
      </div>
    );
  };

  // ---- 中央 gutter：内容状态图标 + 左右复制箭头（源侧存在才可点） ----
  const renderGutter = (): React.ReactNode => (
    <div className="aic-dir-gutter">
      {/* 与两侧地址栏同高的一行：放「交换左右」（BC 的交换也在中间列） */}
      <div className="aic-dir-gutter-path">
        <SwapSidesButton onSwap={swapBaseSides} />
      </div>
      <div className="aic-dir-gutter-head" title={S.folder.contentCol}>
        {S.folder.contentCol}
      </div>
      <div
        className="aic-dir-gutter-scroll"
        ref={gutterScrollRef}
        onScroll={(e) => syncVertical('gutter', e.currentTarget)}
      >
        <div style={{ height: virtualizer.getTotalSize(), position: 'relative' }}>
          {items.map((item) => {
            const row = visibleRows[item.index];
            const vis = row ? statusVisual(row.status) : null;
            const dirs = row ? gutterCopyDirs(row) : null;
            return (
              <div
                key={row?.id ?? item.key}
                className="aic-dir-gutter-cell"
                style={{
                  position: 'absolute',
                  top: 0,
                  left: 0,
                  width: '100%',
                  height: item.size,
                  transform: `translateY(${item.start}px)`,
                }}
              >
                {row && vis && dirs && (
                  <>
                    <button
                      className="g-arrow"
                      disabled={!dirs.toLeft}
                      title={S.folder.ctxCopyToLeft}
                      onClick={() => runRowOp(row, 'copyToLeft', S.folder.ctxCopyToLeft)}
                    >
                      ◀
                    </button>
                    <span className={`aic-center-icon ${vis.centerClass}`} title={vis.label}>
                      {vis.centerGlyph}
                    </span>
                    <button
                      className="g-arrow"
                      disabled={!dirs.toRight}
                      title={S.folder.ctxCopyToRight}
                      onClick={() => runRowOp(row, 'copyToRight', S.folder.ctxCopyToRight)}
                    >
                      ▶
                    </button>
                  </>
                )}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );

  if (error) {
    return (
      <div className="aic-folder">
        <div className="aic-error-box">
          <b>文件夹比较打开失败</b>
          <pre>{error}</pre>
          <button onClick={() => setError(null)}>关闭</button>
        </div>
      </div>
    );
  }

  return (
    <div className="aic-folder">
      {/* BC 式工具栏（图标 + 图下文字，右侧过滤区） */}
      <FolderToolbar
        ready={ready}
        scanning={scanState === 'running'}
        displayPreset={displayPreset}
        flat={flat}
        suppress={suppress}
        markOnly={markOnly}
        filterText={filterText}
        appliedFilterText={appliedFilterText}
        onFilterTextChange={setFilterText}
        onFilterApply={(t) => {
          setAppliedFilterText(t);
          void applyFilters({ filterText: t });
        }}
        onFilterClear={() => {
          setFilterText('');
          setAppliedFilterText('');
          void applyFilters({ filterText: '' });
        }}
        onHome={() => useShell.getState().addHomeTab()}
        onOpenDisplay={(preset) => {
          setDisplayPreset(preset);
          void applyFilters({ display: preset });
        }}
        onSetFlat={(next) => {
          setFlat(next);
          void applyFilters({ flat: next });
        }}
        onOpenRules={() =>
          useShell
            .getState()
            .openSettings({ page: 'compare', kind: 'folder-compare', sessionTabId: tab.id })
        }
        onToggleSuppress={() => {
          const next = !suppress;
          setSuppress(next);
          void applyFilters({ suppress: next });
        }}
        onToggleMarkOnly={() => setMarkOnly((v) => !v)}
        onExpandAll={() => void expandAllLazy()}
        onCollapseAll={() => {
          expandGeneration.current++;
          setExpanded(collapseAll());
        }}
        onSwapSides={swapBaseSides}
        onRefresh={() => restartFolderCompare(tab.id)}
        onStop={() => cancelEngineSession(cache.sessionId)}
        sessionMenu={[
          { key: 'newTab', label: '新建标签页', onClick: () => useShell.getState().addHomeTab() },
          {
            key: 'newWindow',
            label: '新建窗口',
            onClick: () => useShell.getState().openNewWindow(),
          },
          {
            key: 'save',
            label: '保存会话',
            onClick: () => void useShell.getState().saveSessionForTab(tab.id),
          },
          {
            key: 'saveAs',
            label: '会话另存为…',
            onClick: () => useShell.getState().saveAsForTab(tab.id),
          },
        ]}
        copyMenu={[
          {
            key: 'toLeft',
            label: S.folder.ctxCopyToLeft,
            onClick: () => runOps(commandOps('copyToLeft'), S.folder.ctxCopyToLeft),
          },
          {
            key: 'toRight',
            label: S.folder.ctxCopyToRight,
            onClick: () => runOps(commandOps('copyToRight'), S.folder.ctxCopyToRight),
          },
          { key: 'sep1', label: '', sep: true },
          { key: 'h', label: S.folder.syncTitle, header: true },
          ...SYNC_PRESETS.map((preset) => ({
            key: preset,
            label: SYNC_PRESET_LABELS[preset],
            onClick: () => void openPreset(preset),
          })),
        ]}
        selectMenu={[
          {
            key: 'all',
            label: S.folder.selectAll,
            onClick: () => setSelection(selectAll(visibleIds)),
          },
          {
            key: 'invert',
            label: S.folder.invertSel,
            onClick: () => setSelection(invertSelection(selection, visibleIds)),
          },
          {
            key: 'clear',
            label: S.folder.clearSel,
            onClick: () => setSelection(clearSelection()),
          },
          { key: 'sep1', label: '', sep: true },
          {
            key: 'mark',
            label: markCount > 0 ? `${F.markOnly} (${markCount})` : F.markOnly,
            onClick: () => setMarkOnly((v) => !v),
          },
          ...EDIT_MENU_ITEMS.filter((mi) => !mi.sep).map((mi) => ({
            key: mi.key,
            label: mi.label,
            onClick: () => applyEditCommand(mi.cmd!, mi.label),
          })),
        ]}
        fileMenu={[
          {
            key: 'compare',
            label: F.contentCompare,
            onClick: () => openContentComparePick(),
          },
          {
            key: 'quick',
            label: F.quickCompare,
            onClick: () => openQuickCompare(),
          },
          {
            key: 'report',
            label: '会话报告',
            onClick: () => useShell.getState().openReportDialog(),
          },
        ]}
      />
      {alignPick && (
        <div
          className="aic-align-pick-banner"
          style={{
            padding: '4px 10px',
            fontSize: 12,
            display: 'flex',
            gap: 8,
            alignItems: 'center',
          }}
        >
          <span>
            手动对齐模式：已选 {alignPick.side === 'left' ? '左侧' : '右侧'}「{alignPick.label}
            」，请点击另一侧窗格中的目标文件行（Esc 取消）
          </span>
          <button className="nav" onClick={() => setAlignPick(null)}>
            取消
          </button>
        </div>
      )}

      {/* 操作结果反馈条（OP-002 部分成功语义） */}
      {running != null && (
        <div className="aic-ops-result">
          <span className="aic-progress">
            <span className="bar">
              <i />
            </span>
            {S.folder.opsRunning(running)}
          </span>
        </div>
      )}
      {execReport && running == null && (
        <>
          <div className={`aic-ops-result${execReport.failed > 0 ? ' has-failed' : ''}`}>
            <span>{S.folder.opsDone(execReport.ok, execReport.failed, execReport.skipped)}</span>
            <button className="detail-toggle" onClick={() => setShowDetail((v) => !v)}>
              {S.folder.opsDetail}
            </button>
            <button className="close" onClick={() => setExecReport(null)}>
              {S.folder.opsClose}
            </button>
          </div>
          {showDetail && (
            <div className="aic-ops-detail">
              {execReport.details.map((d, i) => (
                <div key={`${d.path}-${i}`}>
                  <span className={`st-${d.status}`}>{d.status}</span>{' '}
                  {S.folder
                    .opsDetailItem('', d.kind, d.path, d.detail ?? null)
                    .replace('[undefined] ', '')}
                </div>
              ))}
            </div>
          )}
        </>
      )}

      {/* BC 双窗格 + 中央 gutter（FR-DIR-001）：行按名称对齐，纵向滚动三列同步 */}
      <div className="aic-dir-body">
        {renderPane('left')}
        {renderGutter()}
        {renderPane('right')}
      </div>

      {/* BC 式状态条（比较统计）：地址栏只管路径，对比信息放这里 */}
      <div className="aic-dir-statusbar">
        {ready ? (
          <DirStatsBar snapshot={cache.getStats()} />
        ) : (
          <span style={{ color: 'var(--aic-text-dim)' }}>{S.engine.connecting}</span>
        )}
      </div>

      {/* BC 式底部操作日志 */}
      <DirLogPanel entries={logEntries} onClear={() => setLogEntries([])} />

      {ctxMenu && (
        <ContextMenu
          x={ctxMenu.x}
          y={ctxMenu.y}
          items={buildContextMenu(ctxMenu.rowId)}
          onClose={() => setCtxMenu(null)}
        />
      )}
      {confirmState && <ConfirmOpsDialog state={confirmState} />}
      {planState && <PlanPreviewDialog state={planState} />}
      {renameState && <RenameDialog state={renameState} />}
      {batchRenameState && <BatchRenameDialog state={batchRenameState} />}
      {quickCompareState && <QuickCompareDialog state={quickCompareState} />}
      {pickState && <ContentComparePickDialog state={pickState} />}
      {contentCompareState && <ContentCompareDialog state={contentCompareState} />}
    </div>
  );

  function openRow(row: DirRow): void {
    if (row.kind === 'dir') {
      toggleDir(row);
      return;
    }
    void openChild(tab.id, row);
  }
}

/**
 * 单侧行渲染（P6 + P6b + 双窗格）：目录展开箭头 + 名称缩进 + 抑制青绿
 * （FR-DIR-035）+ 标记橙色角标（P6b 空格标记；与抑制徽标并存）。
 * 只渲染本侧的 名称/大小/已修改 三列；缺侧由调用方整行留白。
 * suppressed 行整行青绿色 + 徽标；hidden 行不进入 visibleRows（dirTree 过滤）。
 */
function PaneRowCells({
  row,
  side,
  basePath,
  depth,
  expanded,
  marked,
  onToggleDir,
}: {
  row: DirRow;
  side: PaneSide;
  /** 该侧的基路径（拼出行的绝对路径 → 取系统图标） */
  basePath: string;
  depth: number;
  expanded: boolean;
  marked: boolean;
  onToggleDir(): void;
}) {
  const vis = statusVisual(row.status);
  const info = row[side];
  const isDir = row.kind === 'dir';
  // 该侧的真实相对路径（寻址用；平铺模式下 id 不是路径）
  const rowPath = side === 'left' ? row.leftPath : row.rightPath;
  const isSuppressed = row.suppressed;
  const nameClass = isSuppressed ? 'aic-status-filtered' : toneClass(vis.tone);
  return (
    <>
      <span
        className={`aic-dir-cell name ${nameClass}`}
        title={`${SIDE_LABEL[side]} ${row.id} · ${marked ? `${F.markedBadge} · ` : ''}${isSuppressed ? `${S.folder.suppressedBadge} · ` : ''}${vis.label}`}
        style={{ paddingLeft: 12 + depth * 18 }}
      >
        <span
          className={`aic-dir-caret${isDir ? '' : ' empty'}`}
          onClick={(e) => {
            e.stopPropagation();
            onToggleDir();
          }}
        >
          {/* Finder 同款：细折角箭头（此前是实心三角字符） */}
          {isDir && <DirCaret open={expanded} />}
        </span>
        <span className="aic-dir-name">
          {/* BC：目录 = 文件夹图标，文件 = 文档图标（此前所有行都是同一个圆点）；
              有系统图标时用系统的（macOS Finder 同款：按文件类型给图标） */}
          <SystemRowIcon
            path={rowPath ? joinPath(basePath, rowPath) : null}
            kind={row.kind}
            open={isDir && expanded}
          />
          <span className="fname">{row.name}</span>
          {marked && <span style={markBadgeStyle}>{F.markedBadge}</span>}
          {isSuppressed && <span className="sup-badge">{S.folder.suppressedBadge}</span>}
        </span>
      </span>
      <span className="aic-dir-cell mono r">{formatSize(info?.size)}</span>
      <span className="aic-dir-cell mono r">{formatTime(info?.mtimeMs)}</span>
    </>
  );
}
