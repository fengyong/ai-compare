/**
 * 文件夹比较工具栏（BC 版式对齐）。
 *
 * BC5 的文件夹比较工具栏是**一排「图标 + 图下文字」**按钮（主页 / 会话 /
 * 全部 / 差别 / 相同 / 结构 / 次要 / 规则 / 复制 / 展开 / 折叠 / 选择 /
 * 文件 / 刷新 / 交换 / 停止），右侧是「过滤: [条件] 过滤 不过滤」。原先本项目
 * 用两行文字按钮堆放，既占纵向空间又与 BC 差得远；此处按 BC 的形状重排，
 * 把原先散落的操作收进对应按钮的下拉菜单（差别▾ / 结构▾ / 复制▾ / 选择▾ /
 * 文件▾）。
 *
 * 图标为本项目自绘的简洁描边 SVG（非 BC 的美术资源）。
 *
 * 可访问名（aria-label）用完整动作名（如「全部展开」），图下文字用 BC 的短名
 * （「展开」）——两者分离，视觉像 BC，读屏与测试用完整名。
 */

import { useEffect, useRef, useState } from 'react';
import { S } from '../../strings';

export interface ToolbarMenuItem {
  key: string;
  label: string;
  /** 分隔线/小节标题可省略 */
  onClick?(): void;
  disabled?: boolean;
  /** 分隔线 */
  sep?: boolean;
  /** 小节标题（不可点击） */
  header?: boolean;
}

export interface FolderToolbarProps {
  ready: boolean;
  /** 后台扫描是否还在进行（BC：只有比较进行中「停止」才可点） */
  scanning: boolean;
  /** 当前显示预设（决定「全部 / 差别 / 相同」三个按钮的选中态） */
  displayPreset: string;
  /** 平铺模式（决定「结构▾」的选中态） */
  flat: boolean;
  /** 抑制（隐藏相同项） */
  suppress: boolean;
  /** 仅显示标记 */
  markOnly: boolean;
  /** 名称过滤输入 */
  filterText: string;
  appliedFilterText: string;
  /** 过滤框输入变化 */
  onFilterTextChange(text: string): void;
  onFilterApply(text: string): void;
  onFilterClear(): void;

  onHome(): void;
  onOpenDisplay(preset: string): void;
  onSetFlat(flat: boolean): void;
  onOpenRules(): void;
  onToggleSuppress(): void;
  onToggleMarkOnly(): void;
  onExpandAll(): void;
  onCollapseAll(): void;
  onSwapSides(): void;
  onRefresh(): void;
  onStop(): void;

  /** 「会话▾」下拉 */
  sessionMenu: ToolbarMenuItem[];
  /** 「复制▾」下拉 */
  copyMenu: ToolbarMenuItem[];
  /** 「选择▾」下拉 */
  selectMenu: ToolbarMenuItem[];
  /** 「文件▾」下拉 */
  fileMenu: ToolbarMenuItem[];
}

/** 自绘图标（16×16 描边，currentColor） */
const ICONS: Record<string, string> = {
  home: 'M2 7.6 8 2.6l6 5M3.6 6.2V13h8.8V6.2M6.4 13V9.2h3.2V13',
  session: 'M1.6 4.2h4.2l1.4 1.8h7.2v7.2H1.6zM1.6 8h13',
  all: 'M8 2.4v11.2M2.4 8h11.2M4 4l8 8M12 4l-8 8',
  diff: 'M3.4 2.6h6.2l3 3v7.8H3.4zM9.4 2.6v3h3M5.6 8.4l4.8 4.8M10.4 8.4l-4.8 4.8',
  same: 'M3 5.6h10M3 10.4h10',
  tree: 'M2.4 3.2h4.4v3H2.4zM9.2 3.2h4.4v3H9.2zM5.8 6.2v2.4h5.4V6.2M5.8 8.6v4.2h4.4V8.6',
  minor:
    'M2.2 5.6c1.6-1.8 3.2 1.8 4.8 0s3.2-1.8 4.8 0M2.2 10.4c1.6-1.8 3.2 1.8 4.8 0s3.2-1.8 4.8 0',
  rules: 'M2.4 4.2h11.2M2.4 8h11.2M2.4 11.8h11.2M5.6 2.8v2.8M10 6.6v2.8M6.8 10.4v2.8',
  copy: 'M5.4 5.4h8.2v8.2H5.4zM2.4 10.6V2.4h8.2',
  expand: 'M2.4 4.4h11.2M2.4 8h11.2M2.4 11.6h11.2M4.6 2.6v2.6M7.8 6.2v2.6M11 10v2.6',
  fold: 'M2.4 4.4h11.2M2.4 8h11.2M2.4 11.6h11.2M4.6 6.2v2.6M7.8 2.6v2.6M11 10v2.6',
  select: 'M2.6 8.4l3.4 3.4 7.4-7.4',
  file: 'M3.2 2.6h5.8l3 3v7.8H3.2zM9 2.6v3h3M5.4 8.6l1.8 1.8 3.2-3.2',
  refresh: 'M13 8a5 5 0 1 1-1.6-3.7M13 2.6v3h-3',
  swap: 'M2.6 5.2h9.2M9.6 3l2.2 2.2-2.2 2.2M13.4 10.8H4.2M6.4 13l-2.2-2.2 2.2-2.2',
  stop: 'M8 2.6a5.4 5.4 0 1 0 0 10.8A5.4 5.4 0 0 0 8 2.6M5.6 5.6l4.8 4.8M10.4 5.6l-4.8 4.8',
  funnel: 'M2.4 3.2h11.2L9.4 8.4v4.2L6.6 13.8V8.4z',
};

function Icon({ name }: { name: string }) {
  return (
    <svg className="aic-tb-icon" viewBox="0 0 16 16" aria-hidden="true">
      <path d={ICONS[name] ?? ICONS.all} />
    </svg>
  );
}

/** 工具栏按钮：图标在上、文字在下（BC 版式），可带下拉箭头 */
function TbButton({
  icon,
  label,
  ariaLabel,
  title,
  active,
  disabled,
  hasMenu,
  onClick,
  menu,
}: {
  icon: string;
  label: string;
  /** 可访问名（读屏/测试用）；缺省用图下文字 */
  ariaLabel?: string;
  title?: string;
  active?: boolean;
  disabled?: boolean;
  hasMenu?: boolean;
  onClick?(): void;
  menu?: ToolbarMenuItem[];
}) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement>(null);

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      if (ref.current && !ref.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('mousedown', onDown);
    return () => window.removeEventListener('mousedown', onDown);
  }, [open]);

  return (
    <span className="aic-tb-item" ref={ref}>
      <button
        type="button"
        className={`aic-tb-btn${active ? ' on' : ''}${hasMenu ? ' has-menu' : ''}`}
        title={title ?? ariaLabel ?? label}
        aria-label={ariaLabel ?? label}
        disabled={disabled}
        onClick={() => {
          if (hasMenu && menu) {
            setOpen((v) => !v);
            return;
          }
          onClick?.();
        }}
      >
        <Icon name={icon} />
        <span className="aic-tb-label">{label}</span>
      </button>
      {open && menu && (
        <div className="aic-tb-menu" role="menu">
          {menu.map((it) =>
            it.sep ? (
              <span key={it.key} className="aic-tb-menu-sep" />
            ) : it.header ? (
              <span key={it.key} className="aic-tb-menu-header">
                {it.label}
              </span>
            ) : (
              <button
                key={it.key}
                type="button"
                role="menuitem"
                disabled={it.disabled}
                onClick={() => {
                  setOpen(false);
                  it.onClick?.();
                }}
              >
                {it.label}
              </button>
            ),
          )}
        </div>
      )}
    </span>
  );
}

export function FolderToolbar(props: FolderToolbarProps) {
  const p = props;
  const tb = S.folder.tb;
  return (
    <div className="aic-folder-toolbar-bc">
      <div className="aic-tb-group">
        <TbButton icon="home" label={tb.home} disabled={!p.ready} onClick={p.onHome} />
        <TbButton icon="session" label={tb.session} hasMenu menu={p.sessionMenu} />
        <TbButton
          icon="all"
          label={tb.all}
          active={p.displayPreset === 'all'}
          disabled={!p.ready}
          onClick={() => p.onOpenDisplay('all')}
        />
        <TbButton
          icon="diff"
          label={tb.diff}
          hasMenu
          active={p.displayPreset === 'diffOnly'}
          disabled={!p.ready}
          menu={[
            { key: 'diffOnly', label: tb.showDiff, onClick: () => p.onOpenDisplay('diffOnly') },
            { key: 's1', label: tb.leftNewer, onClick: () => p.onOpenDisplay('leftNewer') },
            { key: 's2', label: tb.rightNewer, onClick: () => p.onOpenDisplay('rightNewer') },
            { key: 's3', label: tb.leftOnly, onClick: () => p.onOpenDisplay('leftOnly') },
            { key: 's4', label: tb.rightOnly, onClick: () => p.onOpenDisplay('rightOnly') },
          ]}
        />
        <TbButton
          icon="same"
          label={tb.same}
          active={p.displayPreset === 'sameOnly'}
          disabled={!p.ready}
          onClick={() => p.onOpenDisplay('sameOnly')}
        />
        <TbButton
          icon="tree"
          label={tb.structure}
          hasMenu
          active={!p.flat}
          disabled={!p.ready}
          menu={[
            { key: 'tree', label: tb.treeMode, onClick: () => p.onSetFlat(false) },
            { key: 'flat', label: tb.flatMode, onClick: () => p.onSetFlat(true) },
          ]}
        />
        <TbButton
          icon="minor"
          label={tb.minor}
          disabled
          title={tb.minorUnsupported}
          ariaLabel={tb.minor}
        />
        <TbButton
          icon="rules"
          label={tb.rules}
          disabled={!p.ready}
          title={tb.rulesHint}
          onClick={p.onOpenRules}
        />
        <TbButton icon="copy" label={tb.copy} hasMenu menu={p.copyMenu} />
        <TbButton
          icon="expand"
          label={tb.expand}
          ariaLabel={S.folder.expandAll}
          disabled={!p.ready}
          onClick={p.onExpandAll}
        />
        <TbButton
          icon="fold"
          label={tb.collapse}
          ariaLabel={S.folder.collapseAll}
          disabled={!p.ready}
          onClick={p.onCollapseAll}
        />
        <TbButton icon="select" label={tb.select} hasMenu menu={p.selectMenu} />
        <TbButton icon="file" label={tb.file} hasMenu menu={p.fileMenu} />
        <TbButton icon="refresh" label={tb.refresh} disabled={!p.ready} onClick={p.onRefresh} />
        <TbButton icon="swap" label={tb.swap} disabled={!p.ready} onClick={p.onSwapSides} />
        <TbButton
          icon="stop"
          label={tb.stop}
          disabled={!p.ready || !p.scanning}
          onClick={p.onStop}
        />
      </div>

      <div className="aic-tb-filter">
        <span className="aic-tb-filter-label">{tb.filterLabel}</span>
        <input
          className="aic-tb-filter-input"
          value={p.filterText}
          placeholder={tb.filterPlaceholder}
          disabled={!p.ready}
          onChange={(e) => p.onFilterTextChange(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') p.onFilterApply(p.filterText.trim());
          }}
        />
        <button
          type="button"
          className="aic-tb-btn mini"
          title={tb.filterApply}
          aria-label={tb.filterApply}
          disabled={!p.ready || !p.filterText.trim()}
          onClick={() => p.onFilterApply(p.filterText.trim())}
        >
          <Icon name="funnel" />
          <span className="aic-tb-label">{tb.filterApply}</span>
        </button>
        <button
          type="button"
          className="aic-tb-btn mini"
          title={tb.filterNoFilter}
          aria-label={tb.filterNoFilter}
          disabled={!p.ready || (!p.appliedFilterText && !p.filterText)}
          onClick={p.onFilterClear}
        >
          <Icon name="funnel" />
          <span className="aic-tb-label">{tb.filterNoFilter}</span>
        </button>
      </div>
    </div>
  );
}
