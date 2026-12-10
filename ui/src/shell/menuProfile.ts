import type { Tab } from './shellState';

/**
 * 原生菜单档案的上下文映射（BC 的菜单随上下文变化）。
 *
 * - `text`：带「文件」菜单（保存文件 / 另存文件为）——只有文本比较与文本编辑
 *   两个上下文（与 `file.save` 命令的 when 门控同口径，见 commands.ts）；
 * - `folder`：无「文件」菜单——目录比较、主页等非文件上下文。BC 的主页与
 *   文件夹比较上下文都没有「文件」菜单；此前主页错误地落到 text 档案，
 *   菜单栏多出一排置灰项。
 */
export type NativeMenuProfile = 'text' | 'folder';

export function menuProfileForTabKind(kind: Tab['kind'] | null): NativeMenuProfile {
  return kind === 'text' || kind === 'edit' ? 'text' : 'folder';
}
