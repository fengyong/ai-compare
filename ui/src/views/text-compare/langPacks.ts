import { LanguageSupport, LRLanguage, StreamLanguage } from '@codemirror/language';
import type { Extension } from '@codemirror/state';
import type { LangId } from './langDetect';

/**
 * 语言包按需加载（FR-TXT-013/014；常用集覆盖「常规格式」）。
 *
 * 动态 import → Vite 自动分包：未用到的语言包不进主 bundle；
 * 无语言包（resolveLangId 为 null 或加载失败）回退纯文本，或走
 * grammarLang.ts 的「格式自带语法」兜底高亮。
 * 加载结果按语言缓存（同一会话不重复请求）。
 *
 * 语言来源分两类：
 * - CodeMirror 官方/Lezer 解析器：JS/TS/JSON/Markdown/Python/Rust/XML/HTML/CSS/SQL/YAML；
 * - `@codemirror/legacy-modes` 的流式词法器：TOML/Shell/C 系/Go/Perl/Ruby/Lua/INI/Dockerfile/Diff。
 */

/** legacy-modes 导出的 StreamParser → CM 扩展 */
function stream(parser: Parameters<typeof StreamLanguage.define>[0]): Extension {
  return StreamLanguage.define(parser);
}

const LOADERS: Record<LangId, () => Promise<Extension> | Extension> = {
  javascript: () => import('@codemirror/lang-javascript').then((m) => m.javascript()),
  typescript: () =>
    import('@codemirror/lang-javascript').then((m) => m.javascript({ typescript: true })),
  json: () => import('@codemirror/lang-json').then((m) => m.json()),
  markdown: () => import('@codemirror/lang-markdown').then((m) => m.markdown()),
  python: () => import('@codemirror/lang-python').then((m) => m.python()),
  rust: () => import('@codemirror/lang-rust').then((m) => m.rust()),
  xml: () => import('@codemirror/lang-xml').then((m) => m.xml()),
  html: () => import('@codemirror/lang-html').then((m) => m.html()),
  css: () => import('@codemirror/lang-css').then((m) => m.css()),
  sql: () => import('@codemirror/lang-sql').then((m) => m.sql()),
  // YAML：Lezer 官方解析器（比 legacy-modes 的流式词法器更准）
  yaml: () =>
    import('@lezer/yaml').then(
      (m) => new LanguageSupport(LRLanguage.define({ parser: m.parser })),
    ),
  toml: () => import('@codemirror/legacy-modes/mode/toml').then((m) => stream(m.toml)),
  shell: () => import('@codemirror/legacy-modes/mode/shell').then((m) => stream(m.shell)),
  c: () => import('@codemirror/legacy-modes/mode/clike').then((m) => stream(m.c)),
  cpp: () => import('@codemirror/legacy-modes/mode/clike').then((m) => stream(m.cpp)),
  csharp: () => import('@codemirror/legacy-modes/mode/clike').then((m) => stream(m.csharp)),
  java: () => import('@codemirror/legacy-modes/mode/clike').then((m) => stream(m.java)),
  kotlin: () => import('@codemirror/legacy-modes/mode/clike').then((m) => stream(m.kotlin)),
  go: () => import('@codemirror/legacy-modes/mode/go').then((m) => stream(m.go)),
  perl: () => import('@codemirror/legacy-modes/mode/perl').then((m) => stream(m.perl)),
  ruby: () => import('@codemirror/legacy-modes/mode/ruby').then((m) => stream(m.ruby)),
  lua: () => import('@codemirror/legacy-modes/mode/lua').then((m) => stream(m.lua)),
  ini: () => import('@codemirror/legacy-modes/mode/properties').then((m) => stream(m.properties)),
  dockerfile: () =>
    import('@codemirror/legacy-modes/mode/dockerfile').then((m) => stream(m.dockerFile)),
  diff: () => import('@codemirror/legacy-modes/mode/diff').then((m) => stream(m.diff)),
};

const cache = new Map<LangId, Extension>();

/** 加载语言扩展（命中缓存即同步返回；失败/无包返回 null = 纯文本） */
export async function loadLangExtension(id: LangId | null): Promise<Extension | null> {
  if (!id) return null;
  const hit = cache.get(id);
  if (hit) return hit;
  try {
    const ext = await LOADERS[id]();
    cache.set(id, ext);
    return ext;
  } catch {
    return null;
  }
}

/** 已缓存的语言（同步，供测试/诊断） */
export function cachedLangs(): LangId[] {
  return [...cache.keys()];
}
