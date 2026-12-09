// @vitest-environment jsdom
/**
 * BC 式行图标：目录 = 文件夹，文件 = 文档，符号链接 = 文档 + 箭头。
 * （此前所有行渲染同一个圆点，文件与目录完全看不出区别。）
 */
import { cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { RowIcon, SystemRowIcon, DirCaret } from './rowIcons';
import { __setSystemIconCache, clearSystemIconCache } from './systemIcon';

afterEach(() => {
  cleanup();
  clearSystemIconCache();
});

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
