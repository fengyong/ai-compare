import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { Tab } from '../../shell/store';
import { useShell } from '../../shell/store';
import { applyPatch, readLocalTextFile } from '../../ipc/engineProcess';
import type { PatchApplyResult } from '../../protocol/generated/PatchApplyResult';
import { buildPatchRows, parseUnifiedPatch, patchFileTitle } from './patchModel';

interface Props {
  tab: Tab;
}

function dirnameOf(p: string): string {
  const norm = p.replace(/\\/g, '/');
  const i = norm.lastIndexOf('/');
  return i > 0 ? norm.slice(0, i) : '';
}

const STATUS_LABELS: Record<string, string> = {
  applied: '已应用',
  alreadyApplied: '此前已应用',
  skippedBinary: '二进制跳过',
  noOp: '无变化',
  failed: '失败',
};

export function PatchView({ tab }: Props) {
  const setNotice = useShell((st) => st.setNotice);
  const [patchPath, setPatchPath] = useState(tab.patch?.path ?? '');
  const [rootDir, setRootDir] = useState(tab.patch?.rootHint ?? '');
  const rootDirRef = useRef(tab.patch?.rootHint ?? '');
  const [text, setText] = useState(tab.patch?.draftText ?? '');
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [fileIdx, setFileIdx] = useState(0);
  const [diffCursor, setDiffCursor] = useState(-1);
  const [originalLines, setOriginalLines] = useState<string[] | null>(null);
  const [showRaw, setShowRaw] = useState(true);
  const [fuzz, setFuzz] = useState(0);
  const [crlfTolerant, setCrlfTolerant] = useState(true);
  const [applying, setApplying] = useState(false);
  const [applyResult, setApplyResult] = useState<PatchApplyResult | null>(null);
  const [applyError, setApplyError] = useState<string | null>(null);
  const bodyRef = useRef<HTMLDivElement | null>(null);
  const loadedInitialRef = useRef(false);
  const rootTouchedRef = useRef(false);

  const files = useMemo(() => parseUnifiedPatch(text), [text]);
  const currentFile = files.length > 0 ? files[Math.min(fileIdx, files.length - 1)] : null;

  useEffect(() => {
    if (!currentFile || !rootDir.trim() || currentFile.oldPath === '/dev/null') {
      setOriginalLines(null);
      return;
    }
    let alive = true;
    const target = `${rootDir.replace(/[\\/]+$/, '')}/${currentFile.oldPath}`;
    readLocalTextFile(target)
      .then((t) => {
        if (alive) setOriginalLines(t.replace(/\r\n/g, '\n').split('\n'));
      })
      .catch(() => {
        if (alive) setOriginalLines(null);
      });
    return () => {
      alive = false;
    };
  }, [currentFile, rootDir]);

  const rows = useMemo(
    () => (currentFile ? buildPatchRows(originalLines, currentFile.hunks) : []),
    [currentFile, originalLines],
  );
  const diffRowIndices = useMemo(
    () =>
      rows.map((r, i) => (r.kind !== 'equal' && r.kind !== 'gap' ? i : -1)).filter((i) => i >= 0),
    [rows],
  );

  const persistPatchFields = useCallback(
    (fields: { path?: string; rootHint?: string; draftText?: string }) => {
      useShell.setState((st) => ({
        windows: st.windows.map((w) => ({
          ...w,
          tabs: w.tabs.map((t) =>
            t.id === tab.id && t.patch ? { ...t, patch: { ...t.patch, ...fields } } : t,
          ),
        })),
      }));
    },
    [tab.id],
  );

  const loadFromPath = useCallback(
    async (p: string, autoRoot = true) => {
      const clean = p.trim();
      if (!clean) return;
      setLoading(true);
      setLoadError(null);
      try {
        const content = await readLocalTextFile(clean);
        setText(content);
        setPatchPath(clean);
        const nextRoot =
          autoRoot && (!rootDirRef.current.trim() || !rootTouchedRef.current)
            ? dirnameOf(clean)
            : rootDirRef.current;
        rootDirRef.current = nextRoot;
        setRootDir(nextRoot);
        setFileIdx(0);
        setApplyResult(null);
        persistPatchFields({ path: clean, rootHint: nextRoot, draftText: content });
        const baseName = clean.split(/[\\/]/).pop() || clean;
        useShell.setState((st) => ({
          windows: st.windows.map((w) => ({
            ...w,
            tabs: w.tabs.map((t) =>
              t.id === tab.id && t.kind === 'patch' ? { ...t, title: `文本补丁：${baseName}` } : t,
            ),
          })),
        }));
      } catch (err) {
        setLoadError(
          `无法通过路径读取补丁（${err instanceof Error ? err.message : String(err)}）。可直接粘贴补丁文本或使用「选择文件」。`,
        );
      } finally {
        setLoading(false);
      }
    },
    [persistPatchFields, tab.id],
  );

  useEffect(() => {
    if (loadedInitialRef.current) return;
    loadedInitialRef.current = true;
    if (tab.patch?.path && !tab.patch?.draftText)
      void loadFromPath(tab.patch.path, !tab.patch?.rootHint);
  }, [tab.patch?.path, tab.patch?.rootHint, tab.patch?.draftText, loadFromPath]);

  const jumpDiff = (delta: number) => {
    if (diffRowIndices.length === 0) return;
    const nextIdx =
      diffCursor < 0
        ? delta > 0
          ? 0
          : diffRowIndices.length - 1
        : Math.max(0, Math.min(diffRowIndices.length - 1, diffCursor + delta));
    setDiffCursor(nextIdx);
    const targetRow = diffRowIndices[nextIdx];
    const el = bodyRef.current?.querySelector(`[data-patch-row="${targetRow}"]`);
    el?.scrollIntoView?.({ block: 'center' });
  };

  const runApply = async (dryRun: boolean) => {
    setApplyError(null);
    setApplyResult(null);
    if (!rootDir.trim()) {
      setApplyError('请填写补丁目标根目录（root），相对路径补丁项都相对它解析');
      return;
    }
    if (!text.trim()) {
      setApplyError('补丁内容为空');
      return;
    }
    if (
      !dryRun &&
      !window.confirm('确认将补丁写入目标根目录中的文件？（可先点「试运行补丁」预检）')
    ) {
      return;
    }
    setApplying(true);
    try {
      const res = await applyPatch({
        patch: text,
        root: rootDir.trim(),
        dryRun,
        fuzz,
        crlfTolerant,
      });
      if (!res) setApplyError('当前引擎不支持补丁应用（text/patch/apply 不可用）');
      else setApplyResult(res);
    } catch (err) {
      setApplyError(`补丁应用失败：${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setApplying(false);
    }
  };

  return (
    <div
      className="aic-patch-view"
      style={{ display: 'flex', flexDirection: 'column', height: '100%', minHeight: 0 }}
    >
      <div className="aic-text-toolbar" style={{ flexWrap: 'wrap', gap: 6, padding: '4px 8px' }}>
        <span className="meta">补丁文件</span>
        <input
          type="text"
          value={patchPath}
          placeholder="输入 .patch/.diff 路径（桌面端）或下方选择文件"
          style={{ flex: 1, minWidth: 200 }}
          onChange={(e) => setPatchPath(e.target.value)}
        />
        <button className="nav" disabled={loading} onClick={() => void loadFromPath(patchPath)}>
          载入
        </button>
        <label className="nav" style={{ cursor: 'pointer' }}>
          选择文件
          <input
            type="file"
            accept=".patch,.diff,.txt,text/plain"
            style={{ display: 'none' }}
            onChange={(e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              void f.text().then((content) => {
                setText(content);
                persistPatchFields({ draftText: content });
                setPatchPath(f.name);
                setFileIdx(0);
                setApplyResult(null);
                setLoadError(null);
              });
            }}
          />
        </label>
        <button className={`nav${showRaw ? ' on' : ''}`} onClick={() => setShowRaw((v) => !v)}>
          {showRaw ? '收起补丁文本' : '查看/粘贴补丁'}
        </button>
      </div>

      {showRaw && (
        <textarea
          aria-label="补丁原文"
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            persistPatchFields({ draftText: e.target.value });
            setFileIdx(0);
            setApplyResult(null);
          }}
          spellCheck={false}
          style={{
            height: 120,
            resize: 'vertical',
            fontFamily: 'monospace',
            fontSize: 12,
            margin: '0 8px',
          }}
          placeholder="在此粘贴 unified diff（git diff / diff -u）补丁内容…"
        />
      )}

      <div
        className="aic-text-toolbar"
        style={{ flexWrap: 'wrap', gap: 6, padding: '4px 8px', alignItems: 'center' }}
      >
        <span className="meta">目标根目录</span>
        <input
          type="text"
          value={rootDir}
          aria-label="目标根目录"
          placeholder="补丁中的 a/ b/ 相对路径相对此目录解析"
          style={{ width: 260 }}
          onChange={(e) => {
            rootTouchedRef.current = true;
            rootDirRef.current = e.target.value;
            setRootDir(e.target.value);
            persistPatchFields({ rootHint: e.target.value });
          }}
        />
        <span className="meta">fuzz</span>
        <input
          type="number"
          min={0}
          max={10}
          style={{ width: 48 }}
          value={fuzz}
          onChange={(e) => setFuzz(Math.max(0, Number(e.target.value) || 0))}
        />
        <label className="meta">
          <input
            type="checkbox"
            checked={crlfTolerant}
            onChange={(e) => setCrlfTolerant(e.target.checked)}
          />
          CRLF 容错
        </label>
        <button className="nav" disabled={applying} onClick={() => void runApply(true)}>
          试运行补丁
        </button>
        <button className="nav" disabled={applying} onClick={() => void runApply(false)}>
          应用补丁
        </button>
      </div>

      {(loadError || applyError || applyResult) && (
        <div style={{ padding: '4px 10px', fontSize: 12 }}>
          {loadError && <div className="meta warn">{loadError}</div>}
          {applyError && <div className="meta warn">{applyError}</div>}
          {applyResult && (
            <div>
              <div>
                {applyResult.dryRun ? '试运行（未写盘）' : '补丁应用'}：共 {applyResult.total}{' '}
                个文件，成功 {applyResult.applied}，失败 {applyResult.failed}
                {applyResult.allApplied ? '（全部成功）' : ''}
              </div>
              <ul style={{ margin: '2px 0', paddingLeft: 20 }}>
                {applyResult.results.map((r, i) => (
                  <li key={`${r.path}-${i}`}>
                    {r.path}：{STATUS_LABELS[r.status] ?? r.status}
                    {r.fuzzUsed > 0 ? `（fuzz ${r.fuzzUsed}）` : ''}
                    {r.offsetApplied !== 0 ? `（偏移 ${r.offsetApplied} 行）` : ''}
                    {r.detail ? ` — ${r.detail}` : ''}
                  </li>
                ))}
              </ul>
            </div>
          )}
        </div>
      )}

      <div
        className="aic-text-toolbar"
        style={{ gap: 6, padding: '2px 8px', alignItems: 'center' }}
      >
        <button
          className="nav"
          disabled={files.length < 2}
          onClick={() => {
            setFileIdx((i) => Math.max(0, i - 1));
            setDiffCursor(-1);
          }}
        >
          上一文件
        </button>
        <select
          aria-label="补丁文件"
          className="aic-mini-select"
          value={currentFile ? fileIdx : ''}
          onChange={(e) => {
            setFileIdx(Number(e.target.value));
            setDiffCursor(-1);
          }}
          style={{ maxWidth: 360 }}
        >
          {files.length === 0 && <option value="">（无可识别 hunk 的补丁）</option>}
          {files.map((f, i) => (
            <option key={`${patchFileTitle(f)}-${i}`} value={i}>
              {patchFileTitle(f)}（{f.hunks.length} 个块）
            </option>
          ))}
        </select>
        <button
          className="nav"
          disabled={files.length < 2}
          onClick={() => {
            setFileIdx((i) => Math.min(files.length - 1, i + 1));
            setDiffCursor(-1);
          }}
        >
          下一文件
        </button>
        <span className="meta sep">|</span>
        <button className="nav" disabled={diffRowIndices.length === 0} onClick={() => jumpDiff(-1)}>
          上一处差异
        </button>
        <button className="nav" disabled={diffRowIndices.length === 0} onClick={() => jumpDiff(1)}>
          下一处差异
        </button>
        <span className="meta dim">
          共 {files.length} 个文件，当前 {rows.length} 行 / {diffRowIndices.length} 行差异
          {originalLines ? '（已对齐磁盘原文件）' : '（未读到原文件，按补丁前像重现）'}
        </span>
        {patchPath && files.length > 0 && (
          <button
            className="nav"
            style={{ marginLeft: 'auto' }}
            onClick={() => {
              const p = patchFileTitle(currentFile!);
              setNotice(`当前补丁项：${p}`);
            }}
          >
            当前项信息
          </button>
        )}
      </div>

      <div
        ref={bodyRef}
        style={{ flex: 1, overflow: 'auto', fontFamily: 'monospace', fontSize: 12 }}
      >
        <table style={{ width: '100%', borderCollapse: 'collapse', tableLayout: 'fixed' }}>
          <thead>
            <tr
              style={{
                position: 'sticky',
                top: 0,
                background: 'var(--panel-bg, #f3f3f3)',
                zIndex: 1,
              }}
            >
              <th style={{ width: 56, textAlign: 'right', padding: '2px 6px' }}>原行号</th>
              <th
                style={{ width: 'calc((100% - 112px) / 2)', textAlign: 'left', padding: '2px 8px' }}
              >
                补丁前
              </th>
              <th style={{ width: 56, textAlign: 'right', padding: '2px 6px' }}>新行号</th>
              <th
                style={{ width: 'calc((100% - 112px) / 2)', textAlign: 'left', padding: '2px 8px' }}
              >
                补丁后
              </th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r, i) => {
              const bg =
                r.kind === 'insert'
                  ? 'rgba(46,160,67,0.16)'
                  : r.kind === 'delete'
                    ? 'rgba(218,54,51,0.16)'
                    : r.kind === 'change'
                      ? 'rgba(210,153,34,0.18)'
                      : r.kind === 'contextMismatch'
                        ? 'rgba(218,54,51,0.26)'
                        : r.kind === 'gap'
                          ? 'rgba(128,128,128,0.12)'
                          : undefined;
              return (
                <tr
                  key={i}
                  data-patch-row={i}
                  title={
                    r.kind === 'contextMismatch'
                      ? '补丁上下文与磁盘原文件不一致（补丁可能无法干净应用）'
                      : undefined
                  }
                  style={{
                    background: bg,
                    outline:
                      diffCursor >= 0 && diffRowIndices[diffCursor] === i
                        ? '1px solid #4a90e2'
                        : undefined,
                  }}
                >
                  <td
                    style={{
                      textAlign: 'right',
                      padding: '1px 6px',
                      color: '#888',
                      userSelect: 'none',
                    }}
                  >
                    {r.leftLine ?? ''}
                  </td>
                  <td
                    style={{
                      whiteSpace: 'pre',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      padding: '1px 8px',
                    }}
                  >
                    {r.leftText ?? ''}
                  </td>
                  <td
                    style={{
                      textAlign: 'right',
                      padding: '1px 6px',
                      color: '#888',
                      userSelect: 'none',
                    }}
                  >
                    {r.rightLine ?? ''}
                  </td>
                  <td
                    style={{
                      whiteSpace: 'pre',
                      overflow: 'hidden',
                      textOverflow: 'ellipsis',
                      padding: '1px 8px',
                    }}
                  >
                    {r.kind === 'gap' ? (r.gapLabel ?? '⋮') : (r.rightText ?? '')}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
