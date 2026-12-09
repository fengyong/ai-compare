// @vitest-environment jsdom
/**
 * BC 式行图标：目录 = 文件夹，文件 = 文档，符号链接 = 文档 + 箭头。
 * （此前所有行渲染同一个圆点，文件与目录完全看不出区别。）
 */
import { cleanup, render } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { RowIcon } from './rowIcons';

afterEach(cleanup);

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
