// @vitest-environment jsdom
/**
 * BC 式行图标：目录 = 文件夹，文件 = 文档，符号链接 = 文档 + 箭头。
 * （此前所有行渲染同一个圆点，文件与目录完全看不出区别。）
 */
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { invoke } from '@tauri-apps/api/core';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { RowIcon, SystemRowIcon, DirCaret } from './rowIcons';
import { __setSystemIconCache, clearSystemIconCache } from './systemIcon';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn() }));

beforeEach(() => {
  // 默认：命令不可用 → 取不到图标（回退自绘）；需要的用例自己改返回值
  vi.mocked(invoke).mockReset();
  vi.mocked(invoke).mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  clearSystemIconCache();
});

const iconSrc = (container: HTMLElement): string | null =>
  container.querySelector('img.aic-row-icon-img')?.getAttribute('src') ?? null;

const pathData = (el: Element): string =>
  Array.from(el.querySelectorAll('path'))
    .map((p) => p.getAttribute('d'))
    .join('|');

it('目录 / 文件 / 符号链接的图形各不相同', () => {
  const dir = render(<RowIcon kind="dir" />).container;
  const file = render(<RowIcon kind="file" />).container;
  const link = render(<RowIcon kind="symlink" />).container;

  const d = pathData(dir);
  const f = pathData(file);
  const l = pathData(link);
  expect(d).not.toBe(f);
  expect(d).not.toBe(l);
  expect(f).not.toBe(l);
  // 文件夹图标有折角/凸起的轮廓，文档图标是折角页
  expect(d).toContain('M1.9 12.9');
  expect(f).toContain('M3.6 1.8');
});

it('目录展开时用「前板前移」的展开态图形', () => {
  const closed = pathData(render(<RowIcon kind="dir" />).container);
  const open = pathData(render(<RowIcon kind="dir" open />).container);
  expect(open).not.toBe(closed);
});

it('有系统图标 → 渲染 <img>（Finder 同款系统图标）', async () => {
  __setSystemIconCache('/tmp/a.png', 'data:image/png;base64,AAA');
  const { container } = render(<SystemRowIcon path="/tmp/a.png" kind="file" />);
  // 图标是异步取回（缓存命中也要走一次 Promise）→ 等一拍
  await waitFor(() => expect(container.querySelector('img.aic-row-icon-img')).toBeTruthy());
  expect(container.querySelector('img.aic-row-icon-img')!.getAttribute('src')).toBe(
    'data:image/png;base64,AAA',
  );
  // 系统图标可用时不再画自绘 SVG
  expect(container.querySelector('svg.aic-row-icon')).toBeNull();
});

it('没有系统图标 / 无路径 → 回退自绘图标', () => {
  const noSystem = render(<SystemRowIcon path="/tmp/none.png" kind="file" />).container;
  expect(noSystem.querySelector('img.aic-row-icon-img')).toBeNull();
  expect(noSystem.querySelector('svg.aic-row-icon')).toBeTruthy();

  // 该侧没有这一行 → 不画任何图标
  const absent = render(<SystemRowIcon path={null} kind="file" />).container;
  expect(absent.querySelector('img.aic-row-icon-img')).toBeNull();
  expect(absent.querySelector('svg.aic-row-icon')).toBeTruthy();
});

it('缓存命中时**首帧**就画出已知图标（同步断言：不经过回退态闪烁）', () => {
  __setSystemIconCache('/tmp/a.png', 'data:image/png;base64,AAA');
  const { container } = render(<SystemRowIcon path="/tmp/a.png" kind="file" />);
  expect(iconSrc(container)).toBe('data:image/png;base64,AAA');
  expect(container.querySelector('svg.aic-row-icon')).toBeNull();
});

it('异步取不到系统图标（命令不可用 / 没返回该路径）→ 回退自绘图标', async () => {
  const file = render(<SystemRowIcon path="/tmp/none.png" kind="file" />).container;
  await waitFor(() => expect(file.querySelector('svg.aic-row-icon')).toBeTruthy());
  expect(file.querySelector('img.aic-row-icon-img')).toBeNull();
  expect(file.querySelector('svg.aic-row-icon path')!.getAttribute('d')).toContain('M3.6 1.8'); // 文档

  // 目录 / 符号链接同样按类型回退
  const dir = render(<SystemRowIcon path="/tmp/dir" kind="dir" />).container;
  await waitFor(() => expect(dir.querySelector('svg.aic-row-icon')).toBeTruthy());
  expect(dir.querySelector('svg.aic-row-icon path')!.getAttribute('d')).toContain('M1.9 12.9'); // 文件夹
});

it('缓存失效后重新取图标（文件被替换 → 换成新的缩略图）', async () => {
  __setSystemIconCache('/tmp/a.png', 'data:OLD');
  vi.mocked(invoke).mockResolvedValue({ '/tmp/a.png': 'data:NEW' });
  const { container } = render(<SystemRowIcon path="/tmp/a.png" kind="file" />);
  expect(iconSrc(container)).toBe('data:OLD');
  expect(invoke).not.toHaveBeenCalled();

  act(() => clearSystemIconCache());

  await waitFor(() => expect(iconSrc(container)).toBe('data:NEW'));
  expect(invoke).toHaveBeenCalledTimes(1);
});

it('路径变了就不沿用上一个路径的图标（该侧没有这一行 / 换成别的文件）', async () => {
  __setSystemIconCache('/tmp/a.png', 'data:A');
  const { container, rerender } = render(<SystemRowIcon path="/tmp/a.png" kind="file" />);
  expect(iconSrc(container)).toBe('data:A');

  // 这一行在当前侧不存在了：立刻回到回退态，不能留着上一个路径的图标
  rerender(<SystemRowIcon path={null} kind="file" />);
  expect(container.querySelector('img.aic-row-icon-img')).toBeNull();
  expect(container.querySelector('svg.aic-row-icon')).toBeTruthy();

  // 换成另一个还没取到图标的文件：取到之前先回退，不闪旧图标；取不到就一直是回退态
  rerender(<SystemRowIcon path="/tmp/b.png" kind="file" />);
  expect(container.querySelector('img.aic-row-icon-img')).toBeNull();
  await waitFor(() => expect(container.querySelector('svg.aic-row-icon')).toBeTruthy());
  expect(container.querySelector('img.aic-row-icon-img')).toBeNull();
});

it('目录展开/折叠用 Finder 式细折角（不用实心三角字符）', () => {
  const closed = render(<DirCaret open={false} />).container;
  const open = render(<DirCaret open />).container;

  // 两者都是自绘 SVG（不是 ▸/▾ 字符）
  expect(closed.querySelector('svg.aic-dir-caret-svg')).toBeTruthy();
  expect(open.querySelector('svg.aic-dir-caret-svg')).toBeTruthy();
  expect(closed.textContent).toBe('');

  // 收起 → 指向右；展开 → 指向下（形状不同）
  const dClosed = pathData(closed);
  const dOpen = pathData(open);
  expect(dClosed).not.toBe(dOpen);
  expect(dClosed).toContain('M6.2 3.6'); // 右向折角
  expect(dOpen).toContain('M3.6 6.2'); // 下向折角
});
