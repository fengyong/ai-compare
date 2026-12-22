/**
 * 文本补丁（unified diff）解析与并排重现纯模型（FR-PATCH-001 / FR-PATCH-011）。
 *
 * 纯函数无 IO：文件读取与补丁落盘应用分别在 PatchView 与引擎 text/patch/apply 完成。
 * 支持 git 多文件头（diff --git / index）、普通 --- / +++ 头、/dev/null 新增或删除文件、
 * 无 hunk 元信息空行容错。
 */

export interface PatchHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  /** 含首字符前缀（' ' | '-' | '+' | '\\'） */
  lines: string[];
}

export interface PatchFile {
  oldPath: string;
  newPath: string;
  /** 展示名（优先新路径非 /dev/null，否则旧路径） */
  label: string;
  hunks: PatchHunk[];
}

export type PatchRowKind = 'equal' | 'change' | 'insert' | 'delete' | 'gap' | 'contextMismatch';

export interface PatchRow {
  kind: PatchRowKind;
  leftText?: string;
  rightText?: string;
  leftLine?: number;
  rightLine?: number;
  gapLabel?: string;
}

function unquotePath(p: string): string {
  const t = p.trim();
  if (t.startsWith('"') && t.endsWith('"') && t.length >= 2) {
    return t.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return t;
}

function stripGitPrefix(p: string): string {
  if (p === '/dev/null') return p;
  return p.replace(/^(?:a|b)\//, '');
}

/** 解析 ---/+++ 行路径：剥离 TAB/空格时间戳、去引号（含转义）后去 git a/ b/ 前缀（与引擎 patch.rs 口径一致） */
function stripPrefixPath(p: string): string {
  const first = p.split('\t')[0].trim();
  const noDate = first.replace(/^("(?:\\.|[^"])*"|\S+)\s+\d{4}-\d{2}-\d{2}.*$/, '$1');
  return stripGitPrefix(unquotePath(noDate));
}

/** 解析 diff --git <old> <new>：支持双引号包裹及含空格的 git 路径 */
function parseGitHeader(line: string): { oldPath: string; newPath: string } | null {
  const rest = line.slice('diff --git'.length);
  const readTok = (pos: number): { tok: string; next: number } | null => {
    let i = pos;
    while (i < rest.length && /\s/.test(rest[i])) i++;
    if (i >= rest.length) return null;
    if (rest[i] === '"') {
      let j = i + 1;
      while (j < rest.length && rest[j] !== '"') {
        if (rest[j] === '\\') j++;
        j++;
      }
      return { tok: rest.slice(i, Math.min(j + 1, rest.length)), next: j + 1 };
    }
    let j = i;
    while (j < rest.length && !/\s/.test(rest[j])) j++;
    return { tok: rest.slice(i, j), next: j };
  };
  const a = readTok(0);
  if (!a) return null;
  const b = readTok(a.next);
  if (!b) return null;
  return {
    oldPath: stripGitPrefix(unquotePath(a.tok)),
    newPath: stripGitPrefix(unquotePath(b.tok)),
  };
}

export function parseUnifiedPatch(text: string): PatchFile[] {
  const rawLines = text.replace(/\r\n/g, '\n').split('\n');
  const files: PatchFile[] = [];
  let cur: PatchFile | null = null;
  let curHunk: PatchHunk | null = null;
  let remOld = 0;
  let remNew = 0;

  const ensureFile = (): PatchFile => {
    if (!cur) {
      cur = { oldPath: '', newPath: '', label: `补丁文件 ${files.length + 1}`, hunks: [] };
      files.push(cur);
    }
    return cur;
  };

  for (const line of rawLines) {
    if (line.startsWith('diff --git ')) {
      const g = parseGitHeader(line);
      cur = {
        oldPath: g?.oldPath ?? '',
        newPath: g?.newPath ?? '',
        label: '',
        hunks: [],
      };
      cur.label = cur.newPath && cur.newPath !== '/dev/null' ? cur.newPath : cur.oldPath;
      files.push(cur);
      curHunk = null;
      continue;
    }
    if (line.startsWith('@@')) {
      const m = /^@@\s+-(\d+)(?:,(\d+))?\s+\+(\d+)(?:,(\d+))?\s+@@/.exec(line);
      if (m) {
        const f = ensureFile();
        const h: PatchHunk = {
          oldStart: Number(m[1]),
          oldCount: m[2] !== undefined ? Number(m[2]) : 1,
          newStart: Number(m[3]),
          newCount: m[4] !== undefined ? Number(m[4]) : 1,
          lines: [],
        };
        f.hunks.push(h);
        curHunk = h;
        remOld = h.oldCount;
        remNew = h.newCount;
        continue;
      }
    }

    // hunk 体优先：只要 hunk 声明的旧/新行数还没消费完，'-'/'+' 开头的行一律是补丁体，
    // 哪怕字符串是 '--- ...'（被删 SQL 注释 `-- ...`）或 '+++ ...' 也不能当文件头。
    if (curHunk && (remOld > 0 || remNew > 0)) {
      if (line.startsWith(' ')) {
        curHunk.lines.push(line);
        remOld -= 1;
        remNew -= 1;
        continue;
      }
      if (line.startsWith('-')) {
        curHunk.lines.push(line);
        remOld -= 1;
        continue;
      }
      if (line.startsWith('+')) {
        curHunk.lines.push(line);
        remNew -= 1;
        continue;
      }
      if (line.startsWith('\\')) {
        curHunk.lines.push(line);
        continue;
      }
      if (line === '' || !line.startsWith('@@')) {
        // 空行/非补丁体行容错结束未满足行数的 hunk（截断补丁场景保留已读行）
        curHunk = null;
        if (line === '') continue;
      }
    }

    if (curHunk && remOld <= 0 && remNew <= 0) curHunk = null;
    // 到达这里说明当前无未闭合 hunk（或行数恰好消费完毕）：--- / +++ 才是文件头
    if (line.startsWith('--- ')) {
      // 当前文件已有 hunk 时再出现 '--- ' = 非 git 多文件补丁的下一个文件段头，不能覆盖旧文件
      if (!cur || cur.hunks.length > 0) {
        cur = { oldPath: '', newPath: '', label: '', hunks: [] };
        files.push(cur);
      }
      const f = ensureFile();
      f.oldPath = stripPrefixPath(line.slice(4));
      curHunk = null;
      continue;
    }
    if (line.startsWith('+++ ')) {
      const f = ensureFile();
      f.newPath = stripPrefixPath(line.slice(4));
      f.label = f.newPath && f.newPath !== '/dev/null' ? f.newPath : f.oldPath || f.label;
      curHunk = null;
      continue;
    }
  }
  return files.filter((f) => f.hunks.length > 0 || f.oldPath || f.newPath);
}

function pushDelInsRun(
  out: PatchRow[],
  dels: string[],
  adds: string[],
  lNo: { v: number },
  rNo: { v: number },
  delMismatch?: readonly boolean[],
): void {
  const n = Math.max(dels.length, adds.length);
  for (let i = 0; i < n; i++) {
    const d = dels[i];
    const a = adds[i];
    const mm = d !== undefined && delMismatch?.[i] === true;
    out.push({
      kind: mm
        ? 'contextMismatch'
        : d !== undefined && a !== undefined
          ? 'change'
          : d !== undefined
            ? 'delete'
            : 'insert',
      leftText: d,
      rightText: a,
      leftLine: d !== undefined ? lNo.v++ : undefined,
      rightLine: a !== undefined ? rNo.v++ : undefined,
    });
  }
}

/**
 * 生成并排重现行：有磁盘原文件时按 hunk.oldStart 对齐上下文，缺失上下文原样显示；
 * 无磁盘文件时回退为按 hunk 前像顺序并排（hunk 之间插 gap 分隔行）。
 */
export function buildPatchRows(
  originalLines: string[] | null,
  hunks: readonly PatchHunk[],
): PatchRow[] {
  const out: PatchRow[] = [];
  if (originalLines === null || originalLines.length === 0) {
    let first = true;
    for (const h of hunks) {
      if (!first) {
        out.push({ kind: 'gap', gapLabel: `⋮  hunk @ -${h.oldStart},${h.oldCount}  ⋮` });
      }
      first = false;
      const lObj = { v: h.oldStart };
      const rObj = { v: h.newStart };
      let i = 0;
      while (i < h.lines.length) {
        const line = h.lines[i];
        if (line.startsWith('\\')) {
          i++;
          continue;
        }
        if (line.startsWith(' ')) {
          out.push({
            kind: 'equal',
            leftText: line.slice(1),
            rightText: line.slice(1),
            leftLine: lObj.v++,
            rightLine: rObj.v++,
          });
          i++;
        } else {
          const dels: string[] = [];
          const adds: string[] = [];
          while (i < h.lines.length && (h.lines[i].startsWith('-') || h.lines[i].startsWith('+'))) {
            const l = h.lines[i];
            if (l.startsWith('-')) dels.push(l.slice(1));
            else adds.push(l.slice(1));
            i++;
          }
          pushDelInsRun(out, dels, adds, lObj, rObj);
        }
      }
    }
    return out;
  }

  let lNo = 1;
  let rNo = 1;
  for (const h of hunks) {
    while (lNo < h.oldStart && lNo <= originalLines.length) {
      const text = originalLines[lNo - 1];
      out.push({
        kind: 'equal',
        leftText: text,
        rightText: text,
        leftLine: lNo++,
        rightLine: rNo++,
      });
    }
    if (lNo < h.oldStart) {
      out.push({
        kind: 'gap',
        gapLabel: `⋮  hunk 起点 -${h.oldStart} 超出原文件末尾，定位可能漂移 ⋮`,
      });
      lNo = h.oldStart;
    }
    let i = 0;
    while (i < h.lines.length) {
      const line = h.lines[i];
      if (line.startsWith('\\')) {
        i++;
        continue;
      }
      if (line.startsWith(' ')) {
        const body = line.slice(1);
        const hasDisk = lNo <= originalLines.length;
        const real = hasDisk ? originalLines[lNo - 1] : undefined;
        if (hasDisk && real === body) {
          out.push({
            kind: 'equal',
            leftText: real,
            rightText: real,
            leftLine: lNo++,
            rightLine: rNo++,
          });
        } else {
          // 上下文与磁盘原文件不一致：如实标 contextMismatch，不伪装成补丁可干净应用
          out.push({
            kind: 'contextMismatch',
            leftText: real,
            rightText: body,
            ...(hasDisk ? { leftLine: lNo } : {}),
            rightLine: rNo,
          });
          lNo++;
          rNo++;
        }
        i++;
      } else {
        const dels: string[] = [];
        const adds: string[] = [];
        while (i < h.lines.length && (h.lines[i].startsWith('-') || h.lines[i].startsWith('+'))) {
          const l = h.lines[i];
          if (l.startsWith('-')) dels.push(l.slice(1));
          else adds.push(l.slice(1));
          i++;
        }
        const delStart = lNo;
        const mismatches = dels.map((d, k) => {
          const idx = delStart - 1 + k;
          return idx >= originalLines.length || originalLines[idx] !== d;
        });
        const lObj = { v: lNo };
        const rObj = { v: rNo };
        pushDelInsRun(out, dels, adds, lObj, rObj, mismatches);
        lNo = lObj.v;
        rNo = rObj.v;
      }
    }
  }
  while (lNo <= originalLines.length) {
    const text = originalLines[lNo - 1];
    out.push({
      kind: 'equal',
      leftText: text,
      rightText: text,
      leftLine: lNo++,
      rightLine: rNo++,
    });
  }
  return out;
}

/** 补丁文件标签展示（去掉 git 前缀） */
export function patchFileTitle(f: PatchFile): string {
  return f.newPath && f.newPath !== '/dev/null' ? f.newPath : f.oldPath || f.label;
}
