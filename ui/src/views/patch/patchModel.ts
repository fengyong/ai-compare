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

export type PatchRowKind = 'equal' | 'change' | 'insert' | 'delete' | 'gap';

export interface PatchRow {
  kind: PatchRowKind;
  leftText?: string;
  rightText?: string;
  leftLine?: number;
  rightLine?: number;
  gapLabel?: string;
}

function stripPrefixPath(p: string): string {
  const trimmed = p
    .trim()
    .split('\t')[0]
    .replace(/\s+\d{4}-.*$/, '')
    .trim();
  if (trimmed === '/dev/null') return trimmed;
  return trimmed.replace(/^(?:a|b)\//, '');
}

export function parseUnifiedPatch(text: string): PatchFile[] {
  const rawLines = text.replace(/\r\n/g, '\n').split('\n');
  const files: PatchFile[] = [];
  let cur: PatchFile | null = null;
  let curHunk: PatchHunk | null = null;

  const ensureFile = (): PatchFile => {
    if (!cur) {
      cur = { oldPath: '', newPath: '', label: `补丁文件 ${files.length + 1}`, hunks: [] };
      files.push(cur);
    }
    return cur;
  };

  for (const line of rawLines) {
    if (line.startsWith('diff --git ')) {
      const m = /^diff --git\s+(\S+)\s+(\S+)/.exec(line);
      cur = {
        oldPath: m ? stripPrefixPath(m[1]) : '',
        newPath: m ? stripPrefixPath(m[2]) : '',
        label: '',
        hunks: [],
      };
      cur.label = cur.newPath && cur.newPath !== '/dev/null' ? cur.newPath : cur.oldPath;
      files.push(cur);
      curHunk = null;
      continue;
    }
    if (line.startsWith('--- ')) {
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
        continue;
      }
    }
    if (curHunk) {
      if (line.startsWith(' ') || line.startsWith('-') || line.startsWith('+')) {
        curHunk.lines.push(line);
      } else if (line.startsWith('\\')) {
        curHunk.lines.push(line);
      } else if (line === '' && curHunk.lines.length > 0) {
        // 补丁末尾空行不计入 hunk（真实空上下文行以 ' ' 开头）
        curHunk = null;
      } else {
        // 非补丁体行（如 -- 签名分隔）结束当前 hunk
        curHunk = null;
      }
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
): void {
  const n = Math.max(dels.length, adds.length);
  for (let i = 0; i < n; i++) {
    const d = dels[i];
    const a = adds[i];
    out.push({
      kind: d !== undefined && a !== undefined ? 'change' : d !== undefined ? 'delete' : 'insert',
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
    let i = 0;
    while (i < h.lines.length) {
      const line = h.lines[i];
      if (line.startsWith('\\')) {
        i++;
        continue;
      }
      if (line.startsWith(' ')) {
        const body = line.slice(1);
        const real = lNo <= originalLines.length ? originalLines[lNo - 1] : body;
        out.push({
          kind: 'equal',
          leftText: real,
          rightText: real,
          leftLine: lNo++,
          rightLine: rNo++,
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
        pushDelInsRun(out, dels, adds, { v: lNo }, { v: rNo });
        lNo += dels.length;
        rNo += adds.length;
      }
    }
  }
  while (lNo <= originalLines.length) {
    const text = originalLines[lNo - 1];
    out.push({ kind: 'equal', leftText: text, rightText: text, leftLine: lNo++, rightLine: rNo++ });
  }
  return out;
}

/** 补丁文件标签展示（去掉 git 前缀） */
export function patchFileTitle(f: PatchFile): string {
  return f.newPath && f.newPath !== '/dev/null' ? f.newPath : f.oldPath || f.label;
}
