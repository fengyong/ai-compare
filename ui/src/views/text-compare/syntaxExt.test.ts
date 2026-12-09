import { describe, expect, it } from 'vitest';
import { EditorState } from '@codemirror/state';
import { syntaxTree } from '@codemirror/language';
import { loadSyntaxExtension, syntaxLangIdOf } from './syntaxExt';
import { BUILTIN_FORMAT_CATALOG } from '../../shell/settings/formatsModel';
import type { FileFormatSpec } from '../../protocol/types';

/**
 * 语法高亮扩展的统一入口：
 * 格式注册表 → 语言包 → 格式自带 grammar 兜底 → 纯文本。
 */

/** 语法树里的节点名（真实解析器产出的标签） */
function nodeNames(doc: string, lang: unknown): string[] {
  const state = EditorState.create({ doc, extensions: [lang as never] });
  const names: string[] = [];
  syntaxTree(state).iterate({ enter: (node) => void names.push(node.name) });
  return names;
}

describe('syntaxExt：语法高亮扩展解析', () => {
  it('TOML 等常规格式走语言包', async () => {
    expect(syntaxLangIdOf('config.toml', BUILTIN_FORMAT_CATALOG)).toBe('toml');
    const ext = await loadSyntaxExtension('config.toml', BUILTIN_FORMAT_CATALOG, true);
    expect(ext).toBeTruthy();
  });

  it('YAML / XML / HTML / CSS / SQL / Shell 都有语言包', async () => {
    for (const f of ['a.yaml', 'a.xml', 'a.html', 'a.css', 'a.sql', 'a.sh']) {
      const ext = await loadSyntaxExtension(f, BUILTIN_FORMAT_CATALOG, true);
      expect(ext, f).toBeTruthy();
    }
  });

  it('YAML 用 Lezer 解析器：注释与键真的被解析成节点（不是只加载成功）', async () => {
    const ext = await loadSyntaxExtension('a.yaml', BUILTIN_FORMAT_CATALOG, true);
    expect(ext).toBeTruthy();
    const names = nodeNames('# 注释\nkey: value\n', ext);
    expect(names.some((n) => n === 'Comment' || n === 'comment')).toBe(true);
    expect(names.some((n) => n.includes('Key') || n.includes('key'))).toBe(true);
  });

  it('TOML 用 legacy-modes 词法器：注释与字符串成节点', async () => {
    const ext = await loadSyntaxExtension('a.toml', BUILTIN_FORMAT_CATALOG, true);
    expect(ext).toBeTruthy();
    const names = nodeNames('# 注释\nkey = "值"\n', ext);
    expect(names).toContain('comment');
    expect(names).toContain('string');
  });

  it('无语言包的格式 → 按格式自带 grammar 兜底（自定义格式同样能着色）', async () => {
    const custom: FileFormatSpec = {
      id: 'custom-myconf',
      enabled: true,
      masks: ['*.myconf'],
      viewKind: 'text',
      grammar: [
        {
          name: '注释',
          items: [{ kind: 'delimited', tokens: [], start: '#', toEol: true, regex: false }],
        },
      ],
    };
    const ext = await loadSyntaxExtension('a.myconf', [...BUILTIN_FORMAT_CATALOG, custom], true);
    expect(ext).toBeTruthy();
  });

  it('语法开关关闭 → null（纯文本）', async () => {
    const ext = await loadSyntaxExtension('config.toml', BUILTIN_FORMAT_CATALOG, false);
    expect(ext).toBeNull();
  });

  it('既无语言包又无 grammar → null（纯文本）', async () => {
    const plain: FileFormatSpec = {
      id: 'custom-plain',
      enabled: true,
      masks: ['*.plain'],
      viewKind: 'text',
    };
    const ext = await loadSyntaxExtension('a.plain', [...BUILTIN_FORMAT_CATALOG, plain], true);
    expect(ext).toBeNull();
  });
});
