import type { Extension } from '@codemirror/state';
import type { FileFormatSpec } from '../../protocol/types';
import { detectLangId, resolveLangId, type LangId } from './langDetect';
import { loadLangExtension } from './langPacks';
import { grammarLangFor } from './grammarLang';

/**
 * 语法高亮扩展的统一入口（文本比较 / 文本编辑共用）。
 *
 * 解析顺序（BC 口径）：
 * 1. 格式注册表命中 → 对应语言包（TOML/YAML/XML/HTML/CSS/SQL/JS/…）；
 * 2. 无语言包 → **格式自带的 grammar**（注释/字符串…）兜底高亮
 *    —— 自定义格式、分页报表等同样能着色；
 * 3. 都没有 → null（纯文本）。
 *
 * enabled=false 时直接返回 null（对应工具栏「语法 / 纯文本」开关）。
 */

/** 语言 id（供测试/诊断） */
export function syntaxLangIdOf(
  fileName: string,
  formats: readonly FileFormatSpec[],
): LangId | null {
  return resolveLangId(fileName, formats);
}

/** 扩展名口径的语言 id（格式注册表未命中时的兜底，纯映射层） */
export { detectLangId };

/** 取语法高亮扩展 */
export async function loadSyntaxExtension(
  fileName: string,
  formats: readonly FileFormatSpec[],
  enabled: boolean,
): Promise<Extension | null> {
  if (!enabled) return null;
  const ext = await loadLangExtension(resolveLangId(fileName, formats));
  if (ext) return ext;
  return grammarLangFor(fileName, formats);
}
