/**
 * CSS 变量解析（canvas 专用）。
 *
 * canvas 的 fillStyle / strokeStyle 按 CSS <color> 解析，**不解析 var(--x)**：
 * 赋值 `var(--x)` 会被静默忽略并保留上一次的取值。因此画布取色必须先把
 * 变量引用解析成具体颜色字符串。支持复合值（多个 var() 并列）与嵌套
 * fallback（var(--a, var(--b)) / var(--a, rgba(...))）。
 */

/** 解析单个 var() 引用；fallback 里的嵌套引用递归解析 */
function resolveVars(value: string, target: Element): string {
  let out = '';
  let i = 0;
  while (i < value.length) {
    const start = value.indexOf('var(', i);
    if (start === -1) {
      out += value.slice(i);
      break;
    }
    out += value.slice(i, start);
    // 括号配平扫描出本 var() 的结束位置（fallback 可含 rgba() 等括号）
    let depth = 1;
    let j = start + 4;
    while (j < value.length && depth > 0) {
      if (value[j] === '(') depth += 1;
      else if (value[j] === ')') depth -= 1;
      j += 1;
    }
    const inner = value.slice(start + 4, j - 1);
    const comma = inner.indexOf(',');
    const name = (comma === -1 ? inner : inner.slice(0, comma)).trim();
    const fallback = comma === -1 ? '' : inner.slice(comma + 1).trim();
    const resolved = /^--[A-Za-z0-9_-]+$/.test(name)
      ? getComputedStyle(target).getPropertyValue(name).trim()
      : '';
    if (resolved) out += resolved;
    else if (fallback) out += resolveVars(fallback, target);
    else out += value.slice(start, j); // 未定义且无 fallback：保留原值
    i = j;
  }
  return out;
}

/**
 * 把颜色字符串里的 `var(--name[, fallback])` 全部解析为具体颜色值。
 *
 * @param value 颜色字符串，允许含 var(...) 引用（可多个/嵌套）
 * @param el 计算样式的作用元素，缺省用 document.documentElement
 * @returns 解析后的颜色；变量未定义时回退到内联 fallback 或原值
 */
export function resolveCssColor(value: string, el?: Element | null): string {
  const target = el ?? (typeof document === 'undefined' ? null : document.documentElement);
  if (!target) return value;
  const out = resolveVars(value.trim(), target);
  if (out.includes('var(') && import.meta.env.DEV) {
    // 残留 var() 赋给 canvas 会被静默丢色——dev 下必须留下线索
    console.warn(`[cssColor] 未解析的 var() 引用（canvas 会静默丢色）：${value}`);
  }
  return out;
}
