import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  getEngineCapabilities,
  hexBytes,
  openHexIdempotent,
  trackSession,
} from '../../ipc/engineProcess';
import { S } from '../../strings';
import type { HexAlignMode } from '../../protocol/generated/HexAlignMode';
import { filterHexLines, hexLineHasDiff, type HexDisplayFilter } from './hexFilterModel';
import type { Tab } from '../../shell/store';

/**
 * 十六进制比较视图（P14 消费 hex/open|bytes，FR-HEX）。
 *
 * BC 语义：左右双栏 16 字节/行（地址 + hex 对 + ASCII 侧栏）、
 * 逐字节状态着色（=同/x 变/+插/-删）、滚动分页（4096 字节/页）、统计栏、
 * 偏移跳转输入。
 */

interface HexLine {
  addr: number;
  hex: string;
  ascii: string;
  status: string;
}

interface Summary {
  sameBytes: number;
  changedBytes: number;
  insertedBytes: number;
  deletedBytes: number;
}

/** 单页字节预算（引擎单页上限 4096B = 256 行） */
const PAGE_BYTES = 4096;
/** 每行 16 字节 */
const ROW_BYTES = 16;

/** 逐字节状态字符 -> 着色类（= 同/x 变/+ 插/- 删；纯函数可测） */
export function statusCharCls(c: string): string {
  switch (c) {
    case 'x':
      return 'hx-changed';
    case '+':
      return 'hx-inserted';
    case '-':
      return 'hx-deleted';
    default:
      return 'hx-same';
  }
}

/** 状态字符统计（测试锚点） */
export function countStatus(status: string): {
  same: number;
  changed: number;
  inserted: number;
  deleted: number;
} {
  let same = 0;
  let changed = 0;
  let inserted = 0;
  let deleted = 0;
  for (const c of status) {
    if (c === 'x') changed++;
    else if (c === '+') inserted++;
    else if (c === '-') deleted++;
    else same++;
  }
  return { same, changed, inserted, deleted };
}

/** 渲染一行 hex 单元格数组（hex 对 + 每字节着色 span 数据；纯函数可测） */
export function hexRowCells(line: HexLine): Array<{ text: string; cls: string }> {
  const texts = line.hex.split(' ');
  return texts.map((text, i) => ({
    text,
    cls: statusCharCls(line.status[i] ?? '='),
  }));
}

const MAX_FILTER_BYTES = 2 * 1024 * 1024;

function HexPane({
  side,
  sessionId,
  total,
  jumpTo,
  gen,
  filterMode = 'all',
  navRequest = null,
}: {
  side: 'left' | 'right';
  sessionId: string;
  total: number;
  jumpTo: number | null;
  filterMode?: HexDisplayFilter;
  navRequest?: { dir: number; seq: number } | null;
  /** open 成功代际：幂等 open 会 close→reopen，分页必须等会话就绪后再拉 */
  gen: number;
}) {
  const [lines, setLines] = useState<HexLine[]>([]);
  const [loading, setLoading] = useState(false);
  const [done, setDone] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const hostRef = useRef<HTMLDivElement | null>(null);
  const offsetRef = useRef(0);
  // 分页在途标记放 ref：loading 是 state，进 useCallback 依赖会重建闭包，
  // 而滚动回调持有的旧闭包读到恒为 false 的 loading → 并发同 offset 拉页 → 重复行 + 偏移漂移
  const inFlightRef = useRef(false);
  const doneRef = useRef(false);
  // UI-04：分页与跳转共用请求代际。跳转/换会话会重置 offset 与列表，
  // 在途旧请求的迟到应答若仍落地，会把旧页拼进新页（地址错位、偏移漂移）。
  // 代际不符的应答（含错误）一律丢弃；重置方接管 inFlight 所有权。
  const reqGenRef = useRef(0);
  const navCursorRef = useRef(-1);
  const lastHandledNavSeqRef = useRef(0);

  const visibleLines = useMemo(() => filterHexLines(lines, filterMode), [lines, filterMode]);

  useEffect(() => {
    if (!navRequest || navRequest.seq === lastHandledNavSeqRef.current) return;
    lastHandledNavSeqRef.current = navRequest.seq;
    const diffPos = visibleLines
      .map((l, i) => (hexLineHasDiff(l.status) ? i : -1))
      .filter((i) => i >= 0);
    if (diffPos.length === 0) return;
    const cur = navCursorRef.current;
    const nextPos =
      cur < 0
        ? navRequest.dir > 0
          ? 0
          : diffPos.length - 1
        : (cur + navRequest.dir + diffPos.length) % diffPos.length;
    navCursorRef.current = nextPos;
    const target = diffPos[nextPos];
    hostRef.current
      ?.querySelector(`[data-hex-idx="${target}"]`)
      ?.scrollIntoView({ block: 'center' });
  }, [navRequest, visibleLines]);

  const loadNext = useCallback(async () => {
    if (inFlightRef.current || doneRef.current) return;
    inFlightRef.current = true;
    const g = reqGenRef.current;
    setLoading(true);
    try {
      const r = await hexBytes({ sessionId, side, offset: offsetRef.current, length: PAGE_BYTES });
      if (g !== reqGenRef.current) return;
      setLines((prev) => [...prev, ...r.lines]);
      offsetRef.current += r.lines.length * ROW_BYTES;
      if (r.done || r.lines.length === 0) {
        doneRef.current = true;
        setDone(true);
      }
    } catch (err) {
      if (g !== reqGenRef.current) return;
      // 会话被关/传输断开：停在当前页并给出原因，不得变成未捕获 rejection
      doneRef.current = true;
      setDone(true);
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (g === reqGenRef.current) {
        inFlightRef.current = false;
        setLoading(false);
      }
    }
  }, [sessionId, side]);

  // 非“全部”过滤自动拉取后续页（上限 2 MiB），保证过滤的是全局而非仅首屏
  useEffect(() => {
    if (filterMode === 'all' || done || loading) return;
    if (lines.length * ROW_BYTES >= MAX_FILTER_BYTES) return;
    void loadNext();
  }, [filterMode, done, loading, lines.length, loadNext]);

  useEffect(() => {
    reqGenRef.current += 1;
    inFlightRef.current = false;
    offsetRef.current = 0;
    doneRef.current = false;
    setLines([]);
    setDone(false);
    setError(null);
    void loadNext();
  }, [sessionId, side, gen, loadNext]);

  // 偏移跳转：重置分页从对齐行首重拉（与分页共用代际/单飞行）
  useEffect(() => {
    if (jumpTo === null) return;
    const aligned = Math.floor(jumpTo / ROW_BYTES) * ROW_BYTES;
    reqGenRef.current += 1;
    const g = reqGenRef.current;
    inFlightRef.current = true;
    offsetRef.current = aligned;
    doneRef.current = false;
    setLines([]);
    setDone(false);
    setError(null);
    void hexBytes({ sessionId, side, offset: aligned, length: PAGE_BYTES })
      .then((r) => {
        if (g !== reqGenRef.current) return;
        setLines(r.lines);
        offsetRef.current = aligned + r.lines.length * ROW_BYTES;
        if (r.done) {
          doneRef.current = true;
          setDone(true);
        }
        inFlightRef.current = false;
        // 已从 aligned 重拉整页，jumpTo 所在行必为本页第 0 行
        requestAnimationFrame(() => {
          hostRef.current?.querySelector('[data-row="0"]')?.scrollIntoView({ block: 'start' });
        });
      })
      .catch((err) => {
        if (g !== reqGenRef.current) return;
        doneRef.current = true;
        setDone(true);
        setError(err instanceof Error ? err.message : String(err));
        inFlightRef.current = false;
      });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [jumpTo]);

  const onScroll = useCallback(() => {
    const host = hostRef.current;
    if (!host) return;
    if (host.scrollTop + host.clientHeight >= host.scrollHeight - 60) void loadNext();
  }, [loadNext]);

  return (
    <div className="aic-hex-pane" ref={hostRef} onScroll={onScroll} data-side={side}>
      <table className="aic-hex-inner">
        <tbody>
          {visibleLines.map((line, i) => {
            const cells = hexRowCells(line);
            return (
              <tr key={line.addr} data-row={i} data-hex-idx={i}>
                <td className="hx-addr">{line.addr.toString(16).padStart(8, '0')}</td>
                {cells.map((c, k) => (
                  <td key={k} className={`hx-byte ${c.cls}`}>
                    {c.text}
                  </td>
                ))}
                <td className="hx-ascii">{line.ascii}</td>
              </tr>
            );
          })}
          {!done && loading && (
            <tr>
              <td colSpan={18} className="hx-loading">
                {S.hex.loading}
              </td>
            </tr>
          )}
          {error && (
            <tr>
              <td colSpan={18} className="hx-loading">
                {S.hex.loadFail}: {error}
              </td>
            </tr>
          )}
        </tbody>
      </table>
      <span className="aic-hex-total" style={{ display: 'none' }}>
        {total}
      </span>
    </div>
  );
}

export function HexCompareView({
  tab,
}: {
  tab: Tab & { kind: 'hex'; hex: { left: string; right: string; sessionId: string } };
}) {
  const [summary, setSummary] = useState<Summary | null>(null);
  const [sizes, setSizes] = useState<{ leftSize: number; rightSize: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [jumpTo, setJumpTo] = useState<number | null>(null);
  const [jumpInput, setJumpInput] = useState('');
  // 幂等 open 在会话已存在时会 close→reopen；分页若先于 open 就绪发出会撞 410，
  // 故 HexPane 等到 open 成功（代际 +1）才挂载/重拉
  const [openGen, setOpenGen] = useState(0);
  const [alignMode, setAlignMode] = useState<HexAlignMode>('full');
  const [filterMode, setFilterMode] = useState<HexDisplayFilter>('all');
  const [navRequest, setNavRequest] = useState<{ dir: number; seq: number } | null>(null);
  const openOptions = useMemo(() => ({ alignMode }), [alignMode]);

  useEffect(() => {
    let disposed = false;
    openHexIdempotent({
      sessionId: tab.hex.sessionId,
      left: tab.hex.left,
      right: tab.hex.right,
      emptySide: tab.hex.emptySide,
      options: openOptions,
    })
      .then((r) => {
        if (!disposed) {
          trackSession(tab.hex.sessionId, 'hex', {
            left: tab.hex.left,
            right: tab.hex.right,
            emptySide: tab.hex.emptySide,
            options: openOptions,
          });
          setSummary(r.summary);
          setSizes({ leftSize: r.leftSize, rightSize: r.rightSize });
          setOpenGen((g) => g + 1);
        }
      })
      .catch((err) => {
        if (!disposed) setError(err instanceof Error ? err.message : String(err));
      });
    return () => {
      disposed = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tab.hex.sessionId, alignMode]);

  const doJump = () => {
    const n = Number.parseInt(jumpInput.replace(/^0x/i, ''), 16);
    if (!Number.isNaN(n)) setJumpTo(n);
  };

  if (error) {
    return (
      <div className="aic-hex-error">
        {S.hex.loadFail}: {error}
      </div>
    );
  }

  return (
    <div className="aic-hex">
      <div className="aic-hex-toolbar">
        <span className="aic-hex-title">
          {S.hex.title}: {tab.title.replace('十六进制比较：', '')}
        </span>
        {!getEngineCapabilities()?.hexCompare && (
          <span className="aic-hex-cap">（{S.hex.capNote}）</span>
        )}
        <label>
          {S.hex.jump}
          <input
            className="aic-hex-jump"
            value={jumpInput}
            placeholder="0x0000"
            onChange={(e) => setJumpInput(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter') doJump();
            }}
          />
          <button onClick={doJump}>{S.hex.jumpGo}</button>
        </label>
        <label>
          对齐
          <select
            aria-label="Hex 对齐模式"
            value={alignMode}
            onChange={(e) => setAlignMode(e.target.value as HexAlignMode)}
          >
            <option value="full">完全</option>
            <option value="fast">快速</option>
            <option value="none">无对齐</option>
          </select>
        </label>
        <label>
          显示
          <select
            aria-label="Hex 显示过滤"
            value={filterMode}
            onChange={(e) => setFilterMode(e.target.value as HexDisplayFilter)}
          >
            <option value="all">全部行</option>
            <option value="diff">仅差异行</option>
            <option value="same">仅相同行</option>
          </select>
        </label>
        <button
          type="button"
          onClick={() => setNavRequest((r) => ({ dir: -1, seq: (r?.seq ?? 0) + 1 }))}
        >
          上一处差异
        </button>
        <button
          type="button"
          onClick={() => setNavRequest((r) => ({ dir: 1, seq: (r?.seq ?? 0) + 1 }))}
        >
          下一处差异
        </button>
      </div>
      {summary && (
        <div className="aic-hex-stats">
          <span>
            {S.hex.same}: {summary.sameBytes}
          </span>
          <span>
            {S.hex.changed}: {summary.changedBytes}
          </span>
          <span>
            {S.hex.inserted}: {summary.insertedBytes}
          </span>
          <span>
            {S.hex.deleted}: {summary.deletedBytes}
          </span>
          {sizes && (
            <span>
              {S.hex.sizes}: {sizes.leftSize} ⇄ {sizes.rightSize} B
            </span>
          )}
        </div>
      )}
      <div className="aic-hex-host">
        <div className="aic-hex-half">
          <div className="aic-hex-pane-title">{S.hex.leftPane}</div>
          {openGen > 0 && (
            <HexPane
              side="left"
              sessionId={tab.hex.sessionId}
              total={sizes?.leftSize ?? 0}
              jumpTo={jumpTo}
              gen={openGen}
              filterMode={filterMode}
              navRequest={navRequest}
            />
          )}
        </div>
        <div className="aic-hex-half">
          <div className="aic-hex-pane-title">{S.hex.rightPane}</div>
          {openGen > 0 && (
            <HexPane
              side="right"
              sessionId={tab.hex.sessionId}
              total={sizes?.rightSize ?? 0}
              jumpTo={jumpTo}
              gen={openGen}
              filterMode={filterMode}
              navRequest={navRequest}
            />
          )}
        </div>
      </div>
    </div>
  );
}
