import { describe, expect, it } from 'vitest';
import type { Section, TextSectionsParams } from '../../protocol/types';
import {
  addManualAnchor,
  addManualIgnoreSection,
  addManualIsolate,
  clearManualSpec,
  fetchAllSectionsAfterRediff,
  normalizeManual,
  rawLineAtAlignedRow,
  diffSectionAtAlignedRow,
  selectedRealText,
} from './textAlignManual';
import { buildAlignedDocs } from './alignment';

function diffSec(): Section {
  return {
    kind: 'importantDiff',
    left: { start: 3, end: 5 },
    right: { start: 4, end: 4 },
  } as unknown as Section;
}

describe('textAlignManual', () => {
  it('锚点、隔离与忽略累积且不污染输入对象', () => {
    const base = clearManualSpec();
    const a1 = addManualAnchor(base, 2, 7);
    const a2 = addManualIsolate(a1, 4, 9);
    const a3 = addManualIgnoreSection(a2, diffSec());
    expect(base.alignAnchors).toEqual([]);
    expect(a3.alignAnchors).toHaveLength(1);
    expect(a3.alignAnchors?.[0]).toEqual({
      left: { start: 2, end: 3 },
      right: { start: 7, end: 8 },
    });
    expect(a3.isolate).toHaveLength(2);
    expect(a3.isolate?.[0]).toEqual({ side: 'left', range: { start: 4, end: 5 } });
    expect(a3.ignore).toEqual([
      { side: 'left', range: { start: 3, end: 5 } },
      { side: 'right', range: { start: 4, end: 4 } },
    ]);
  });

  it('normalizeManual 补齐缺省字段', () => {
    const n = normalizeManual({ skewTolerance: 12 });
    expect(n.skewTolerance).toBe(12);
    expect(n.neverAlignImportant).toBe(false);
    expect(n.alignAnchors).toEqual([]);
  });

  it('fetchAllSectionsAfterRediff 只在第 0 页传 manual/options 并拉齐全部页', async () => {
    const total = 1100;
    const calls: TextSectionsParams[] = [];
    const fetcher = async (p: TextSectionsParams) => {
      calls.push(p);
      const end = Math.min(total, p.offset + p.count);
      const secs = Array.from({ length: end - p.offset }, (_, i) => ({
        kind: 'equal',
        left: { start: p.offset + i, end: p.offset + i + 1 },
        right: { start: p.offset + i, end: p.offset + i + 1 },
      })) as unknown as Section[];
      return {
        sections: secs,
        total,
        offset: p.offset,
        hasMore: end < total,
        sessionId: p.sessionId,
        rev: p.manual ? 2 : 1,
        ...(p.manual ? { summary: { totalSections: 3 } as never } : {}),
      };
    };
    const res = await fetchAllSectionsAfterRediff(
      's1',
      { skewTolerance: 5 },
      { algo: 'patience', whitespace: 'significant', ignoreCase: false, ignoreEolStyle: true },
      fetcher,
    );
    expect(res.sections).toHaveLength(total);
    expect(res.summary).toEqual({ totalSections: 3 });
    expect(calls).toHaveLength(3);
    expect(calls[0].manual).toMatchObject({ skewTolerance: 5 });
    expect(calls[0].options?.algo).toBe('patience');
    expect(calls[1].manual).toBeUndefined();
    expect(calls[1].options).toBeUndefined();
    expect(calls[2].offset).toBe(1024);
  });

  it('隔离支持单侧 -1 跳过（对侧占位空行时只隔离真实侧）', () => {
    const m = addManualIsolate(clearManualSpec(), -1, 5);
    expect(m.isolate).toEqual([{ side: 'right', range: { start: 5, end: 6 } }]);
  });

  it('对齐行号与原始行号错位时坐标映射精确（基于真实 buildAlignedDocs）', () => {
    // 左 3 行（a,x,b），右 2 行（a,b）：insert 使对齐文档行数 ≠ 左侧原始行号偏移
    const sections = [
      {
        id: 1,
        kind: 'equal',
        important: 'important',
        inline: 'notComputed',
        left: { start: 0, end: 1 },
        right: { start: 0, end: 1 },
      },
      {
        id: 2,
        kind: 'insert',
        important: 'important',
        inline: 'notComputed',
        right: { start: 1, end: 2 },
      },
      {
        id: 3,
        kind: 'equal',
        important: 'important',
        inline: 'notComputed',
        left: { start: 1, end: 2 },
        right: { start: 2, end: 3 },
      },
      {
        id: 4,
        kind: 'delete',
        important: 'important',
        inline: 'notComputed',
        left: { start: 2, end: 3 },
      },
    ] as unknown as Section[];
    // 上面 left 构造：行 0 a 等值；右侧插入 x（右 1）；左行 1 对应右行 2？直接按显式 sections 构造 aligned rows
    const leftLines = ['L0', 'L1', 'L2'];
    const rightLines = ['R0', 'R1', 'R2'];
    const aligned = buildAlignedDocs(sections, leftLines, rightLines);
    // equal(L0/R0) -> insert(R1 对齐行 1) -> equal(L1/R2 对齐行 2，L2? 见 sections[2] left 1) -> delete(L2 对齐行 3)
    expect(aligned.left.rows[2].leftLine).toBe(1);
    expect(aligned.right.rows[2].rightLine).toBe(2);
    // 对齐行 1 是左缺失占位行
    expect(rawLineAtAlignedRow(aligned.left.rows, 'left', 1)).toBeNull();
    expect(rawLineAtAlignedRow(aligned.right.rows, 'right', 1)).toBe(1);
    // 对齐行 2 若误用对齐下标会找错 section（sections[1] 而非 sections[2]）
    expect(diffSectionAtAlignedRow(sections, aligned.left.rows, 2)).toBeNull(); // equal section 不返回
    expect(diffSectionAtAlignedRow(sections, aligned.left.rows, 3)?.id).toBe(4);
    // 跨占位行的选区提取只取真实左侧行，不混入空白占位
    expect(selectedRealText(aligned.left.rows, leftLines, 'left', 0, 3)).toBe('L0\nL1\nL2');
    expect(selectedRealText(aligned.right.rows, rightLines, 'right', 0, 3)).toBe('R0\nR1\nR2');
  });

  it('fetchAllSectionsAfterRediff 不传 options 时首页也不带 options（保留会话原选项）', async () => {
    const calls: TextSectionsParams[] = [];
    const fetcher = async (p: TextSectionsParams) => {
      calls.push(p);
      return {
        sections: [],
        total: 0,
        offset: 0,
        hasMore: false,
        sessionId: p.sessionId,
        rev: 2,
        summary: { totalSections: 0 } as never,
      };
    };
    await fetchAllSectionsAfterRediff('s1', { skewTolerance: 0 }, undefined, fetcher);
    expect(calls[0].manual).toBeDefined();
    expect(calls[0].options).toBeUndefined();
  });
});

describe('addManualAnchor 单调不重叠保证（恒通过引擎 validate）', () => {
  const assertValid = (
    anchors: Array<{ left: { start: number; end: number }; right: { start: number; end: number } }>,
  ) => {
    let pl = 0;
    let pr = 0;
    for (const a of anchors) {
      expect(a.left.end - a.left.start).toBe(a.right.end - a.right.start);
      expect(a.left.start).toBeGreaterThanOrEqual(pl);
      expect(a.right.start).toBeGreaterThanOrEqual(pr);
      pl = a.left.end;
      pr = a.right.end;
    }
  };

  it('逆序添加与右区间交叉添加均输出单调有效序列', () => {
    let m = addManualAnchor({}, 10, 1);
    m = addManualAnchor(m, 2, 5);
    m = addManualAnchor(m, 5, 0);
    assertValid(m.alignAnchors!);
    // 确定性伪随机 40 次加点后每次都检查引擎 validate 不变量
    let seed = 12345;
    const rnd = () => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % 40;
    };
    let m2 = clearManualSpec();
    for (let i = 0; i < 40; i++) {
      m2 = addManualAnchor(m2, rnd(), rnd());
      assertValid(m2.alignAnchors!);
    }
  });
});

describe('selectedRealText 越界/空集防御', () => {
  it('空行表或越界起止索引安全返回空串不抛错', () => {
    expect(selectedRealText([], ['a'], 'left', 0, 5)).toBe('');
    expect(selectedRealText([], [], 'right', -5, -2)).toBe('');
    expect(
      selectedRealText(
        [{ leftLine: 0, rightLine: 0, status: 'equal', sectionId: 1 } as never],
        ['a'],
        'left',
        10,
        20,
      ),
    ).toBe('');
  });
});
