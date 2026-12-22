import { describe, expect, it } from 'vitest';
import type { Section, TextSectionsParams } from '../../protocol/types';
import {
  addManualAnchor,
  addManualIgnoreSection,
  addManualIsolate,
  clearManualSpec,
  fetchAllSectionsAfterRediff,
  normalizeManual,
} from './textAlignManual';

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
    const res = await fetchAllSectionsAfterRediff('s1', { skewTolerance: 5 }, 'patience', fetcher);
    expect(res.sections).toHaveLength(total);
    expect(res.summary).toEqual({ totalSections: 3 });
    expect(calls).toHaveLength(3);
    expect(calls[0].manual).toMatchObject({ skewTolerance: 5 });
    expect(calls[0].options?.algo).toBe('patience');
    expect(calls[1].manual).toBeUndefined();
    expect(calls[1].options).toBeUndefined();
    expect(calls[2].offset).toBe(1024);
  });
});
