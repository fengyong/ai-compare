// @vitest-environment jsdom
/**
 * 系统文件图标取图层：缓存、合批、在途去重、降级、失效。
 *
 * 行图标在滚动时会成批冒出来，取图层是它们与 `file_icons` 命令之间唯一的闸门：
 * 这里盯住「一次 IPC 取一批」「取不到就是 null」「失效后不残留过时结果」。
 */
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  __setSystemIconCache,
  clearSystemIconCache,
  peekSystemIconUrl,
  subscribeSystemIcons,
  systemIconGeneration,
  systemIconUrl,
} from './systemIcon';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

const pathsOfCall = (n: number): string[] =>
  [...((vi.mocked(invoke).mock.calls[n][1] as { paths: string[] }).paths ?? [])].sort();

describe('systemIcon：系统文件图标取图层', () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
  });

  afterEach(() => {
    clearSystemIconCache();
    vi.restoreAllMocks();
  });

  it('缓存命中直接返回（不发起 IPC）', async () => {
    __setSystemIconCache('/tmp/x.png', 'data:image/png;base64,AAA');
    await expect(systemIconUrl('/tmp/x.png')).resolves.toBe('data:image/png;base64,AAA');
    expect(peekSystemIconUrl('/tmp/x.png')).toBe('data:image/png;base64,AAA');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('空路径 → null（不发起 IPC）', async () => {
    await expect(systemIconUrl('')).resolves.toBeNull();
    expect(invoke).not.toHaveBeenCalled();
  });

  it('合批：同一帧内冒出的多个路径只发一次 IPC，结果按路径分发', async () => {
    vi.mocked(invoke).mockResolvedValue({ '/a': 'data:A', '/b': 'data:B' });
    const [a, b, c] = await Promise.all([
      systemIconUrl('/a'),
      systemIconUrl('/b'),
      systemIconUrl('/c'),
    ]);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(vi.mocked(invoke).mock.calls[0][0]).toBe('file_icons');
    expect(pathsOfCall(0)).toEqual(['/a', '/b', '/c']);
    // 没返回的路径 = 取不到 → null（UI 回退自绘图标）
    expect([a, b, c]).toEqual(['data:A', 'data:B', null]);
  });

  it('同一路径的并发请求只发一次 IPC；结果写回缓存后不再重取', async () => {
    vi.mocked(invoke).mockResolvedValue({ '/a': 'data:A' });
    await Promise.all([systemIconUrl('/a'), systemIconUrl('/a'), systemIconUrl('/a')]);
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(pathsOfCall(0)).toEqual(['/a']);
    await expect(systemIconUrl('/a')).resolves.toBe('data:A');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('命令失败（非 Tauri 环境 / 取不到）→ null，且记住失败不反复重试', async () => {
    vi.mocked(invoke).mockRejectedValue(new Error('no ipc'));
    await expect(systemIconUrl('/a')).resolves.toBeNull();
    await expect(systemIconUrl('/a')).resolves.toBeNull();
    expect(invoke).toHaveBeenCalledTimes(1);
    expect(peekSystemIconUrl('/a')).toBeNull();
  });

  it('失效时还没发出去的请求以 null 应答（等待方不会永远挂在回退态）', async () => {
    const pending = systemIconUrl('/a');
    clearSystemIconCache();
    await expect(pending).resolves.toBeNull();
    // 还没到合批窗口就失效了：这次请求不该再发出去
    expect(invoke).not.toHaveBeenCalled();
  });

  it('在途批次回来时缓存已失效 → 过时结果不写回缓存、不交给等待方；新请求重新发 IPC', async () => {
    let release: (v: Record<string, string>) => void = () => {};
    vi.mocked(invoke).mockImplementation(
      () =>
        new Promise((resolve) => {
          release = resolve;
        }),
    );
    const first = systemIconUrl('/a');
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(1));
    const sameFlight = systemIconUrl('/a'); // 同一批在途请求的另一个等待方
    clearSystemIconCache();
    // 失效后的新请求（行图标收到通知后重取）拿到的是新结果
    vi.mocked(invoke).mockResolvedValue({ '/a': 'data:NEW' });
    const fresh = systemIconUrl('/a');

    release({ '/a': 'data:STALE' });
    await expect(first).resolves.toBeNull();
    await expect(sameFlight).resolves.toBeNull();
    await expect(fresh).resolves.toBe('data:NEW');
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(peekSystemIconUrl('/a')).toBe('data:NEW');
  });

  it('失效会通知订阅者（行图标据此重新取）；退订后不再通知', () => {
    const listener = vi.fn();
    const off = subscribeSystemIcons(listener);
    const g0 = systemIconGeneration();
    clearSystemIconCache();
    expect(systemIconGeneration()).toBe(g0 + 1);
    expect(listener).toHaveBeenCalledTimes(1);
    off();
    clearSystemIconCache();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
