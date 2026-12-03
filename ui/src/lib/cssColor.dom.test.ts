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

  it('复合值：多个 var() 并列逐一解析（整串锚定会原样漏给 canvas）', () => {
    const host = document.createElement('div');
    host.style.setProperty('--aic-a', '#111111');
    host.style.setProperty('--aic-b', '#222222');
    document.body.appendChild(host);
    expect(resolveCssColor('var(--aic-a) var(--aic-b)', host)).toBe('#111111 #222222');
    host.remove();
  });

  it('嵌套 fallback：var(--missing, var(--x)) 递归解析', () => {
    const host = document.createElement('div');
    host.style.setProperty('--aic-bg', '#ffffff');
    document.body.appendChild(host);
    expect(resolveCssColor('var(--aic-missing, var(--aic-bg))', host)).toBe('#ffffff');
    host.remove();
  });

  it('fallback 含括号（rgba）：不得被截断或误判为未解析', () => {
    const host = document.createElement('div');
    document.body.appendChild(host);
    expect(resolveCssColor('var(--aic-missing, rgba(0, 0, 0, 0.5))', host)).toBe(
      'rgba(0, 0, 0, 0.5)',
    );
    host.remove();
  });
});
