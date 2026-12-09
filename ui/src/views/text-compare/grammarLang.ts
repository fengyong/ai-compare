import { StreamLanguage } from '@codemirror/language';
import { tags as t } from '@lezer/highlight';
import type { Extension } from '@codemirror/state';
import type { StringStream } from '@codemirror/language';
import type { FileFormatSpec, GrammarItemSpec } from '../../protocol/types';
import { firstMatchingFormat, grammarOf, itemsOf } from '../../shell/settings/formatsModel';

/**
 * 「格式自带语法」的高亮兜底（BC 的机制）。
 *
 * BC5 的语法元素是**文件格式的一部分**（格式定义注释/字符串/关键字…），
 * 用户自定义格式同样带语法。纯语言包覆盖不到的格式（本仓库的自定义格式、
 * 分页报表等）就按它自己的 grammar 上色 —— 不引入新依赖，也不需要为每种
 * 配置格式各写一个解析器。
 *
 * 元素名 → 配色（内置目录用中文元素名：注释/字符串/…；用户格式可用英文）。
 * StreamLanguage 的 token 返回**样式名**，再由 tokenTable 映射到 Lezer 标签。
 */

/** 元素名 → 样式名（未识别的元素名不着色） */
function styleOf(elementName: string): string | null {
  const n = elementName.trim().toLowerCase();
  if (n === '注释' || n === 'comment' || n === 'comments') return 'comment';
  if (n === '字符串' || n === 'string' || n === 'strings') return 'string';
  if (n === '数字' || n === 'number' || n === 'numbers') return 'number';
  if (n === '关键字' || n === 'keyword' || n === 'keywords') return 'keyword';
  if (n === '变量' || n === 'variable' || n === 'variables') return 'variable';
  if (n === '函数' || n === 'function' || n === 'functions') return 'function';
  if (n === '类型' || n === 'type' || n === 'types') return 'type';
  if (n === '属性' || n === 'property' || n === 'properties') return 'property';
  if (n === '标题' || n === 'heading' || n === 'headings') return 'heading';
  if (n === '链接' || n === 'link' || n === 'links') return 'link';
  return null;
}

/** 样式名 → Lezer 标签（与 cmDecorations 的 aicHighlightStyle 对齐） */
const TOKEN_TABLE = {
  comment: t.comment,
  string: t.string,
  number: t.number,
  keyword: t.keyword,
  variable: t.variableName,
  function: t.function(t.variableName),
  type: t.typeName,
  property: t.propertyName,
  heading: t.heading,
  link: t.link,
};

/** 词法状态：CM 的 StreamLanguage 每次只喂**一行**，行号由我们自己数 */
interface GrammarState {
  /** 当前行号（1 起） */
  line: number;
}

/** 语法项在当前位置是否命中；命中则推进 stream 并返回 true */
function matchItem(item: GrammarItemSpec, stream: StringStream, state: GrammarState): boolean {
  if (item.kind === 'delimited') {    const start = item.start ?? '';
    if (!start) return false;
    if (!stream.string.startsWith(start, stream.pos)) return false;
    if (item.toEol) {
      // 行注释：吃到行尾
      while (!stream.eol()) stream.next();
      return true;
    }
    const end = item.end;
    if (!end) {
      // 无结束符：只吃掉起始符
      for (let i = 0; i < start.length; i++) stream.next();
      return true;
    }
    const esc = item.escape;
    let idx = stream.pos + start.length;
    while (idx < stream.string.length) {
      if (esc && stream.string[idx] === esc) {
        idx += 2;
        continue;
      }
      if (stream.string.startsWith(end, idx)) {
        idx += end.length;
        break;
      }
      idx++;
    }
    stream.pos = Math.min(idx, stream.string.length);
    return true;
  }
  if (item.kind === 'text') {
    // text：匹配串（regex=true 时按正则，否则按字面量）
    const pattern = item.pattern ?? '';
    if (!pattern) return false;
    if (item.regex) {
      let re: RegExp | null = null;
      try {
        re = new RegExp(pattern, item.caseSensitive === false ? 'i' : '');
      } catch {
        re = null;
      }
      if (!re) return false;
      // pattern 语义「本行内匹配」：不跨行
      const lineEnd = stream.string.indexOf('\n', stream.pos);
      const limit = lineEnd < 0 ? stream.string.length : lineEnd;
      const m = re.exec(stream.string.slice(stream.pos, limit));
      if (!m || m.index < 0 || m[0].length === 0) return false;
      stream.pos += m.index + m[0].length;
      return true;
    }
    if (!stream.string.startsWith(pattern, stream.pos)) return false;
    for (let i = 0; i < pattern.length; i++) stream.next();
    return true;
  }
  if (item.kind === 'list') {
    // 逐行 token 列表（关键字清单一类）：命中即着色
    const tokens = item.tokens ?? [];
    for (const tk of tokens) {
      if (!tk) continue;
      if (item.regex) {
        let re: RegExp | null = null;
        try {
          re = new RegExp(tk, item.caseSensitive === false ? 'i' : '');
        } catch {
          re = null;
        }
        if (!re) continue;
        const m = re.exec(stream.string.slice(stream.pos));
        if (!m || m.index !== 0 || m[0].length === 0) continue;
        stream.pos += m[0].length;
        return true;
      }
      if (!stream.string.startsWith(tk, stream.pos)) continue;
      // 词边界：后面不能紧跟标识符字符
      const after = stream.string[stream.pos + tk.length] ?? '';
      if (/[\w一-龥]/.test(after)) continue;
      for (let i = 0; i < tk.length; i++) stream.next();
      return true;
    }
    return false;
  }
  if (item.kind === 'column') {
    // 列类别：起始列-结束列（1 起；to 缺省 = 到行尾）
    const col = stream.column();
    const from = item.from ?? 1;
    const to = item.to ?? Number.MAX_SAFE_INTEGER;
    if (col < from || col > to) return false;
    // 吃掉该列范围内的词（到空白/行尾/列末）
    while (!stream.eol() && stream.column() <= to && !/\s/.test(stream.peek() ?? '')) {
      stream.next();
    }
    return true;
  }
  if (item.kind === 'rowTitle') {
    // 页面标题：前 lines 行（含首行）或「或第 1 行」，只在线首匹配
    const lines = item.lines ?? 1;
    const applies = item.orFirstLine ? state.line === 1 : state.line <= lines;
    if (!applies) return false;
    if (!stream.sol()) return false;
    const pattern = item.pattern ?? '';
    if (!pattern) return false;
    let re: RegExp | null = null;
    try {
      re = new RegExp(pattern, item.caseSensitive === false ? 'i' : '');
    } catch {
      re = null;
    }
    if (re) {
      const m = re.exec(stream.string.slice(stream.pos));
      if (!m || m.index !== 0 || m[0].length === 0) return false;
      stream.pos += m[0].length;
      return true;
    }
    if (!stream.string.startsWith(pattern, stream.pos)) return false;
    for (let i = 0; i < pattern.length; i++) stream.next();
    return true;
  }
  return false;
}

/**
 * 由格式的 grammar 造一个 CodeMirror 语言扩展。
 * 没有任何可着色的元素 → null（回退纯文本）。
 */
export function grammarLanguageOf(fmt: FileFormatSpec | null): Extension | null {
  if (!fmt) return null;
  const elements = grammarOf(fmt)
    .map((el) => ({ style: styleOf(el.name), items: itemsOf(el) }))
    .filter((el) => el.style !== null && el.items.length > 0);
  if (elements.length === 0) return null;

  return StreamLanguage.define({
    name: `aic-grammar-${fmt.id}`,
    tokenTable: TOKEN_TABLE,
    startState: () => ({ line: 0 }),
    token(stream: StringStream, state: GrammarState): string | null {
      // CM 每次喂一行：行首即为新的一行
      if (stream.sol()) state.line += 1;
      for (const el of elements) {
        for (const item of el.items) {
          if (matchItem(item, stream, state)) return el.style;
        }
      }
      // 没命中任何语法项：吃一个字符走默认色
      stream.next();
      return null;
    },
  });
}

/** 按文件名找格式 → 用它的 grammar 造高亮扩展 */
export function grammarLangFor(
  fileName: string,
  formats: readonly FileFormatSpec[],
): Extension | null {
  const fmt = firstMatchingFormat([...formats], fileName);
  return grammarLanguageOf(fmt);
}
