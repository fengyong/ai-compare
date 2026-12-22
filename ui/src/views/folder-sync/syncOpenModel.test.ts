import { describe, expect, it } from 'vitest';
import type { DirRow, PlannedOperation } from '../../protocol/types';
import { buildSyncPlanRows } from './syncPlan';
import { buildSyncOpenTarget } from './syncOpenModel';

function dirRow(over: Partial<DirRow>): DirRow {
  return {
    id: 'r1',
    name: 'r1',
    kind: 'file',
    hasChildren: false,
    status: 'contentDiff' as never,
    ...over,
  };
}

describe('syncOpenModel（消费真实 buildSyncPlanRows 输出）', () => {
  it('异名对齐行的 copyRightToLeft：不颠倒左右侧真实相对路径', () => {
    const row = dirRow({
      id: 'left.txt',
      name: 'left.txt',
      leftPath: 'src/left.txt',
      rightPath: 'dst/right.txt',
    });
    const ops: PlannedOperation[] = [
      {
        op: 'copyRightToLeft',
        path: 'left.txt',
        reason: 't',
        sourcePath: 'dst/right.txt',
        targetPath: 'src/left.txt',
      },
    ];
    const plan = buildSyncPlanRows(ops, [], [row], {});
    expect(plan).toHaveLength(1);
    const t = buildSyncOpenTarget('/L', '/R/', plan[0], row);
    expect(t.left).toBe('/L/src/left.txt');
    expect(t.right).toBe('/R/dst/right.txt');
  });

  it('无 DirRow 兜底时按方向解析 sourcePath（右侧源）与 targetPath（左侧目标）', () => {
    const t = buildSyncOpenTarget('/L', '/R', {
      kind: 'file',
      name: 'a.txt',
      path: 'row-id',
      effectiveOp: 'copyRightToLeft',
      sourcePath: 'b-from-right.txt',
      targetPath: 'a-on-left.txt',
    });
    expect(t.left).toBe('/L/a-on-left.txt');
    expect(t.right).toBe('/R/b-from-right.txt');
  });

  it('deleteRight 与右侧孤立行通过 DirRow/operationPath 拿到真实路径并带正确 emptySide', () => {
    const row = dirRow({
      id: 'sub/d.txt',
      name: 'd.txt',
      leftPath: 'sub/d.txt',
      rightPath: 'sub/d.txt',
    });
    const ops: PlannedOperation[] = [
      { op: 'deleteRight', path: 'sub/d.txt', reason: 't', operationPath: 'sub/d.txt' },
    ];
    const plan = buildSyncPlanRows(ops, [], [row], {});
    const t = buildSyncOpenTarget('/L', '/R', plan[0], row);
    expect(t.left).toBe('/L/sub/d.txt');
    expect(t.right).toBe('/R/sub/d.txt');

    const orphan = buildSyncOpenTarget(
      '/L',
      '/R',
      { ...plan[0], name: 'sub/orphan.png' },
      { leftPath: undefined, rightPath: 'sub/orphan.png' },
    );
    expect(orphan).toMatchObject({
      right: '/R/sub/orphan.png',
      kind: 'picture',
      emptySide: 'left',
    });
  });

  it('目录行返回 folder 类型', () => {
    const t = buildSyncOpenTarget('/L', '/R', {
      kind: 'dir',
      name: 'd',
      path: 'd',
      effectiveOp: 'keep',
    });
    expect(t).toMatchObject({ kind: 'folder', left: '/L/d', right: '/R/d' });
  });
});
