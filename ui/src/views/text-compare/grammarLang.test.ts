import { EditorState } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { describe, expect, it } from 'vitest';
import { grammarLangFor, grammarLanguageOf } from './grammarLang';
import { BUILTIN_FORMAT_CATALOG } from '../../shell/settings/formatsModel';
import type { FileFormatSpec } from '../../protocol/types';

/**
 * 「格式自带语法」的高亮兜底：BC 的语法元素是格式的一部分，
 * 没有专属语言包的格式（自定义格式 / 分页报表等）按自己的 grammar 上色。
 */

/** 取出语法树里的节点名（StreamLanguage 的 token 名 = tokenTable 的键） */
function nodeNames(doc: string, lang: unknown): string[] {
  const state = EditorState.create({
    doc,
    extensions: [lang as never],
  });
  const names: string[] = [];
  syntaxTree(state).iterate({ enter: (node) => void names.push(node.name) });
  return names;
}

/** 取出语法树里某类节点的区间（验证 token 边界用） */
function spansOf(doc: string, lang: unknown, name: string): Array<[number, number]> {
  const state = EditorState.create({ doc, extensions: [lang as never] });
  const out: Array<[number, number]> = [];
  syntaxTree(state).iterate({
    enter: (n) => void (n.name === name && out.push([n.from, n.to])),
  });
  return out;
}

const CUSTOM: FileFormatSpec = {
  id: 'custom-myconf',
  enabled: true,
  masks: ['*.myconf'],
  viewKind: 'text',
  grammar: [
    {
      name: '注释',
      items: [{ kind: 'delimited', tokens: [], start: '#', toEol: true, regex: false }],
    },
    {
      name: '字符串',
      items: [
        {
          kind: 'delimited',
          tokens: [],
          start: '"',
          end: '"',
          escape: '\\',
          toEol: false,
          regex: false,
        },
      ],
    },
  ],
};

describe('grammarLang：按格式自带 grammar 高亮', () => {
  it('无格式 / 无语法元素 → null（回退纯文本）', () => {
    expect(grammarLanguageOf(null)).toBeNull();
    expect(grammarLanguageOf({ id: 'x', enabled: true, viewKind: 'text' })).toBeNull();
    expect(
      grammarLanguageOf({
        id: 'x',
        enabled: true,
        viewKind: 'text',
        grammar: [{ name: '注释', items: [] }],
      }),
    ).toBeNull();
  });

  it('注释与字符串按 grammar 上色', () => {
    const lang = grammarLanguageOf(CUSTOM);
    expect(lang).toBeTruthy();
    const names = nodeNames('# 这是注释\nkey = "值"\n', lang);
    expect(names).toContain('comment');
    expect(names).toContain('string');
  });

  it('转义不影响字符串收尾', () => {
    const lang = grammarLanguageOf(CUSTOM);
    const names = nodeNames('a = "带 \\" 转义"\n', lang);
    expect(names).toContain('string');
  });

  it('按文件名找格式 → 用它的 grammar', () => {
    const formats = [...BUILTIN_FORMAT_CATALOG, CUSTOM];
    expect(grammarLangFor('a.myconf', formats)).toBeTruthy();
    // 未命中任何格式 → null
    expect(grammarLangFor('a.unknown-ext', formats)).toBeNull();
  });

  it('内置 TOML 格式带 grammar（注释 + 字符串）→ 可高亮', () => {
    const toml = BUILTIN_FORMAT_CATALOG.find((f) => f.id === 'builtin-toml');
    expect(toml).toBeTruthy();
    const lang = grammarLanguageOf(toml ?? null);
    expect(lang).toBeTruthy();
    const names = nodeNames('# 注释\nkey = "值"\n', lang);
    expect(names).toContain('comment');
    expect(names).toContain('string');
  });

  it('list 类别：关键字清单按词边界着色', () => {
    const fmt: FileFormatSpec = {
      id: 'custom-kw',
      enabled: true,
      masks: ['*.kw'],
      viewKind: 'text',
      grammar: [
        {
          name: '关键字',
          items: [{ kind: 'list', tokens: ['true', 'false'], regex: false, caseSensitive: true }],
        },
      ],
    };
    const lang = grammarLanguageOf(fmt);
    const names = nodeNames('true false truthful\n', lang);
    expect(names).toContain('keyword');
  });

  it('column 类别：指定列范围内着色', () => {
    const fmt: FileFormatSpec = {
      id: 'custom-col',
      enabled: true,
      masks: ['*.col'],
      viewKind: 'text',
      grammar: [{ name: '属性', items: [{ kind: 'column', from: 5, to: 8 }] }],
    };
    const lang = grammarLanguageOf(fmt);
    // 属性元素映射到 t.propertyName（语法树节点名 = 标签名）
    expect(nodeNames('abcd efgh ijkl\n', lang)).toContain('propertyName');
  });

  it('rowTitle 类别：只在前 N 行（或第 1 行）着色', () => {
    const fmt: FileFormatSpec = {
      id: 'custom-title',
      enabled: true,
      masks: ['*.title'],
      viewKind: 'text',
      grammar: [
        {
          name: '标题',
          items: [{ kind: 'rowTitle', pattern: '\\f.*', lines: 1, orFirstLine: true }],
        },
      ],
    };
    const lang = grammarLanguageOf(fmt);
    // 首行的 \f 标题行被着色
    expect(nodeNames('\fTITLE\nother\n', lang)).toContain('heading');
  });

  // ---- 口径回归（review 2026-12-10）----

  it('text 正则项必须命中在当前位置（"abc 123" 只有 123 是数字）', () => {
    const fmt: FileFormatSpec = {
      id: 'custom-num',
      enabled: true,
      masks: ['*.num'],
      viewKind: 'text',
      grammar: [{ name: '数字', items: [{ kind: 'text', pattern: '\\d+', regex: true }] }],
    };
    const lang = grammarLanguageOf(fmt);
    // 此前不设锚：前缀普通文本一起吞进数字 token（[0,7]）
    expect(spansOf('abc 123\n', lang, 'number')).toEqual([[4, 7]]);
  });

  it('list 关键词带左右词边界（"untrue" 不命中，独立的 true 命中）', () => {
    const fmt: FileFormatSpec = {
      id: 'custom-kwb',
      enabled: true,
      masks: ['*.kwb'],
      viewKind: 'text',
      grammar: [
        {
          name: '关键字',
          items: [{ kind: 'list', tokens: ['true'], regex: false, caseSensitive: true }],
        },
      ],
    };
    const lang = grammarLanguageOf(fmt);
    // 此前只查右词边界：untrue 下标 2..6 的 "true" 被当关键字
    expect(spansOf('untrue\n', lang, 'keyword')).toEqual([]);
    expect(spansOf('true untrue true\n', lang, 'keyword')).toEqual([
      [0, 4],
      [12, 16],
    ]);
  });

  it('column 类别按 1 起闭区间（第 1 列参与，to 约束住终点）', () => {
    const fmt: FileFormatSpec = {
      id: 'custom-col13',
      enabled: true,
      masks: ['*.col13'],
      viewKind: 'text',
      grammar: [{ name: '属性', items: [{ kind: 'column', from: 1, to: 3 }] }],
    };
    const lang = grammarLanguageOf(fmt);
    // 此前 from 按 0 起判（丢第 1 列）、to 在循环里判永远不生效（吃到词尾 [1,6]）
    expect(spansOf('abcdef ghij\n', lang, 'propertyName')).toEqual([[0, 3]]);
  });

  it('rowTitle 行号计入空行（空行后的第 3 行不再被当成第 2 行染色）', () => {
    const fmt: FileFormatSpec = {
      id: 'custom-title2',
      enabled: true,
      masks: ['*.title2'],
      viewKind: 'text',
      grammar: [
        {
          name: '标题',
          items: [{ kind: 'rowTitle', pattern: '.*', lines: 2, orFirstLine: false }],
        },
      ],
    };
    const lang = grammarLanguageOf(fmt);
    // 'a' 是第 1 行（前 2 行规则 → 标题色）；第 2 行是空行；TITLE 是第 3 行 → 不着色
    expect(spansOf('a\n\nTITLE\n', lang, 'heading')).toEqual([[0, 1]]);
    // 对照：无空行时前 2 行都着色
    expect(spansOf('l1\nl2\nl3\n', lang, 'heading')).toEqual([
      [0, 2],
      [3, 5],
    ]);
  });
});
