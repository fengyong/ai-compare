import type { SettingsScope } from '../../session/model';

/**
 * 设置对话框 schema（FR-SES-002：分页选项卡 + 作用域下拉；M34 表单 schema 渲染器）。
 *
 * 三页基础（docs/04 §P4）+ 文件格式 / 比较规则页：比较 / 同步 / 通用。
 * 字段声明驱动表单渲染（SchemaForm），值按"组.键"落入 SettingsTree；
 * 各页键均由对应视图/判据映射模块真实消费。
 */

export type FieldType = 'number' | 'boolean' | 'select' | 'text';

export interface FieldDef {
  /** SettingsTree 内的键（组内路径，如 'mtimeToleranceSec'） */
  key: string;
  label: string;
  type: FieldType;
  /** select 的选项 */
  options?: Array<{ value: string; label: string }>;
  min?: number;
  max?: number;
  step?: number;
  /** 帮助文本 */
  help?: string;
  /** 未交付字段（置灰 + 阶段说明，如同步页 P8） */
  phaseNote?: string;
  /** 字段缺省值（缺省按 type 推导；布尔开关需非 false 缺省时显式声明） */
  default?: unknown;
}

export interface SettingsPage {
  id: string;
  title: string;
  icon: string;
  /** 该页适用的作用域集（程序选项页不含会话作用域） */
  scope: 'session-scoped' | 'app';
  fields: FieldDef[];
  /**
   * P10：结构化页（SchemaForm 之外的专用编辑器组件）。
   * - 'fileFormats'：格式列表/掩码/语法元素/导入导出（FileFormatsPage）；
   * - 'compareRules'：重要性开关 + 元素勾选 + 格式绑定（CompareRulesPage）。
   * fields 仍声明该页的标量字段（生效预览与默认值口径），由专用组件渲染。
   */
  custom?: 'fileFormats' | 'compareRules';
}

export const COMPARE_PAGE: SettingsPage = {
  id: 'compare',
  title: '比较',
  icon: '⚖️',
  scope: 'session-scoped',
  fields: [
    {
      key: 'mtimeToleranceSec',
      label: '时间戳容差（秒）',
      type: 'number',
      min: 0,
      max: 3600,
      step: 1,
      default: 2,
      help: '两侧修改时间相差在该容差内视为相同（引擎 CompareCriteria.mtimeToleranceSec）',
    },
    {
      key: 'contentCompare',
      label: '内容比较',
      type: 'select',
      options: [
        { value: 'never', label: '不比较内容（仅时间戳/大小）' },
        { value: 'auto', label: '自动（时间戳不同才读内容）' },
        { value: 'always', label: '总是比较内容' },
      ],
      default: 'auto',
      help: '快速相同跳过/覆盖策略（ContentCompareMode）',
    },
    {
      key: 'contentMethod',
      label: '内容比较方法',
      type: 'select',
      options: [
        { value: 'crc', label: 'CRC 比较（快；zip/快照等预计算 CRC 直接复用）' },
        { value: 'binary', label: '二进制比较（逐字节）' },
        { value: 'rulesBased', label: '基于规则的比较（忽略行尾/空白/注释等不重要差异）' },
      ],
      default: 'crc',
      help: 'FR-DIR-011 三方式；「操作 > 比较内容」也用此方法（ContentCompareMethod）',
    },
    {
      key: 'ignoreDstHour',
      label: '忽略夏令时差异（±1 小时）',
      type: 'boolean',
      default: true,
      help: '忽略正好 1 小时的 mtime 差异（CompareCriteria.ignoreDstHour，默认开）',
    },
    {
      key: 'ignoreTzHour',
      label: '忽略时区差异（整小时倍数）',
      type: 'boolean',
      default: false,
      help: '忽略整小时倍数的 mtime 差异（CompareCriteria.ignoreTzHour）',
    },
    {
      key: 'ignoreTimestamp',
      label: '忽略时间戳差异',
      type: 'boolean',
      default: false,
      help: '完全跳过 mtime 判异（CompareCriteria.ignoreTimestamp；引擎已生效）',
    },
    {
      key: 'compareCase',
      label: '比较文件名大小写',
      type: 'boolean',
      default: true,
      help: '文件名仅大小写不同也判为差异（CompareCriteria.compareCase，默认开）',
    },
    {
      key: 'compareAttributes',
      label: '比较文件属性',
      type: 'boolean',
      default: false,
      help: '比较 DOS 属性位（FR-DIR-010；默认关，复制文件会改变存档位）',
    },
    {
      key: 'attributeLetters',
      label: '参与比较的属性字母',
      type: 'text',
      help: '如 rhsa；留空 = 全部属性位（仅在勾选「比较文件属性」时生效）',
    },
    {
      key: 'unixMeta',
      label: '比较 Unix 元数据',
      type: 'boolean',
      default: false,
      help: '比较权限位 / 所有者 UID / 组 GID（CompareCriteria.unixMeta）',
    },
  ],
};

export const SYNC_PAGE: SettingsPage = {
  id: 'sync',
  title: '同步',
  icon: '🔄',
  scope: 'session-scoped',
  fields: [
    {
      key: 'preset',
      label: '同步方法',
      type: 'select',
      options: [
        { value: 'updateLeftToRight', label: '更新右侧（较新+左孤立 → 右）' },
        { value: 'updateRightToLeft', label: '更新左侧（较新+右孤立 → 左）' },
        { value: 'updateBoth', label: '双向更新（两侧较新+孤立互拷）' },
        { value: 'mirrorLeftToRight', label: '镜像到右侧（左 → 右，删右孤立）' },
        { value: 'mirrorRightToLeft', label: '镜像到左侧（右 → 左，删左孤立）' },
      ],
      default: 'mirrorLeftToRight',
      help: '同步视图「同步方法」下拉的初始方法（SyncPreset 五预设）',
    },
    {
      key: 'deleteOrphans',
      label: '删除孤立项（镜像类）',
      type: 'boolean',
      default: true,
      help: '关闭即保留对侧孤立项（仅复制不删除）',
    },
    {
      key: 'leftWins',
      label: '时间冲突左侧优先',
      type: 'boolean',
      default: false,
      help: '关闭 = 较新者胜（相等取左）；开启 = 左侧优先',
    },
    {
      key: 'readonlySide',
      label: '只读侧（不写入该侧）',
      type: 'select',
      options: [
        { value: 'none', label: '无' },
        { value: 'left', label: '左侧只读' },
        { value: 'right', label: '右侧只读' },
      ],
      default: 'none',
    },
    {
      key: 'syncEmptyDirs',
      label: '同步空文件夹',
      type: 'boolean',
      default: true,
      help: '关闭 = 孤立空目录跳过（不复制不删除）',
    },
  ],
};

export const GENERAL_PAGE: SettingsPage = {
  id: 'general',
  title: '通用',
  icon: '⚙️',
  scope: 'app',
  fields: [
    {
      key: 'showHomeOnStart',
      label: '启动时显示主页视图',
      type: 'boolean',
      default: true,
      help: 'SET-005：默认显示主页；关闭后启动时自动恢复上次未关闭的工作区标签',
    },
    {
      key: 'closeWindowOnLastTab',
      label: '关闭最后一个会话标签时关闭窗口',
      type: 'boolean',
      default: false,
      help: 'FR-WIN-001：多窗口时关闭最后非主页标签会关闭该窗口；最后一个窗口则切回已有主页标签（默认关）',
    },
    {
      key: 'confirmBeforeSave',
      label: '关闭命名会话前确认保存',
      type: 'boolean',
      default: true,
      help: 'FR-SES-001：关闭有未保存修改的命名会话前提示（文件未落盘编辑仍始终保护）',
    },
    {
      key: 'showSessionPanel',
      label: '显示会话管理面板',
      type: 'boolean',
      default: true,
      help: 'FR-HOME-002：主页左侧会话树常驻（F9 切换）',
    },
  ],
};

export const FILE_FORMATS_PAGE: SettingsPage = {
  id: 'fileFormats',
  title: '文件格式',
  icon: '🧩',
  scope: 'app',
  custom: 'fileFormats',
  fields: [
    {
      key: 'custom',
      label: '自定义格式',
      type: 'text',
      help: '自定义格式定义（FileFormatsPage 结构化编辑；此处仅生效预览）',
    },
    {
      key: 'builtinOverrides',
      label: '内置格式覆盖',
      type: 'text',
      help: '内置格式的启用/掩码覆盖（FileFormatsPage 结构化编辑）',
    },
  ],
};

/**
 * P10 比较规则页（FR-TXT-010）：重要性开关 + 元素勾选 + 格式绑定。
 * 会话级资源 → session-scoped（四层作用域；缺省写 session-defaults.json
 * 的类型默认层）。fields 与 CompareRulesState 的开关一一对应
 * （eol/encoding 缺省 true = 引擎 ImportanceOptions::default）。
 */
export const COMPARE_RULES_PAGE: SettingsPage = {
  id: 'compareRules',
  title: '比较规则',
  icon: '📋',
  scope: 'session-scoped',
  custom: 'compareRules',
  fields: [
    {
      key: 'leadingWsUnimportant',
      label: '行首空白不重要',
      type: 'boolean',
      help: 'FR-TXT-010 空白三类',
    },
    {
      key: 'embeddedWsUnimportant',
      label: '嵌入空白不重要',
      type: 'boolean',
      help: '连续空白折叠为一个空格',
    },
    {
      key: 'trailingWsUnimportant',
      label: '行尾空白不重要',
      type: 'boolean',
      help: 'FR-TXT-010 空白三类',
    },
    {
      key: 'caseUnimportant',
      label: '字符大小写不重要',
      type: 'boolean',
      help: '"其他所有内容"区分大小写开关的反面',
    },
    {
      key: 'eolStyleUnimportant',
      label: '行尾风格不重要',
      type: 'boolean',
      default: true,
      help: 'CRLF/LF/CR 差异不重要（引擎缺省 true）',
    },
    {
      key: 'encodingUnimportant',
      label: '纯编码差异不重要',
      type: 'boolean',
      default: true,
      help: '默认 true：纯编码/BOM 差异忽略；取消勾选后文本相同但编码/BOM 不同也判重要差异',
    },
    {
      key: 'formatBindings',
      label: '格式绑定（不重要元素）',
      type: 'text',
      help: 'formatId -> 不重要语法元素名集（CompareRulesPage 结构化编辑）',
    },
  ],
};

export const SETTINGS_PAGES: readonly SettingsPage[] = [
  COMPARE_PAGE,
  SYNC_PAGE,
  GENERAL_PAGE,
  FILE_FORMATS_PAGE,
  COMPARE_RULES_PAGE,
];

export function pageById(id: string | undefined): SettingsPage {
  return SETTINGS_PAGES.find((p) => p.id === id) ?? COMPARE_PAGE;
}

/** 会话作用域下拉项（FR-SES-006：scope 由可用层过滤） */
export interface ScopeOption {
  value: SettingsScope;
  label: string;
}

/** 字段默认值（schema 内聚，避免散落的 magic default） */
export function fieldDefault(field: FieldDef): unknown {
  if (field.default !== undefined) return field.default;
  switch (field.type) {
    case 'number':
      return field.key === 'mtimeToleranceSec' ? 2 : 0;
    case 'boolean':
      return false;
    case 'select':
      return field.options?.[0]?.value ?? '';
    case 'text':
      return '';
  }
}

/** 读取某组某键的值（层缺失回落默认值） */
export function readFieldValue(
  layer: { [group: string]: { [key: string]: unknown } } | null | undefined,
  group: string,
  field: FieldDef,
): unknown {
  const v = layer?.[group]?.[field.key];
  return v === undefined ? fieldDefault(field) : v;
}
