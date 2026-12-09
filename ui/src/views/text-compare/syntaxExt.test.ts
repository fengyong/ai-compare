import { describe, expect, it } from 'vitest';
import { loadSyntaxExtension, syntaxLangIdOf } from './syntaxExt';
import { BUILTIN_FORMAT_CATALOG } from '../../shell/settings/formatsModel';
import type { FileFormatSpec } from '../../protocol/types';

/**
 * 语法高亮扩展的统一入口：
 * 格式注册表 → 语言包 → 格式自带 grammar 兜底 → 纯文本。
 */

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
