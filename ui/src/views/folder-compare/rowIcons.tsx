/**
 * 目录比较行图标（BC 版式对齐）：文件与目录用**不同**图标。
 *
 * 此前每一行都渲染同一个彩色圆点（`.aic-dot`），文件与目录完全看不出区别；
 * BC5 的目录树里目录是文件夹图标、文件是文档图标，颜色随行状态变化。
 * 这里按 BC 的形状补齐：目录 = 文件夹（展开时前板前移），文件 = 折角文档，
 * 符号链接 = 文档 + 角上跳转箭头。
 *
 * 图标为本项目自绘的描边 SVG（非 BC 美术资源），描边取 `currentColor` ——
 * 行名所在的单元格已经按状态着色（same/diff/orphan/filtered），因此图标
 * 自动跟随行状态，无需再单独传色。
 *
 * **系统图标（macOS Finder 同款）**：有系统图标时优先用系统的（Launch Services
 * 按文件类型给图标：PDF/图片/应用/文件夹…），系统图标不可用（非 macOS / 取失败）
 * 时回退到下面的自绘图标。系统图标不带状态色（像 Finder），状态仍由行名颜色表达。
 */

import { useEffect, useState, useSyncExternalStore } from 'react';
import type { EntryKind } from '../../protocol/types';
import {
  peekSystemIconUrl,
  subscribeSystemIcons,
  systemIconGeneration,
  systemIconUrl,
} from './systemIcon';

/** 文件：文档 + 右上折角 */
const FILE_PATH = 'M3.6 1.8h5.1l3.5 3.5v8.9H3.6zM8.7 1.8v3.5h3.5';

/** 目录（收起）：左上凸起 + 主体 */
const DIR_PATH = 'M1.9 12.9V4.3h4.1l1.5 1.9h6.6v6.7z';

/** 目录（展开）：后板（凸起部分）与前板分开画，前板右倾 */
const DIR_OPEN_BACK = 'M1.9 7.4V4.3h4.1l1.5 1.9h6.6v1.2z';
const DIR_OPEN_FRONT = 'M2.1 8.7h13.2l-1.8 4.2H2.1z';

/** 符号链接：文档（右下角裁掉）+ 跳转箭头 */
const LINK_PATHS = [
  'M3.4 1.8h4.9l3.3 3.3v5.4',
  'M8.3 1.8v3.3h3.3',
  'M3.4 1.8v11.4h5.1',
  'M9.2 9.4h4.8v4.8',
  'M14 9.4l-4.8 4.8',
];

/** 目录树行的类型图标 */
export function RowIcon({ kind, open }: { kind: EntryKind; open?: boolean }) {
  if (kind === 'dir') {
    return (
      <svg className="aic-row-icon" viewBox="0 0 16 16" aria-hidden="true">
        {open ? (
          <>
            <path d={DIR_OPEN_BACK} />
            <path d={DIR_OPEN_FRONT} />
          </>
        ) : (
          <path d={DIR_PATH} />
        )}
      </svg>
    );
  }
  if (kind === 'symlink') {
    return (
      <svg className="aic-row-icon" viewBox="0 0 16 16" aria-hidden="true">
        {LINK_PATHS.map((d) => (
          <path key={d} d={d} />
        ))}
      </svg>
    );
  }
  return (
    <svg className="aic-row-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d={FILE_PATH} />
    </svg>
  );
}

/** 路径下拉里的条目类型图标（探测结果） */
export type PathIconKind = 'dir' | 'file' | 'other' | 'missing' | 'unknown';

const PATH_ICON_PATHS: Record<PathIconKind, string[]> = {
  dir: [DIR_PATH],
  file: [FILE_PATH],
  other: [FILE_PATH],
  missing: [FILE_PATH, 'M6.6 6.6l4.4 4.4M11 6.6l-4.4 4.4'],
  unknown: [FILE_PATH],
};

/** 路径下拉里的条目图标：目录 = 文件夹，其余 = 文档（缺失路径加叉） */
export function PathIcon({ kind }: { kind: PathIconKind }) {
  const paths = PATH_ICON_PATHS[kind] ?? PATH_ICON_PATHS.unknown;
  return (
    <svg
      className={`aic-path-icon ${kind}`}
      viewBox="0 0 16 16"
      aria-hidden="true"
      data-path-kind={kind}
    >
      {paths.map((d) => (
        <path key={d} d={d} />
      ))}
    </svg>
  );
}

/**
 * 目录展开/折叠箭头（对齐 Finder 的 disclosure triangle）。
 *
 * 此前用的是实心三角字符（▸/▾），Finder 用的是**细折角**（› / ⌄），
 * 且尺寸更小、颜色更淡 —— 这里改成自绘描边 SVG。
 */
export function DirCaret({ open }: { open: boolean }) {
  return (
    <svg className="aic-dir-caret-svg" viewBox="0 0 16 16" aria-hidden="true">
      {open ? (
        <path d="M3.6 6.2 8 10.4l4.4-4.2" />
      ) : (
        <path d="M6.2 3.6 10.4 8l-4.2 4.4" />
      )}
    </svg>
  );
}

/**
 * 目录树行的图标：**系统图标优先**（macOS Finder 同款：按文件类型给图标，
 * 图片显示缩略图），取不到时回退自绘的文件夹/文档图标。
 *
 * @param path 该行在**这一侧**的绝对路径（null = 该侧没有此行 → 回退自绘图标）
 */
export function SystemRowIcon({
  path,
  kind,
  open,
}: {
  path: string | null;
  kind: EntryKind;
  open?: boolean;
}) {
  // 缓存失效（文件被复制/替换）时跟着重新取图标
  const generation = useSyncExternalStore(
    subscribeSystemIcons,
    systemIconGeneration,
    systemIconGeneration,
  );
  // 图标与「取它时的路径」绑在一起：路径变了就不能再沿用上一个路径的图标
  const [state, setState] = useState<{ path: string | null; url: string | null }>(() => ({
    path,
    url: path ? peekSystemIconUrl(path) : null,
  }));

  useEffect(() => {
    if (!path) {
      setState({ path, url: null });
      return;
    }
    let alive = true;
    void systemIconUrl(path).then((u) => {
      if (alive) setState({ path, url: u });
    });
    return () => {
      alive = false;
    };
  }, [path, generation]);

  const url = state.path === path ? state.url : null;
  if (url) {
    return <img className="aic-row-icon-img" src={url} alt="" draggable={false} />;
  }
  return <RowIcon kind={kind} open={open} />;
}
