import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  closeSession,
  getEngineCapabilities,
  newSessionId,
  openTableIdempotent,
  tableSections,
  trackSession,
  untrackSession,
} from '../../ipc/engineProcess';
import type { TableOptionsSpec } from '../../protocol/generated/TableOptionsSpec';
import { S } from '../../strings';
import { useShell, type Tab } from '../../shell/store';
import {
  buildTableOptionsSpec,
  filterTableRows,
  optionFormFromSpec,
  type TableDisplayFilter,
  type TableOptionForm,
} from './tableOptionsModel';

/**
 * 表格比较视图（FR-TBL-001~004）：
 * 比较列双栏网格（左/右单元格并排）、行类别点、选项重开、显示过滤与差异导航。
 */

interface TableRow {
  kind: 'same' | 'changed' | 'added' | 'removed';
  left: number | null;
  right: number | null;
  important: boolean;
  cells: Array<{ left: string | null; right: string | null; status: string }>;
}

/** 行类别 -> 沟槽点样式 */
export function rowDot(kind: string, important: boolean): { cls: string; title: string } {
  switch (kind) {
    case 'changed':
      return important
        ? { cls: 'dot-red', title: S.table.dotChanged }
        : { cls: 'dot-blue', title: S.table.dotUnimportant };
    case 'added':
      return { cls: 'dot-green', title: S.table.dotAdded };
    case 'removed':
      return { cls: 'dot-gray', title: S.table.dotRemoved };
    default:
      return { cls: 'dot-none', title: '' };
  }
}

/** 单元格状态 -> CSS 类 */
export function cellCls(status: string): string {
  switch (status) {
    case 'importantDiff':
      return 'cell-important';
    case 'unimportantDiff':
      return 'cell-unimportant';
    case 'leftOnly':
    case 'rightOnly':
      return 'cell-oneside';
    default:
      return '';
  }
}

/** 统计栏格式化 */
export function formatSummary(s: {
  sameRows: number;
  changedRows: number;
  addedRows: number;
  removedRows: number;
  unimportantRows: number;
}): string {
  return `${s.sameRows} 同 / ${s.changedRows} 异 / ${s.addedRows} 加 / ${s.removedRows} 删 / ${s.unimportantRows} 蓝点`;
}

const PAGE = 200;
/** 过滤模式下全量拉取的行数安全上限（超出部分提示用户） */
const MAX_FULL_ROWS = 100_000;

export function TableCompareView({
  tab,
}: {
  tab: Tab & {
    kind: 'table';
    table: { left: string; right: string; sessionId: string; options?: TableOptionsSpec | null };
  };
}) {
  const [activeSessionId, setActiveSessionId] = useState(tab.table.sessionId);
  const [options, setOptions] = useState<TableOptionsSpec | null>(tab.table.options ?? null);
  const [optForm, setOptForm] = useState<TableOptionForm>(() =>
    optionFormFromSpec(tab.table.options),
  );
  const [optPanelOpen, setOptPanelOpen] = useState(false);
  const [reopening, setReopening] = useState(false);

  const [columns, setColumns] = useState<
    Array<{ name: string; ty: string; left: number | null; right: number | null }>
  >([]);
  const [rows, setRows] = useState<TableRow[]>([]);
  const [summary, setSummary] = useState<{
    sameRows: number;
    changedRows: number;
    addedRows: number;
    removedRows: number;
    unimportantRows: number;
  } | null>(null);
  const [rowCount, setRowCount] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [filter, setFilter] = useState<TableDisplayFilter>('all');
  const [allLoaded, setAllLoaded] = useState(false);
  const [diffCursor, setDiffCursor] = useState(-1);
  const loadingRef = useRef(false);
  const loadAllGenRef = useRef(0);
  const loadAllActiveRef = useRef(false);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const openedRef = useRef<string | null>(null);

  const loadPage = useCallback(
    async (offset: number): Promise<TableRow[]> => {
      const r = await tableSections({ sessionId: activeSessionId, offset, count: PAGE });
      return r.rows;
    },
    [activeSessionId],
  );

  // 按 activeSessionId + options 幂等打开会话
  useEffect(() => {
    let disposed = false;
    setReady(false);
    setRows([]);
    setAllLoaded(false);
    setDiffCursor(-1);
    openedRef.current = activeSessionId;
    openTableIdempotent({
      sessionId: activeSessionId,
      left: tab.table.left,
      right: tab.table.right,
      emptySide: tab.table.emptySide,
      options,
    })
      .then((opened) => {
        if (disposed || openedRef.current !== activeSessionId) return;
        trackSession(activeSessionId, 'table', {
          left: tab.table.left,
          right: tab.table.right,
          emptySide: tab.table.emptySide,
          options,
        });
        setColumns(opened.columns);
        setRowCount(opened.rowCount);
        setSummary(opened.summary);
        setError(null);
        setReady(true);
      })
      .catch((err) => {
        if (!disposed) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      disposed = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSessionId]);

  useEffect(() => {
    if (!ready) return;
    let disposed = false;
    loadPage(0)
      .then((first) => {
        if (!disposed) setRows(first);
      })
      .catch((err) => {
        if (!disposed) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      disposed = true;
    };
  }, [ready, loadPage]);

  const onScroll = useCallback(() => {
    const host = hostRef.current;
    if (!host || loadingRef.current || loadAllActiveRef.current || allLoaded) return;
    if (rows.length >= rowCount) return;
    if (host.scrollTop + host.clientHeight < host.scrollHeight - 200) return;
    loadingRef.current = true;
    loadPage(rows.length)
      .then((next) => {
        setRows((prev) => [...prev, ...next]);
        loadingRef.current = false;
      })
      .catch(() => {
        loadingRef.current = false;
      });
  }, [rows.length, rowCount, loadPage, allLoaded]);

  // 非“全部”过滤下拉齐所有分页（按代际隔离并发：任何时刻最新代际都会独立完整拉取并写状态，
  // 旧代际看到代际号过期即退出，绝不会出现旧循环取消+新循环早退导致的永久残缺）。
  useEffect(() => {
    if (!ready || filter === 'all' || allLoaded) return;
    const myGen = ++loadAllGenRef.current;
    loadAllActiveRef.current = true;
    void (async () => {
      try {
        const fetched: TableRow[] = [];
        let offset = 0;
        while (offset < rowCount && offset < MAX_FULL_ROWS) {
          if (loadAllGenRef.current !== myGen) return;
          const next = await loadPage(offset);
          if (next.length === 0) break;
          fetched.push(...next);
          offset += next.length;
        }
        if (loadAllGenRef.current === myGen) {
          setRows(fetched);
          setAllLoaded(true);
          setDiffCursor(-1);
        }
      } catch (err) {
        if (loadAllGenRef.current === myGen) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (loadAllGenRef.current === myGen) loadAllActiveRef.current = false;
      }
    })();
    return () => {
      if (loadAllGenRef.current === myGen) loadAllGenRef.current += 1;
    };
  }, [ready, filter, allLoaded, rowCount, loadPage]);

  const applyOptions = async () => {
    if (reopening) return;
    const prevId = activeSessionId;
    const nextId = newSessionId('table');
    setReopening(true);
    setError(null);
    try {
      // 先以新句柄试开，失败不影响当前已打开的表格
      const spec = buildTableOptionsSpec(optForm);
      const opened = await openTableIdempotent({
        sessionId: nextId,
        left: tab.table.left,
        right: tab.table.right,
        emptySide: tab.table.emptySide,
        options: spec,
      });
      // 记录已试开句柄，避免 effect 重复 close→reopen
      trackSession(nextId, 'table', {
        left: tab.table.left,
        right: tab.table.right,
        emptySide: tab.table.emptySide,
        options: spec,
      });
      void closeSession({ sessionId: prevId }).catch(() => {});
      untrackSession(prevId);
      openedRef.current = nextId;
      setColumns(opened.columns);
      setRowCount(opened.rowCount);
      setSummary(opened.summary);
      setRows([]);
      setReady(false);
      setOptions(spec);
      setActiveSessionId(nextId);
      setFilter('all');
      setAllLoaded(false);
      useShell.setState((st) => ({
        windows: st.windows.map((w) => ({
          ...w,
          tabs: w.tabs.map((t) =>
            t.id === tab.id && t.table
              ? { ...t, table: { ...t.table, sessionId: nextId, options: spec } }
              : t,
          ),
        })),
      }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setReopening(false);
    }
  };

  const visibleRows = useMemo(() => filterTableRows(rows, filter), [rows, filter]);
  const diffIndices = useMemo(
    () => visibleRows.map((r, i) => (r.kind !== 'same' ? i : -1)).filter((i) => i >= 0),
    [visibleRows],
  );

  const gotoDiff = (delta: number) => {
    if (diffIndices.length === 0) return;
    const nextPos =
      diffCursor < 0
        ? delta > 0
          ? 0
          : diffIndices.length - 1
        : (diffCursor + delta + diffIndices.length) % diffIndices.length;
    setDiffCursor(nextPos);
    const vrow = diffIndices[nextPos];
    hostRef.current
      ?.querySelector(`[data-tbl-vrow="${vrow}"]`)
      ?.scrollIntoView?.({ block: 'center' });
  };

  const statsText = useMemo(() => (summary ? formatSummary(summary) : ''), [summary]);

  return (
    <div className="aic-table">
      <div className="aic-table-toolbar" style={{ flexWrap: 'wrap', gap: 6 }}>
        <span className="aic-table-title">
          {S.table.title}: {tab.title.replace('表格比较：', '')}
        </span>
        {!getEngineCapabilities()?.tableCompare && (
          <span className="aic-table-cap">（mock 演示数据）</span>
        )}
        <span className="meta">显示</span>
        <select
          aria-label="表格显示过滤"
          className="aic-mini-select"
          value={filter}
          onChange={(e) => setFilter(e.target.value as TableDisplayFilter)}
        >
          <option value="all">全部行</option>
          <option value="diff">仅差异</option>
          <option value="important">仅重要差异</option>
          <option value="same">仅相同</option>
        </select>
        <button className="nav" disabled={diffIndices.length === 0} onClick={() => gotoDiff(-1)}>
          上一处差异
        </button>
        <button className="nav" disabled={diffIndices.length === 0} onClick={() => gotoDiff(1)}>
          下一处差异
        </button>
        <button
          className={`nav${optPanelOpen ? ' on' : ''}`}
          onClick={() => setOptPanelOpen((v) => !v)}
        >
          比较选项
        </button>
      </div>
      {optPanelOpen && (
        <div
          className="aic-table-toolbar"
          style={{ flexWrap: 'wrap', gap: 8, fontSize: 12, padding: '4px 8px' }}
        >
          <label>
            分隔符
            <input
              type="text"
              style={{ width: 44 }}
              value={optForm.delimiter}
              onChange={(e) => setOptForm({ ...optForm, delimiter: e.target.value })}
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={optForm.hasHeader}
              onChange={(e) => setOptForm({ ...optForm, hasHeader: e.target.checked })}
            />
            首行表头
          </label>
          <label>
            列对齐
            <select
              value={optForm.columnAlign}
              onChange={(e) =>
                setOptForm({
                  ...optForm,
                  columnAlign: e.target.value as TableOptionForm['columnAlign'],
                })
              }
            >
              <option value="none">按位置</option>
              <option value="byLeftName">按左侧列名</option>
              <option value="byRightName">按右侧列名</option>
            </select>
          </label>
          <label>
            行对齐
            <select
              value={optForm.rowAlign}
              onChange={(e) =>
                setOptForm({ ...optForm, rowAlign: e.target.value as TableOptionForm['rowAlign'] })
              }
            >
              <option value="unaligned">按行号位置</option>
              <option value="standard">标准（Myers）</option>
            </select>
          </label>
          <label>
            键列(0起)
            <input
              type="text"
              style={{ width: 72 }}
              placeholder="如 0,1"
              value={optForm.keyColumnsText}
              onChange={(e) => setOptForm({ ...optForm, keyColumnsText: e.target.value })}
            />
          </label>
          <label>
            偏斜容差
            <input
              type="number"
              min={0}
              style={{ width: 52 }}
              value={optForm.skewTolerance}
              onChange={(e) =>
                setOptForm({ ...optForm, skewTolerance: Math.max(0, Number(e.target.value) || 0) })
              }
            />
          </label>
          <label>
            <input
              type="checkbox"
              checked={optForm.caseUnimportant}
              onChange={(e) => setOptForm({ ...optForm, caseUnimportant: e.target.checked })}
            />
            忽略大小写
          </label>
          <label>
            空白
            <select
              value={optForm.whitespace}
              onChange={(e) =>
                setOptForm({
                  ...optForm,
                  whitespace: e.target.value as TableOptionForm['whitespace'],
                })
              }
            >
              <option value="significant">重要</option>
              <option value="ignoreAmount">忽略数量</option>
              <option value="ignoreAll">忽略全部</option>
            </select>
          </label>
          <label>
            数值容差
            <input
              type="number"
              min={0}
              step="any"
              style={{ width: 68 }}
              value={optForm.numericTolerance}
              onChange={(e) =>
                setOptForm({
                  ...optForm,
                  numericTolerance: Math.max(0, Number(e.target.value) || 0),
                })
              }
            />
          </label>
          <button className="nav" disabled={reopening} onClick={() => void applyOptions()}>
            {reopening ? '应用中…' : '应用并重比'}
          </button>
        </div>
      )}
      {error && (
        <div className="aic-table-error" style={{ padding: '2px 8px' }}>
          {S.table.loadFail}: {error}
        </div>
      )}
      {summary && (
        <div className="aic-table-stats">
          {statsText}
          {filter !== 'all' && !allLoaded && '（正在加载剩余行以完整过滤…）'}
          {filter !== 'all' &&
            rows.length >= MAX_FULL_ROWS &&
            `（已达 ${MAX_FULL_ROWS} 行加载上限）`}
        </div>
      )}
      <div className="aic-table-grid" ref={hostRef} onScroll={onScroll}>
        <table className="aic-table-inner">
          <thead>
            <tr>
              <th className="aic-table-gutter" />
              {columns.map((c, i) => (
                <th key={i} colSpan={2} title={`${c.ty} 列`}>
                  {c.name}
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {visibleRows.map((row, i) => {
              const dot = rowDot(row.kind, row.important);
              const isCur = diffCursor >= 0 && diffIndices[diffCursor] === i;
              return (
                <tr
                  key={i}
                  data-tbl-vrow={i}
                  className={`aic-table-row kind-${row.kind}`}
                  style={isCur ? { outline: '1px solid #4a90e2' } : undefined}
                >
                  <td className={`aic-table-gutter ${dot.cls}`} title={dot.title} />
                  {row.cells.map((cell, ci) => (
                    <FragmentCell
                      key={ci}
                      left={cell.left}
                      right={cell.right}
                      status={cell.status}
                    />
                  ))}
                </tr>
              );
            })}
            {rows.length < rowCount && filter === 'all' && (
              <tr>
                <td className="aic-table-loading" colSpan={columns.length * 2 + 1}>
                  {S.table.loading}
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </div>
  );
}

function FragmentCell({
  left,
  right,
  status,
}: {
  left: string | null;
  right: string | null;
  status: string;
}) {
  const cls = cellCls(status);
  return (
    <>
      <td className={cls}>{left ?? ''}</td>
      <td className={cls}>{right ?? ''}</td>
    </>
  );
}
