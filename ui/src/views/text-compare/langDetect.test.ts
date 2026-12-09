import { describe, expect, it } from 'vitest';
import {
  LANG_LABELS,
  detectLangId,
  detectLangIdByFormat,
  resolveLangId,
} from './langDetect';
import { BUILTIN_FORMAT_CATALOG } from '../../shell/settings/formatsModel';

describe('langDetect：语法高亮语言探测（格式注册表优先 + 扩展名兜底）', () => {
  it('常用集扩展名映射：js/ts/json/md/python/rust', () => {
    expect(detectLangId('main.js')).toBe('javascript');
    expect(detectLangId('app.mjs')).toBe('javascript');
    expect(detectLangId('index.ts')).toBe('typescript');
    expect(detectLangId('comp.tsx')).toBe('typescript');
    expect(detectLangId('package.json')).toBe('json');
    expect(detectLangId('README.md')).toBe('markdown');
    expect(detectLangId('main.py')).toBe('python');
    expect(detectLangId('lib.rs')).toBe('rust');
  });

  it('「常规格式」扩展名映射：toml/yaml/xml/html/css/sql/shell/C 系/go', () => {
    expect(detectLangId('config.toml')).toBe('toml');
    expect(detectLangId('config.yaml')).toBe('yaml');
    expect(detectLangId('config.yml')).toBe('yaml');
    expect(detectLangId('pom.xml')).toBe('xml');
    expect(detectLangId('index.html')).toBe('html');
    expect(detectLangId('main.css')).toBe('css');
    expect(detectLangId('schema.sql')).toBe('sql');
    expect(detectLangId('run.sh')).toBe('shell');
    expect(detectLangId('main.c')).toBe('c');
    expect(detectLangId('main.cpp')).toBe('cpp');
    expect(detectLangId('Program.cs')).toBe('csharp');
    expect(detectLangId('Main.java')).toBe('java');
    expect(detectLangId('main.go')).toBe('go');
    expect(detectLangId('app.ini')).toBe('ini');
    expect(detectLangId('tool.py')).toBe('python');
  });

  it('大小写不敏感（README.MD / CONFIG.TOML）', () => {
    expect(detectLangId('README.MD')).toBe('markdown');
    expect(detectLangId('Data.JSON')).toBe('json');
    expect(detectLangId('Config.TOML')).toBe('toml');
  });

  it('未知扩展名 → null（回退纯文本）；无扩展名的 Dockerfile 走格式包', () => {
    expect(detectLangId('data.xyz')).toBeNull();
    expect(detectLangId('')).toBeNull();
    expect(detectLangId('trailing.')).toBeNull();
    expect(detectLangId('Dockerfile')).toBe('dockerfile');
    // Makefile 没有对应语言包 → 纯文本（不套 Dockerfile 的词法）
    expect(detectLangId('Makefile')).toBeNull();
  });

  it('Ruby / Perl / Lua 各归各的语言（.rb 不是 Perl）', () => {
    expect(detectLangId('app.rb')).toBe('ruby');
    expect(detectLangId('script.pl')).toBe('perl');
    expect(detectLangId('main.lua')).toBe('lua');
  });

  it('格式注册表口径：按掩码命中的内置格式给出语言（BC 机制）', () => {
    expect(detectLangIdByFormat('config.toml', BUILTIN_FORMAT_CATALOG)).toBe('toml');
    expect(detectLangIdByFormat('app.yaml', BUILTIN_FORMAT_CATALOG)).toBe('yaml');
    expect(detectLangIdByFormat('pom.xml', BUILTIN_FORMAT_CATALOG)).toBe('xml');
    expect(detectLangIdByFormat('schema.sql', BUILTIN_FORMAT_CATALOG)).toBe('sql');
    expect(detectLangIdByFormat('run.sh', BUILTIN_FORMAT_CATALOG)).toBe('shell');
    expect(detectLangIdByFormat('app.ini', BUILTIN_FORMAT_CATALOG)).toBe('ini');
  });

  it('格式注册表未命中 / 格式无专属语言包 → 回退扩展名', () => {
    // 没有匹配的格式
    expect(detectLangIdByFormat('main.ts', BUILTIN_FORMAT_CATALOG)).toBeNull();
    // jsts 格式覆盖多种扩展名 → 语言要按扩展名再分
    expect(resolveLangId('main.ts', BUILTIN_FORMAT_CATALOG)).toBe('typescript');
    expect(resolveLangId('main.js', BUILTIN_FORMAT_CATALOG)).toBe('javascript');
    // 格式命中优先于扩展名（同名扩展名被前面的格式遮蔽时）
    expect(resolveLangId('config.toml', BUILTIN_FORMAT_CATALOG)).toBe('toml');
  });

  it('用户自定义格式也能给出语言（自定义格式 id 无专属语言包 → 扩展名兜底）', () => {
    const custom = [
      ...BUILTIN_FORMAT_CATALOG,
      {
        id: 'custom-myconf',
        enabled: true,
        masks: ['*.myconf'],
        viewKind: 'text' as const,
      },
    ];
    expect(detectLangIdByFormat('x.myconf', custom)).toBeNull();
    expect(resolveLangId('x.myconf', custom)).toBeNull();
  });

  it('语言显示名全集覆盖', () => {
    const ids = Object.keys(LANG_LABELS).sort();
    expect(ids).toContain('toml');
    expect(ids).toContain('yaml');
    expect(ids).toContain('html');
    expect(ids).toContain('sql');
    // 每个语言 id 都要有显示名（映射与 LANG_LABELS 一一对应）
    for (const id of ids) expect(LANG_LABELS[id as keyof typeof LANG_LABELS]).toBeTruthy();
  });
});
