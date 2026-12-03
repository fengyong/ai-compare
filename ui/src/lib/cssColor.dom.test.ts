// @vitest-environment jsdom
import { describe, it, expect } from 'vitest';
import { resolveCssColor } from './cssColor';

describe('lib/cssColor resolveCssColor', () => {
  it('非 var() 颜色原样返回', () => {
    expect(resolveCssColor('#ff0000')).toBe('#ff0000');
    expect(resolveCssColor('rgba(0, 0, 0, 0.35)')).toBe('rgba(0, 0, 0, 0.35)');
  });

  it('var(--x) 解析为元素上的计算值', () => {
    const host = document.createElement('div');
    host.style.setProperty('--aic-accent', '#0a84ff');
    document.body.appendChild(host);
    expect(resolveCssColor('var(--aic-accent)', host)).toBe('#0a84ff');
    host.remove();
  });

  it('变量未定义时用内联 fallback', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    expect(resolveCssColor('var(--aic-missing, #123456)', host)).toBe('#123456');
    host.remove();
  });

  it('变量未定义且无 fallback 时保留原值', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    expect(resolveCssColor('var(--aic-missing)', host)).toBe('var(--aic-missing)');
    host.remove();
  });

  it('容忍变量名周围的空白', () => {
    const host = document.createElement('div');
    host.style.setProperty('--aic-bg', '#ffffff');
    document.body.appendChild(host);
    expect(resolveCssColor('  var( --aic-bg )  ', host)).toBe('#ffffff');
    host.remove();
  });
});
