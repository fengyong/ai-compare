// 命令审计：50 个注册命令 × (原生菜单可达性 / 快捷键可达性 / 测试覆盖)
// 用法: node scripts/audit-commands.mjs
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';

const UI = new URL('..', import.meta.url).pathname;
const SRC = join(UI, 'src');

const cmdSrc = readFileSync(join(SRC, 'shell/commands.ts'), 'utf8');

// ---- 1. 解析 commands.ts ----
const commands = [];
const re = /reg\.register\(\{\s*\n([\s\S]*?)\n\s*\}\);/g;
let m;
while ((m = re.exec(cmdSrc)) !== null) {
  const body = m[1];
  const id = /id:\s*'([^']+)'/.exec(body)?.[1];
  if (!id) continue;
  const title = /title:\s*'([^']+)'/.exec(body)?.[1] ?? '';
  const category = /category:\s*'([^']+)'/.exec(body)?.[1] ?? '';
  const defaultKeys = /defaultKeys:\s*'([^']+)'/.exec(body)?.[1] ?? null;
  const hasWhen = /\bwhen:\s*/.test(body);
  const run = /\brun:\s*([\s\S]*)$/.exec(body)?.[1] ?? '';
  commands.push({ id, title, category, defaultKeys, hasWhen, run: run.trim() });
}

// ---- 2. 原生菜单 id ----
const nativeSrc = readFileSync(join(SRC, '../src-tauri/src/native_menu.rs'), 'utf8');
const nativeIds = new Set(
  [...nativeSrc.matchAll(/item\(app, &mut items, "([^"]+)"/g)].map((x) => x[1]),
);

// ---- 3. 快捷键表 DEFAULT_BINDINGS ----
const scSrc = readFileSync(join(SRC, 'shell/shortcuts.ts'), 'utf8');
const dbBlock = /DEFAULT_BINDINGS[^=]*=\s*\{([\s\S]*?)\n\};/.exec(scSrc)?.[1] ?? '';
const defaultBindings = {};
for (const line of dbBlock.split('\n')) {
  const mm = /'([^']+)':\s*'([^']+)'/.exec(line);
  if (mm) defaultBindings[mm[1]] = mm[2];
}

// ---- 4. 收集所有测试文件内容 ----
const testFiles = [];
(function walk(dir) {
  for (const e of readdirSync(dir)) {
    const p = join(dir, e);
    if (statSync(p).isDirectory()) walk(p);
    else if (/\.test\.(ts|tsx)$/.test(e)) testFiles.push(p);
  }
})(SRC);
const testBlob = testFiles.map((p) => ({ path: relative(UI, p), text: readFileSync(p, 'utf8') }));

/** 该命令是否被测试"真正执行"（run 被调用），而不是仅被列举 */
function executedInTests(id) {
  const hits = [];
  for (const { path, text } of testBlob) {
    if (!text.includes(id)) continue;
    // 执行证据: get('id')!.run( / run!( / .run(ctx)
    const exec = new RegExp(`get\\(['"\`]${id}['"\`]\\)!?\\s*\\.?run|run\\(['"\`]${id}['"\`]`).test(text);
    hits.push({ path, exec });
  }
  return hits;
}

// ---- 5. 输出矩阵 ----
const rows = commands.map((c) => {
  const inNative = nativeIds.has(c.id);
  const key = c.defaultKeys ?? defaultBindings[c.id] ?? null;
  const hits = executedInTests(c.id);
  const execHit = hits.find((h) => h.exec);
  // 视图总线命令：视图是否注册
  const busTarget = /active(Folder|Text|Edit)View\(\)\?\.(\w+)/.exec(c.run);
  return {
    ...c,
    inNative,
    key,
    reachable: inNative || !!key,
    testFiles: hits.map((h) => h.path.replace('src/', '')),
    executed: !!execHit,
    bus: busTarget ? `${busTarget[1]}.${busTarget[2]}` : null,
  };
});

const fmt = (s) => (s ? '✓' : '✗');
console.log('ID'.padEnd(28), '原生菜单'.padEnd(9), '快捷键'.padEnd(14), '执行级测试'.padEnd(11), '分类');
console.log('-'.repeat(90));
for (const r of rows) {
  console.log(
    r.id.padEnd(28),
    (r.inNative ? '✓' : '—').padEnd(9),
    (r.key ?? '—').padEnd(14),
    (r.executed ? '✓' : '—').padEnd(11),
    r.category,
  );
}

console.log('\n=== 统计 ===');
console.log(`注册命令总数: ${rows.length}`);
console.log(`原生菜单直接可达: ${rows.filter((r) => r.inNative).length}`);
console.log(`原生菜单不可达: ${rows.filter((r) => !r.inNative).length}`);
console.log(`  其中有快捷键兜底: ${rows.filter((r) => !r.inNative && r.key).length}`);
console.log(`  完全无入口(无菜单+无快捷键): ${rows.filter((r) => !r.inNative && !r.key).length}`);
console.log(`有执行级测试: ${rows.filter((r) => r.executed).length}`);
console.log(`仅有引用级测试: ${rows.filter((r) => !r.executed && r.testFiles.length).length}`);
console.log(`完全无测试: ${rows.filter((r) => !r.executed && r.testFiles.length === 0).length}`);

console.log('\n=== 完全无入口的命令（macOS 原生菜单下不可触达） ===');
for (const r of rows.filter((x) => !x.reachable)) {
  console.log(`  ${r.id}  「${r.title}」  bus=${r.bus ?? '-'}`);
}
console.log('\n=== 无任何测试的命令 ===');
for (const r of rows.filter((x) => !x.executed && x.testFiles.length === 0)) {
  console.log(`  ${r.id}  「${r.title}」`);
}
console.log('\n=== 仅引用未执行的命令 ===');
for (const r of rows.filter((x) => !x.executed && x.testFiles.length)) {
  console.log(`  ${r.id}  「${r.title}」  ${r.testFiles.join(', ')}`);
}

// ---- 6. 导出 JSON 供运行时探针消费 ----
const { mkdirSync, writeFileSync } = await import('node:fs');
mkdirSync('/tmp/cmd-audit', { recursive: true });
writeFileSync(
  '/tmp/cmd-audit/commands.json',
  JSON.stringify(
    rows.map((r) => ({
      id: r.id,
      title: r.title,
      category: r.category,
      defaultKeys: r.key,
      inNative: r.inNative,
      hasWhen: r.hasWhen,
      bus: r.bus,
      executed: r.executed,
      testFiles: r.testFiles,
    })),
    null,
    2,
  ),
);
console.log('\n已导出 /tmp/cmd-audit/commands.json');
