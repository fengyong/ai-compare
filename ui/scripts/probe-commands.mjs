// 命令运行时探针：在浏览器（mock 引擎）里驱动真实 UI，逐条触发注册命令并观测副作用。
//
// 用途：命令表改动后回归「每条命令真的有效果」。命令来源 = commandRegistry，
// 触发路径 = Web 菜单（与 macOS 原生菜单同源），观测 = DOM/状态快照前后差异。
//
// 依赖：playwright（本地未安装时可用 `npx playwright` 的缓存目录，见 resolvePlaywright）。
// 前置：`pnpm dev` 已在 5173 端口运行。
import { createRequire } from 'node:module';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';

const OUT = '/tmp/cmd-audit';
mkdirSync(OUT, { recursive: true });

/** 解析 playwright：优先本地 node_modules，其次 npx 缓存 */
function resolvePlaywright() {
  try {
    return createRequire(import.meta.url).resolve('playwright');
  } catch {
    const cache = join(homedir(), '.npm/_npx');
    if (existsSync(cache)) {
      for (const d of readdirSync(cache)) {
        const p = join(cache, d, 'node_modules/playwright/index.mjs');
        if (existsSync(p)) return p;
      }
    }
    throw new Error('未找到 playwright：请先 `npx playwright --version` 预热缓存，或在 ui/ 下安装');
  }
}

const { chromium } = await import(resolvePlaywright());

const CMDS = JSON.parse(readFileSync(`${OUT}/commands.json`, 'utf8'));
const NATIVE = new Set(
  readFileSync(`${OUT}/native_ids.txt`, 'utf8').trim().split('\n').filter(Boolean),
);

const browser = await chromium.launch({ channel: 'chrome' });
let ctx = null;
let page = null;
const pageErrors = [];

async function newPage() {
  if (ctx) await ctx.close().catch(() => {});
  ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  page = await ctx.newPage();
  page.on('pageerror', (e) => pageErrors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error' && !m.text().includes('404')) pageErrors.push('console: ' + m.text());
  });
}

const LEFT = '/tmp/audit/left';
const RIGHT = '/tmp/audit/right';

async function snap() {
  return page.evaluate(() => {
    const txt = (el) => (el?.textContent ?? '').replace(/\s+/g, ' ').trim();
    const root = document.querySelector('#root');
    const cm = document.querySelector('.cm-content');
    return {
      tabCount: document.querySelectorAll('.aic-tab').length,
      tabTitles: [...document.querySelectorAll('.aic-tab')].map(txt),
      activeTabTitle: txt(document.querySelector('.aic-tab.active')),
      notice: txt(document.querySelector('.aic-notice')),
      modalCount: document.querySelectorAll('.aic-modal').length,
      dialogLabels: [...document.querySelectorAll('.aic-dialog')].map((d) =>
        d.getAttribute('aria-label'),
      ),
      reportDialog: !!document.querySelector('.aic-rpt-backdrop'),
      toolbarButtons: [...document.querySelectorAll('.aic-toolbar button')].map(txt),
      toolbarClass: document.querySelector('.aic-toolbar')?.className ?? null,
      windowStrip: !!document.querySelector('.aic-window-strip'),
      clipPanel: !!document.querySelector('.aic-clip-panel'),
      treePanel: !!document.querySelector('.aic-tree-panel'),
      dirView: !!document.querySelector('.aic-dir-pane'),
      dirRows: document.querySelectorAll('.aic-dir-row').length,
      dirSelected: document.querySelectorAll('.aic-dir-row.selected').length,
      textView: !!document.querySelector('.aic-text'),
      editView: !!document.querySelector('.aic-edit-view'),
      detailsOpen: !!document.querySelector('.aic-line-details.open'),
      findBar: !!document.querySelector('.aic-edit-find, [class*="find-bar"]'),
      bookmarks: document.querySelectorAll('[class*="bookmark"]').length,
      cmWrap: cm ? getComputedStyle(cm).whiteSpace : null,
      cmLines: document.querySelectorAll('.cm-line').length,
      dirtyChip: !!document.querySelector('.aic-dirty-chip'),
      paneScroll: [...document.querySelectorAll('.cm-scroller')].map((e) => e.scrollTop),
      html: (root?.innerHTML ?? '').replace(/\s+/g, ' '),
    };
  });
}

async function settle(timeout = 9000) {
  const t0 = Date.now();
  let last = -1;
  let stable = 0;
  while (Date.now() - t0 < timeout) {
    const len = await page.evaluate(() => (document.querySelector('#root')?.innerHTML ?? '').length);
    if (len === last) {
      if (++stable >= 3) return true;
    } else {
      stable = 0;
      last = len;
    }
    await page.waitForTimeout(180);
  }
  return false;
}

function diff(a, b) {
  const out = [];
  for (const k of Object.keys(a)) {
    if (k === 'html') continue;
    const va = JSON.stringify(a[k]);
    const vb = JSON.stringify(b[k]);
    if (va !== vb) out.push(`${k}: ${va} → ${vb}`);
  }
  return out;
}

async function reset() {
  await newPage();
  await page.goto('http://localhost:5173/', { waitUntil: 'domcontentloaded' });
  await page.waitForSelector('.aic-tab', { timeout: 20000 });
  await page.waitForSelector('input', { timeout: 20000 });
  await settle();
}

async function fillPaths(l, r) {
  const inputs = await page.$$('input');
  await inputs[0].fill(l);
  if (r) await inputs[1].fill(r);
  await page.evaluate(() => document.activeElement?.blur());
  await page.waitForTimeout(120);
}

/** 类型大按钮本身就是「开始」按钮（HomeView.startKind） */
async function startKind(label) {
  await page.evaluate((l) => {
    const b = [...document.querySelectorAll('button')].find((x) => x.textContent.includes(l));
    b?.click();
  }, label);
  await page.waitForTimeout(400);
}

async function backHome() {
  await page.evaluate(() => {
    const t = [...document.querySelectorAll('.aic-tab')].find((x) => x.textContent.includes('主页'));
    t?.click();
  });
  await page.waitForTimeout(400);
}

const scen = {
  async home() {
    await reset();
    return 'home-ok';
  },
  async folder() {
    await reset();
    await fillPaths(LEFT, RIGHT);
    await startKind('文件夹比较');
    await settle();
    const s = await snap();
    return s.dirView ? 'folder-ok' : 'folder-NO';
  },
  async text() {
    await reset();
    await fillPaths(`${LEFT}/a.json`, `${RIGHT}/a.json`);
    await startKind('文本比较');
    await settle();
    return (await snap()).textView ? 'text-ok' : 'text-NO';
  },
  async edit() {
    await reset();
    await fillPaths(`${LEFT}/a.json`, '');
    await startKind('文本编辑');
    await settle();
    return (await snap()).editView ? 'edit-ok' : 'edit-NO';
  },
  async multi() {
    await reset();
    await fillPaths(LEFT, RIGHT);
    await startKind('文件夹比较');
    await settle();
    await backHome();
    await fillPaths(`${LEFT}/sub`, `${RIGHT}/sub`);
    await startKind('文件夹比较');
    await settle();
    const s = await snap();
    return s.tabCount >= 3 ? 'multi-ok' : `multi-NO(${s.tabCount})`;
  },
  async child() {
    await reset();
    await fillPaths(LEFT, RIGHT);
    await startKind('文件夹比较');
    await settle();
    await page.evaluate(() => {
      const rows = [...document.querySelectorAll('.aic-dir-row')];
      const pick = rows.find((r) => !r.className.includes('missing')) ?? rows[0];
      pick?.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
    });
    await page.waitForTimeout(1500);
    await settle();
    return (await snap()).textView ? 'child-ok' : 'child-NO';
  },
};

async function invokeByMenu(title) {
  const groups = await page.evaluate(() =>
    [...document.querySelectorAll('.aic-menu-title')].map((m) => m.textContent.trim()),
  );
  const cands = [title, title.replace(/（[^）]*）/g, '').trim()];
  for (const g of groups) {
    await page.evaluate((label) => {
      const t = [...document.querySelectorAll('.aic-menu-title')].find(
        (m) => m.textContent.trim() === label,
      );
      t?.click();
    }, g);
    await page.waitForTimeout(140);
    const items = await page.evaluate(() =>
      [...document.querySelectorAll('.aic-menu-item')].map((b) => ({
        title: (b.textContent || '').replace(/\s+/g, ' ').trim(),
        disabled: b.disabled,
      })),
    );
    const hit = items.find((i) => cands.some((c) => c && i.title.startsWith(c)));
    if (hit) {
      if (hit.disabled) {
        await page.mouse.click(4, 4);
        return 'menu-disabled';
      }
      await page.evaluate((t) => {
        const b = [...document.querySelectorAll('.aic-menu-item')].find((x) =>
          (x.textContent || '').replace(/\s+/g, ' ').trim().startsWith(t),
        );
        b?.click();
      }, hit.title);
      await page.waitForTimeout(500);
      return 'menu-click';
    }
    await page.mouse.click(4, 4);
    await page.waitForTimeout(60);
  }
  return 'not-in-menu';
}

function scenarioFor(id) {
  if (id.startsWith('folder.')) return 'folder';
  if (id.startsWith('edit.')) return 'edit';
  if (id.startsWith('text.')) return 'text';
  if (id.startsWith('search.')) return 'child';
  if (
    ['session.save', 'session.saveAs', 'session.settings', 'session.lock', 'session.swapSides', 'app.report'].includes(
      id,
    )
  )
    return 'folder';
  if (
    ['app.closeTab', 'tab.next', 'tab.prev', 'window.detachTab', 'window.mergeAll', 'app.newWindow'].includes(id)
  )
    return 'multi';
  return 'home';
}

const results = [];
for (const cmd of CMDS) {
  const rec = { id: cmd.id, title: cmd.title, scenario: scenarioFor(cmd.id), native: NATIVE.has(cmd.id) };
  try {
    rec.sceneReady = await scen[rec.scenario]();
    const before = await snap();
    let st = await invokeByMenu(cmd.title);
    let via = 'menu';
    if (st === 'not-in-menu' && cmd.defaultKeys) {
      st = await invokeByKey(cmd.defaultKeys);
      via = 'key';
    }
    await settle(5000);
    const after = await snap();
    rec.via = `${via}:${st}`;
    rec.diff = diff(before, after);
    rec.changed = rec.diff.length > 0;
  } catch (err) {
    rec.error = String(err).slice(0, 200);
  }
  results.push(rec);
  const bad = rec.error || (rec.sceneReady && !rec.sceneReady.endsWith('-ok'));
  const tag = rec.error ? 'ERR ' : bad ? 'SCN!' : rec.changed ? 'CHG ' : 'NO- ';
  console.log(`${tag} ${cmd.id.padEnd(26)} ${(rec.diff || []).slice(0, 2).join(' | ').slice(0, 110)}`);
}

writeFileSync(`${OUT}/probe-results.json`, JSON.stringify(results, null, 2));
console.log('\npageErrors:', pageErrors.slice(0, 8));
await browser.close();

async function invokeByKey(spec) {
  const parts = spec.split('+').map((p) => p.trim().toLowerCase());
  const key = parts.pop();
  const ctrl = parts.some((p) => ['ctrl', 'cmd', 'meta', 'control'].includes(p));
  const alt = parts.includes('alt');
  const shift = parts.includes('shift');
  await page.evaluate(
    ([k, ctrl, alt, shift]) => {
      window.dispatchEvent(
        new KeyboardEvent('keydown', {
          key: k,
          ctrlKey: ctrl,
          metaKey: ctrl,
          altKey: alt,
          shiftKey: shift,
          bubbles: true,
          cancelable: true,
        }),
      );
    },
    [key === 'space' ? ' ' : key.toUpperCase(), ctrl, alt, shift],
  );
  await page.waitForTimeout(450);
  return 'key';
}
