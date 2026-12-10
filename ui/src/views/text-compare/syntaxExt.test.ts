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

  // ---- 自定义格式优先级回归（review 2026-12-10）----

  it('自定义格式带 grammar → 用格式自己的语法，不被扩展名语言包遮蔽', async () => {
    const custom: FileFormatSpec = {
      id: 'custom-conf',
      enabled: true,
      masks: ['*.conf'],
      viewKind: 'text',
      grammar: [
        {
          name: '注释',
          items: [{ kind: 'delimited', tokens: [], start: '#', toEol: true, regex: false }],
        },
      ],
    };
    // 用户自定义排在最前（首匹配优先）：*.conf 同时在 builtin-ini 的掩码里
    const formats = [custom, ...BUILTIN_FORMAT_CATALOG];
    // 语言停在「格式自带」：此前落扩展名兜底被接管成 INI 语言包
    expect(syntaxLangIdOf('app.conf', formats)).toBeNull();
    const ext = await loadSyntaxExtension('app.conf', formats, true);
    expect(ext).toBeTruthy();
    const names = nodeNames('# 注释\nkey = value\n', ext);
    expect(names).toContain('comment');
  });

  it('自定义格式无 grammar → 仍按扩展名兜底语言包（行为不变）', async () => {
    const plain: FileFormatSpec = {
      id: 'custom-mycfg',
      enabled: true,
      masks: ['*.mycfg'],
      viewKind: 'text',
    };
    const formats = [plain, ...BUILTIN_FORMAT_CATALOG];
    // .mycfg 不在任何掩码/扩展名表里 → 无语言；换成落在扩展名表里的扩展名验证兜底仍在
    expect(syntaxLangIdOf('a.cfg2', formats)).toBeNull();
    expect(
      syntaxLangIdOf('b.conf', [
        plain,
        ...BUILTIN_FORMAT_CATALOG.filter((f) => f.id !== 'builtin-ini'),
      ]),
    ).toBe('ini');
    expect(await loadSyntaxExtension('a.myini', [plain], true)).toBeNull();
  });

  it('内置 jsts 仍按扩展名分语言（扩展名兜底是它的设计路径，不被 grammar 切断）', async () => {
    expect(syntaxLangIdOf('a.js', BUILTIN_FORMAT_CATALOG)).toBe('javascript');
    expect(syntaxLangIdOf('a.ts', BUILTIN_FORMAT_CATALOG)).toBe('typescript');
    expect(await loadSyntaxExtension('a.js', BUILTIN_FORMAT_CATALOG, true)).toBeTruthy();
  });
});
