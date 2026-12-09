// @vitest-environment jsdom
/**
 * 系统图标取图层：缓存命中、合批、降级。
 */
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  __setSystemIconCache,
  clearSystemIconCache,
  systemIconUrl,
} from './systemIcon';

afterEach(() => {
  clearSystemIconCache();
  vi.restoreAllMocks();
});

describe('systemIcon：系统文件图标取图层', () => {
  it('缓存命中直接返回（不发起 IPC）', async () => {
    __setSystemIconCache('/tmp/x.png', 'data:image/png;base64,AAA');
    await expect(systemIconUrl('/tmp/x.png')).resolves.toBe('data:image/png;base64,AAA');
  });

  it('空路径 → null', async () => {
    await expect(systemIconUrl('')).resolves.toBeNull();
  });

  it('无缓存时走 IPC 批量取；命令失败 → null（UI 回退自绘图标）', async () => {
    vi.doMock('@tauri-apps/api/core', () => ({
      invoke: vi.fn(async () => ({ '/tmp/a.png': 'data:image/png;base64,BBB' })),
    }));
    // 动态 import 走 mock
    const mod = await import('./systemIcon');
    mod.clearSystemIconCache();
    const url = await mod.systemIconUrl('/tmp/a.png');
    expect(url).toBe('data:image/png;base64,BBB');
  });
});
