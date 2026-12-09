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
        { kind: 'delimited', tokens: [], start: '"', end: '"', escape: '\\', toEol: false, regex: false },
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
      grammar: [
        { name: '属性', items: [{ kind: 'column', from: 5, to: 8 }] },
      ],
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
        { name: '标题', items: [{ kind: 'rowTitle', pattern: '\\f.*', lines: 1, orFirstLine: true }] },
      ],
    };
    const lang = grammarLanguageOf(fmt);
    // 首行的 \f 标题行被着色
    expect(nodeNames('\fTITLE\nother\n', lang)).toContain('heading');
  });
});
