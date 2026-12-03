/**
 * CSS 变量解析（canvas 专用）。
 *
 * canvas 的 fillStyle / strokeStyle 按 CSS <color> 解析，**不解析 var(--x)**：
 * 赋值 `var(--x)` 会被静默忽略并保留上一次的取值。因此画布取色必须先把
 * 变量引用解析成具体颜色字符串。
 */

/** var(--name) / var(--name, fallback) */
const VAR_PATTERN = /^var\(\s*(--[A-Za-z0-9_-]+)\s*(?:,\s*([\s\S]*))?\)$/;

/**
 * 把 `var(--name[, fallback])` 解析为具体颜色值。
 *
 * @param value 颜色字符串，允许是 var(...) 引用
 * @param el 计算样式的作用元素，缺省用 document.documentElement
 * @returns 解析后的颜色；变量未定义时回退到内联 fallback 或原值
 */
export function resolveCssColor(value: string, el?: Element | null): string {
  const matched = VAR_PATTERN.exec(value.trim());
  if (!matched) return value;
  const target = el ?? (typeof document === 'undefined' ? null : document.documentElement);
  if (!target) return value;
  const resolved = getComputedStyle(target).getPropertyValue(matched[1]).trim();
  if (resolved) return resolved;
  const fallback = matched[2]?.trim();
  return fallback || value;
}
