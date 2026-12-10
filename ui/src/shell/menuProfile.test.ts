import { describe, expect, it } from 'vitest';
import { menuProfileForTabKind } from './menuProfile';

/**
 * 原生菜单档案的上下文映射（C1 回归）：只有文本比较/文本编辑带「文件」菜单，
 * 主页等非文件上下文不给（BC 主页没有「文件」菜单）。
 */
describe('menuProfileForTabKind', () => {
  it('文本比较 / 文本编辑 → text（「文件」菜单是这两个上下文的命令）', () => {
    expect(menuProfileForTabKind('text')).toBe('text');
    expect(menuProfileForTabKind('edit')).toBe('text');
  });

  it('主页 → folder（此前落 text 档案，多出一排置灰的「文件」项）', () => {
    expect(menuProfileForTabKind('home')).toBe('folder');
  });

  it('目录比较与图片/表格/十六进制等视图 → folder（无「文件」菜单）', () => {
    for (const kind of ['folder', 'sync', 'merge', 'merge3', 'picture', 'table', 'hex'] as const) {
      expect(menuProfileForTabKind(kind), kind).toBe('folder');
    }
  });

  it('无活动标签（null）→ folder', () => {
    expect(menuProfileForTabKind(null)).toBe('folder');
  });
});
