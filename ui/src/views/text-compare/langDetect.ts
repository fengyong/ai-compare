/**
 * 语法高亮语言探测（FR-TXT-013/014）：**以「文件格式注册表」为准**。
 *
 * BC5 的文本比较按**文件格式**决定语法元素（格式自带 grammar：注释/字符串/
 * 关键字…），不是按扩展名硬编码一张表。这里同构：
 * 1. 先用格式注册表（内置目录 + 用户自定义）按掩码匹配文件 → 命中格式 id；
 * 2. 格式 id → 语言包（内置目录里语言唯一确定的那些）；
 * 3. 该格式没有专属语言包（如 jsts 要按扩展名分 JS/TS）→ 回退**扩展名映射**；
 * 4. 仍无 → null（纯文本）。
 *
 * 纯映射层（可单测）；语言包动态加载见 langPacks.ts（CM 层，按需 import），
 * 语法（grammar）兜底见 grammarLang.ts。
 */

import { firstMatchingFormat } from '../../shell/settings/formatsModel';
import type { FileFormatSpec } from '../../protocol/types';

export type LangId =
  | 'javascript'
  | 'typescript'
  | 'json'
  | 'markdown'
  | 'python'
  | 'rust'
  | 'toml'
  | 'yaml'
  | 'xml'
  | 'html'
  | 'css'
  | 'sql'
  | 'shell'
  | 'c'
  | 'cpp'
  | 'csharp'
  | 'java'
  | 'kotlin'
  | 'go'
  | 'perl'
  | 'ruby'
  | 'lua'
  | 'ini'
  | 'dockerfile'
  | 'diff';

/** 扩展名 → 语言（格式注册表没命中或格式不唯一时的兜底） */
const EXT_MAP: Record<string, LangId> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  tsx: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  json: 'json',
  jsonc: 'json',
  md: 'markdown',
  markdown: 'markdown',
  py: 'python',
  pyi: 'python',
  rs: 'rust',
  toml: 'toml',
  yml: 'yaml',
  yaml: 'yaml',
  xml: 'xml',
  svg: 'xml',
  xsl: 'xml',
  html: 'html',
  htm: 'html',
  xhtml: 'html',
  vue: 'html',
  svelte: 'html',
  css: 'css',
  scss: 'css',
  less: 'css',
  sql: 'sql',
  sh: 'shell',
  bash: 'shell',
  zsh: 'shell',
  fish: 'shell',
  c: 'c',
  h: 'c',
  cc: 'cpp',
  cpp: 'cpp',
  cxx: 'cpp',
  hpp: 'cpp',
  cs: 'csharp',
  java: 'java',
  kt: 'kotlin',
  kts: 'kotlin',
  swift: 'cpp',
  m: 'cpp',
  mm: 'cpp',
  go: 'go',
  pl: 'perl',
  pm: 'perl',
  rb: 'ruby',
  lua: 'lua',
  ini: 'ini',
  cfg: 'ini',
  conf: 'ini',
  properties: 'ini',
  dockerfile: 'dockerfile',
  diff: 'diff',
  patch: 'diff',
};

/**
 * 内置格式 id → 语言（只列语言唯一的；jsts 这类要按扩展名再分的留空 → 走兜底）。
 */
const FORMAT_LANG: Record<string, LangId> = {
  'builtin-toml': 'toml',
  'builtin-yaml': 'yaml',
  'builtin-xml': 'xml',
  'builtin-json': 'json',
  'builtin-ini': 'ini',
  'builtin-python': 'python',
  'builtin-rust': 'rust',
  'builtin-sql': 'sql',
  'builtin-sh': 'shell',
  'builtin-perl': 'perl',
  'builtin-ruby': 'ruby',
  'builtin-lua': 'lua',
  'builtin-go': 'go',
  'builtin-cpp': 'cpp',
  'builtin-csharp': 'csharp',
  'builtin-java': 'java',
};

/** 由文件名取语言 id（纯扩展名口径）；无命中返回 null（回退纯文本） */
export function detectLangId(fileName: string): LangId | null {
  const dot = fileName.lastIndexOf('.');
  if (dot < 0 || dot === fileName.length - 1) {
    // 无扩展名：Dockerfile 这类「无扩展名但有格式」的文件
    // （Makefile 没有对应语言包 → 纯文本，不套 Dockerfile 的词法）
    const base = fileName.toLowerCase();
    if (base === 'dockerfile') return 'dockerfile';
    return null;
  }
  const ext = fileName.slice(dot + 1).toLowerCase();
  return EXT_MAP[ext] ?? null;
}

/**
 * 格式注册表口径的语言 id：命中格式 → 该格式的语言（无专属语言包则 null）。
 * 返回 null 时调用方继续走扩展名兜底。
 */
export function detectLangIdByFormat(
  fileName: string,
  formats: readonly FileFormatSpec[],
): LangId | null {
  const fmt = firstMatchingFormat([...formats], fileName);
  if (!fmt) return null;
  return FORMAT_LANG[fmt.id] ?? null;
}

/**
 * 解析语言 id（BC 口径：格式优先，扩展名兜底）。
 *
 * 命中的**用户自定义格式**自带语法（grammar）且无专属语言包时停在 null——
 * 语法就是该格式自己的 grammar。不能落扩展名兜底：那会拿别的语言包遮蔽
 * 自定义格式的语法（`app.conf` 命中用户自定义格式，却被扩展名映射接管成
 * INI 语言包，自定义的注释/字符串规则从未生效；BC 的语法元素是**格式的一
 * 部分**）。
 *
 * 内置格式不在此列：`builtin-jsts` 这类刻意按扩展名再分语言（FORMAT_LANG
 * 留空），扩展名兜底是它的设计路径，不能被「格式带 grammar」切断。
 *
 * @param fileName 文件名（决定格式与语言）
 * @param formats 生效格式列表（内置 + 用户自定义）
 */
export function resolveLangId(fileName: string, formats: readonly FileFormatSpec[]): LangId | null {
  const byFormat = detectLangIdByFormat(fileName, formats);
  if (byFormat) return byFormat;
  const fmt = firstMatchingFormat([...formats], fileName);
  if (fmt && formatHasGrammar(fmt) && !fmt.id.startsWith('builtin-')) return null;
  return detectLangId(fileName);
}

/** 语言显示名（视图工具栏/状态提示） */
export const LANG_LABELS: Record<LangId, string> = {
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  json: 'JSON',
  markdown: 'Markdown',
  python: 'Python',
  rust: 'Rust',
  toml: 'TOML',
  yaml: 'YAML',
  xml: 'XML',
  html: 'HTML',
  css: 'CSS',
  sql: 'SQL',
  shell: 'Shell',
  c: 'C',
  cpp: 'C++',
  csharp: 'C#',
  java: 'Java',
  kotlin: 'Kotlin',
  go: 'Go',
  perl: 'Perl',
  ruby: 'Ruby',
  lua: 'Lua',
  ini: 'INI',
  dockerfile: 'Dockerfile',
  diff: 'Diff',
};

/** 该格式是否带语法定义（grammar）——带但无语言包时走 grammar 兜底高亮 */
export function formatHasGrammar(fmt: FileFormatSpec): boolean {
  return (fmt.grammar ?? []).some((el) => (el.items ?? []).length > 0);
}
