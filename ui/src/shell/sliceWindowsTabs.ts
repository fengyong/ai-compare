import type { StateCreator } from 'zustand';
import * as engine from '../ipc/engineProcess';
import { getDirCache, releaseDirCache } from '../views/folder-compare/dirRowCache';
import { buildOpsForCommand } from '../views/folder-compare/dirOps';
import {
  currentDiffIndex,
  orderedDiffFileRows,
  pickDiffTarget,
} from '../views/text-compare/diffFileNav';
import { parentRescanParams } from '../views/text-compare/parentWriteback';
import { deleteEditDoc } from '../views/text-edit/editModel';
import { deleteMergeSession } from '../views/merge3/mergeSave';
import { deleteFolderMergeSession } from '../views/folder-merge/mergeSession';
import { deleteTextSession, getTextSession, isTextModified } from '../views/text-compare/textModel';
import { basename, joinPath } from '../lib/env';
import { sessionService } from '../session/service';
import { S } from '../strings';
import { useShell } from './store';
import { closeGuardKind, firstPendingGuard, guardOf, hasContentEdits } from './closeGuard';
import { generalSettings } from './generalSettings';
import { resolveViewKind } from './settings/formatsModel';
import { effectiveFormatsFromSettings } from './settings/formatsRuntime';
import { effectiveRulesFor } from '../views/text-compare/rulesRuntime';
import type {
  ShellStore,
  Tab,
  WindowState,
  WindowsSlice,
  TabsSlice,
  OpenTabOpts,
} from './shellState';

/** 窗口 slice（FR-WIN-001/002）：多窗口、拖出标签、合并窗口 */
export const createWindowsSlice: StateCreator<ShellStore, [], [], WindowsSlice> = (set, get) => ({
  windows: [],
  activeWindowId: '',

  openNewWindow(opts) {
    const win = makeWindow(
      `w-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}`,
      opts?.withHomeTab !== false,
    );
    set((st) => ({ windows: [...st.windows, win], activeWindowId: win.id }));
  },

  activateWindow(windowId) {
    set({ activeWindowId: windowId });
  },

  /** 标签拖出成新窗口（FR-WIN-001"移动标签页到新窗口"；home 标签不可拖出） */
  detachTab(tabId) {
    const st = get();
    const found = st.findTab(tabId);
    if (!found || found.tab.kind === 'home') return;
    const src = st.windows.find((w) => w.id === found.windowId)!;
    const remaining = src.tabs.filter((t) => t.id !== tabId);
    const idx = src.tabs.findIndex((t) => t.id === tabId);
    const srcActive =
      src.activeTabId === tabId
        ? (remaining[Math.max(0, idx - 1)]?.id ?? remaining[0]?.id ?? '')
        : src.activeTabId;
    const win = makeWindow(
      `w-${Date.now().toString(36)}-${Math.floor(Math.random() * 1e6)}`,
      false,
    );
    win.tabs = [found.tab];
    win.activeTabId = tabId;
    win.title = found.tab.title;
    set(() => ({
      windows: st.windows
        .map((w) =>
          w.id === src.id
            ? {
                ...w,
                tabs: remaining,
                activeTabId: srcActive,
                title: titleOf(srcActive, remaining),
              }
            : w,
        )
        .concat([win]),
      activeWindowId: win.id,
    }));
  },

  /** 合并所有窗口到活动窗口（FR-WIN-001"合并所有窗口"；其余窗口的占位主页丢弃） */
  mergeAllWindows() {
    const st = get();
    const target = st.windows.find((w) => w.id === st.activeWindowId) ?? st.windows[0];
    if (!target) return;
    const others = st.windows.filter((w) => w.id !== target.id);
    if (others.length === 0) return;
    const absorbed = others.flatMap((w) => w.tabs.filter((t) => t.kind !== 'home'));
    set(() => ({
      windows: st.windows
        .filter((w) => w.id === target.id)
        .map((w) => ({ ...w, tabs: [...w.tabs.filter((t) => t.kind === 'home'), ...absorbed] })),
      activeWindowId: target.id,
    }));
  },

  async closeWindow(windowId) {
    const win = get().windows.find((w) => w.id === windowId);
    if (!win) return;
    // 脏标签（未落盘编辑 / 命名会话修改）逐个确认；否则下方整窗移除会
    // 静默丢弃未保存内容（FR-SES-001 / R3-05）。
    const pending = firstPendingGuard([win], generalSettings().confirmBeforeSave);
    if (pending) {
      set({ closeGuard: pending, pendingClose: { kind: 'window', windowId } });
      return;
    }
    set({ pendingClose: null });
    const closingIds = new Set(win.tabs.filter((t) => t.kind !== 'home').map((t) => t.id));
    markTabsClosing(closingIds);
    for (const t of [...win.tabs]) {
      if (t.kind !== 'home') await cleanupTabEngines(t);
    }
    set((st) => {
      let windows = st.windows.filter((w) => w.id !== windowId);
      if (windows.length === 0) {
        const fresh = makeWindow('w-1-main', true);
        windows = [fresh];
        return { windows, activeWindowId: fresh.id };
      }
      const activeWindowId = st.activeWindowId === windowId ? windows[0].id : st.activeWindowId;
      return { windows, activeWindowId };
    });
  },

  windowCount() {
    return get().windows.length;
  },
});

// ------------------------------------------------------------------
// tabs slice（FR-WIN-001 标签页 + P0 子会话闭环）
// ------------------------------------------------------------------

let tabSeq = 1;
/** 同一标签的差异跳转代次：迟到的 openText 不得覆盖更新的一次跳转。 */
const diffNavGenerations = new Map<string, number>();
let diffNavSeq = 0;
export const nextTabId = (kind: string): string => `tab-${kind}-${tabSeq++}`;

export function makeWindow(id: string, withHomeTab: boolean): WindowState {
  const home: Tab = { id: `home-${id}`, kind: 'home', title: S.app.homeTab };
  return withHomeTab
    ? { id, title: home.title, tabs: [home], activeTabId: home.id }
    : { id, title: '', tabs: [], activeTabId: '' };
}

/** 在任何 await 之前同步封锁关闭中的标签（视图据此立即切只读）。 */
function markTabsClosing(ids: ReadonlySet<string>): void {
  if (ids.size === 0) return;
  useShell.setState((st) => ({
    windows: st.windows.map((w) => ({
      ...w,
      tabs: w.tabs.map((t) => (ids.has(t.id) ? { ...t, closing: true } : t)),
    })),
  }));
}

export function titleOf(tabId: string | undefined, tabs: Tab[]): string {
  return tabs.find((t) => t.id === tabId)?.title ?? S.app.homeTab;
}

export const createTabsSlice: StateCreator<ShellStore, [], [], TabsSlice> = (set, get) => ({
  /** 队列 3：三向文本合并标签（FR-TMRG-001：base=公共祖先 + left/right 两侧） */
  openMerge3Tab(base, left, right, opts: OpenTabOpts = {}) {
    const id = nextTabId('merge3');
    const title = `${S.tab.merge3TitleSuffix}：${basename(left)} + ${basename(right)}`;
    const tab: Tab = {
      id,
      kind: 'merge3',
      title,
      merge3: { base, left, right, sessionId: engine.newSessionId('merge3') },
      sessionLink: opts.sessionLink,
    };
    set((st) => {
      const targetId = opts.windowId ?? st.activeWindowId;
      const activate = opts.activate !== false;
      return {
        windows: st.windows.map((w) =>
          w.id === targetId
            ? {
                ...w,
                tabs: [...w.tabs, tab],
                activeTabId: activate ? id : w.activeTabId,
                title: activate ? title : w.title,
              }
            : w,
        ),
        activeWindowId: opts.windowId ? targetId : st.activeWindowId,
      };
    });
  },
  openPatchTab(path, rootHint, opts: OpenTabOpts = {}) {
    const id = nextTabId('patch');
    const title = `文本补丁：${path ? basename(path) : '未命名'}`;
    const tab: Tab = {
      id,
      kind: 'patch',
      title,
      patch: { path: path ?? '', ...(rootHint ? { rootHint } : {}) },
      sessionLink: opts.sessionLink,
    };
    set((st) => {
      const targetId = opts.windowId ?? st.activeWindowId;
      const activate = opts.activate !== false;
      return {
        windows: st.windows.map((w) =>
          w.id === targetId
            ? {
                ...w,
                tabs: [...w.tabs, tab],
                activeTabId: activate ? id : w.activeTabId,
                title: activate ? title : w.title,
              }
            : w,
        ),
        activeWindowId: opts.windowId ? targetId : st.activeWindowId,
      };
    });
  },
  /** 文件夹同步标签（P8，FR-SYNC-001）：复用目录会话句柄，视图承载同步方法/策略/计划/报告 */
  /** P14：十六进制比较标签（FR-HEX）：两侧二进制路径 + hex/open 会话句柄 */
  openHexTab(left, right, opts: OpenTabOpts = {}) {
    const id = nextTabId('hex');
    const title = `${S.tab.hexTitleSuffix}：${basename(left)} ⇄ ${basename(right)}`;
    const tab: Tab = {
      id,
      kind: 'hex',
      title,
      hex: { left, right, sessionId: engine.newSessionId('hex'), emptySide: opts.emptySide },
      sessionLink: opts.sessionLink,
    };
    set((st) => {
      const targetId = opts.windowId ?? st.activeWindowId;
      const activate = opts.activate !== false;
      return {
        windows: st.windows.map((w) =>
          w.id === targetId
            ? {
                ...w,
                tabs: [...w.tabs, tab],
                activeTabId: activate ? id : w.activeTabId,
                title: activate ? title : w.title,
              }
            : w,
        ),
        activeWindowId: opts.windowId ? targetId : st.activeWindowId,
      };
    });
  },
  /** P14：表格比较标签（FR-TBL）：两侧 CSV 路径 + table/open 会话句柄 */
  openTableTab(left, right, opts: OpenTabOpts = {}) {
    const id = nextTabId('table');
    const title = `${S.tab.tableTitleSuffix}：${basename(left)} ⇄ ${basename(right)}`;
    const tab: Tab = {
      id,
      kind: 'table',
      title,
      table: {
        left,
        right,
        sessionId: engine.newSessionId('table'),
        emptySide: opts.emptySide,
      },
      sessionLink: opts.sessionLink,
    };
    set((st) => {
      const targetId = opts.windowId ?? st.activeWindowId;
      const activate = opts.activate !== false;
      return {
        windows: st.windows.map((w) =>
          w.id === targetId
            ? {
                ...w,
                tabs: [...w.tabs, tab],
                activeTabId: activate ? id : w.activeTabId,
                title: activate ? title : w.title,
              }
            : w,
        ),
        activeWindowId: opts.windowId ? targetId : st.activeWindowId,
      };
    });
  },
  /** P14：图片比较标签（FR-PIC）：两侧图片路径 + picture/open 会话句柄 */
  openPictureTab(left, right, opts: OpenTabOpts = {}) {
    const id = nextTabId('picture');
    const title = `${S.tab.pictureTitleSuffix}：${basename(left)} ⇄ ${basename(right)}`;
    const tab: Tab = {
      id,
      kind: 'picture',
      title,
      picture: {
        left,
        right,
        sessionId: engine.newSessionId('picture'),
        emptySide: opts.emptySide,
      },
      sessionLink: opts.sessionLink,
    };
    set((st) => {
      const targetId = opts.windowId ?? st.activeWindowId;
      const activate = opts.activate !== false;
      return {
        windows: st.windows.map((w) =>
          w.id === targetId
            ? {
                ...w,
                tabs: [...w.tabs, tab],
                activeTabId: activate ? id : w.activeTabId,
                title: activate ? title : w.title,
              }
            : w,
        ),
        activeWindowId: opts.windowId ? targetId : st.activeWindowId,
      };
    });
  },
  openFolderSyncTab(left, right, opts: OpenTabOpts = {}) {
    const id = nextTabId('sync');
    const title = `${S.tab.syncTitleSuffix}：${basename(left)} ⇄ ${basename(right)}`;
    const tab: Tab = {
      id,
      kind: 'sync',
      title,
      sync: { left, right, sessionId: engine.newSessionId('dir') },
      sessionLink: opts.sessionLink,
    };
    set((st) => {
      const targetId = opts.windowId ?? st.activeWindowId;
      const activate = opts.activate !== false;
      return {
        windows: st.windows.map((w) =>
          w.id === targetId
            ? {
                ...w,
                tabs: [...w.tabs, tab],
                activeTabId: activate ? id : w.activeTabId,
                title: activate ? title : w.title,
              }
            : w,
        ),
        activeWindowId: opts.windowId ? targetId : st.activeWindowId,
      };
    });
  },

  /** 文件夹合并标签（P8，FR-DMRG-001）：三路 base/left/right */
  openFolderMergeTab(base, left, right, opts: OpenTabOpts = {}) {
    const id = nextTabId('merge');
    const title = `${S.tab.mergeTitleSuffix}：${basename(left)} + ${basename(right)}`;
    const tab: Tab = {
      id,
      kind: 'merge',
      title,
      merge: { base, left, right, sessionId: engine.newSessionId('merge') },
      sessionLink: opts.sessionLink,
    };
    set((st) => {
      const targetId = opts.windowId ?? st.activeWindowId;
      const activate = opts.activate !== false;
      return {
        windows: st.windows.map((w) =>
          w.id === targetId
            ? {
                ...w,
                tabs: [...w.tabs, tab],
                activeTabId: activate ? id : w.activeTabId,
                title: activate ? title : w.title,
              }
            : w,
        ),
        activeWindowId: opts.windowId ? targetId : st.activeWindowId,
      };
    });
  },

  openFolderTab(left, right, opts: OpenTabOpts = {}) {
    const id = nextTabId('dir');
    const title = `${basename(left)} ⇄ ${basename(right)}`;
    const tab: Tab = {
      id,
      kind: 'folder',
      title,
      folder: { left, right, sessionId: engine.newSessionId('dir') },
      sessionLink: opts.sessionLink,
    };
    set((st) => {
      const targetId = opts.windowId ?? st.activeWindowId;
      const activate = opts.activate !== false;
      return {
        windows: st.windows.map((w) =>
          w.id === targetId
            ? {
                ...w,
                tabs: [...w.tabs, tab],
                activeTabId: activate ? id : w.activeTabId,
                title: activate ? title : w.title,
              }
            : w,
        ),
        activeWindowId: opts.windowId ? targetId : st.activeWindowId,
      };
    });
    // BC 的路径下拉是「最近使用过的位置」：打开即登记，历史才会累积起来
    void sessionService.recordOpened('folder-compare', { left, right });
  },

  /**
   * 独立文本编辑（D2 / FR-EDIT-001）。
   *
   * 与 `openTextTab` 的差别：只有一个文件。新引擎 `text/open` 省略 right
   * （单文件会话：不建右表、不跑 diff）；旧引擎没有 `textOpenOne` 能力位时
   * 退回"同路径双开"——行为等价（左表内容一致），只是多一次读盘 + 一次
   * identical diff。降级在这里发生，视图层不必感知引擎版本。
   */
  async openEditTab(path, opts: OpenTabOpts = {}) {
    try {
      // 必须等能力位就绪再决定打开形状：引擎是首个 RPC 才惰性连接的，
      // 此刻能力位多半还是 null（按旧引擎语义双开），而视图挂载后读到的是
      // true（单开）——同一句柄两次打开参数不同 → 引擎 411。
      const caps = await engine.getEngineCapabilitiesReady();
      const single = caps?.textOpenOne === true;
      const sessionId = engine.newSessionId('text');
      const params = single ? { sessionId, left: path } : { sessionId, left: path, right: path };
      const opened = await engine.openText(params);
      engine.trackSession(sessionId, 'text', { left: path, ...(single ? {} : { right: path }) });
      const name = basename(path);
      const id = nextTabId('edit');
      const tab: Tab = {
        id,
        kind: 'edit',
        title: `${name}（${S.tab.editTitleSuffix}）`,
        edit: {
          sessionId,
          path,
          name,
          encoding: opened.leftEncoding,
          lineCount: opened.leftLineCount,
          // 打开形状记在标签上：视图必须用同一个形状重开同一句柄，
          // 不得二次读引擎能力位（能力位在首个 RPC 之前恒为 null，
          // 两处读到不同值会让引擎判定打开参数不同 → 411）。
          singleSide: single,
        },
        sessionLink: opts.sessionLink,
      };
      set((st) => {
        const targetId = opts.windowId ?? st.activeWindowId;
        const activate = opts.activate !== false;
        return {
          windows: st.windows.map((w) =>
            w.id === targetId
              ? {
                  ...w,
                  tabs: [...w.tabs, tab],
                  activeTabId: activate ? id : w.activeTabId,
                  title: activate ? tab.title : w.title,
                }
              : w,
          ),
          activeWindowId: opts.windowId ? targetId : st.activeWindowId,
        };
      });
    } catch (err) {
      get().setNotice(`${S.edit.openFail}: ${err instanceof Error ? err.message : String(err)}`);
    }
  },

  /**
   * 新建主页标签（BC「新建标签页」）。
   *
   * 此前该命令只是"激活已有的主页标签"——已有主页时表现为无动作，
   * 没有主页时更是彻底静默，与标题承诺的"新建"不符。这里真正追加一个
   * 主页标签并激活它。
   */
  addHomeTab() {
    const st = get();
    const win = st.windows.find((w) => w.id === st.activeWindowId);
    if (!win) return;
    const id = nextTabId('home');
    const tab: Tab = { id, kind: 'home', title: S.app.homeTab };
    set((st2) => ({
      windows: st2.windows.map((w) =>
        w.id === win.id ? { ...w, tabs: [...w.tabs, tab], activeTabId: id, title: tab.title } : w,
      ),
    }));
  },

  /** 另存为后改指编辑目标（标题、关闭守卫与下次缺省保存都用这一处结果） */
  retargetEditPath(tabId, path) {
    set((st) => ({
      windows: st.windows.map((w) => {
        const tabs = w.tabs.map((t) => {
          if (t.id !== tabId || !t.edit) return t;
          const edit = { ...t.edit, path, name: basename(path) };
          return { ...t, edit, title: `${edit.name}（${S.tab.editTitleSuffix}）` };
        });
        return { ...w, tabs, title: titleOf(w.activeTabId, tabs) };
      }),
    }));
  },

  /** 独立文本比较（主页"文本比较"大按钮入口） */
  async openTextTab(leftPath, rightPath, opts: OpenTabOpts = {}) {
    try {
      const sessionId = engine.newSessionId('text');
      await engine.openText({
        sessionId,
        left: leftPath,
        right: rightPath,
        emptySide: opts.emptySide,
        rules: effectiveRulesFor(leftPath, rightPath),
      });
      const id = nextTabId('text');
      const tab: Tab = {
        id,
        kind: 'text',
        title: `${basename(leftPath)}（${S.tab.textTitleSuffix}）`,
        text: {
          sessionId,
          left: { path: leftPath, name: basename(leftPath) },
          right: { path: rightPath, name: basename(rightPath) },
          emptySide: opts.emptySide,
        },
        sessionLink: opts.sessionLink,
      };
      set((st) => {
        const targetId = opts.windowId ?? st.activeWindowId;
        return {
          windows: st.windows.map((w) =>
            w.id === targetId
              ? { ...w, tabs: [...w.tabs, tab], activeTabId: id, title: tab.title }
              : w,
          ),
        };
      });
    } catch (err) {
      get().setNotice(`${S.folder.openFail}: ${err instanceof Error ? err.message : String(err)}`);
    }
  },

  /**
   * 双击目录行 → 按文件格式列表决定的视图类型打开子会话（FR-DIR-070 / FR-SEL-001）。
   *
   * 地址必须取 leftPath/rightPath：树形模式 id 恰好等于 rel，但平铺模式 id 是
   * `name` / `name#i`（显示消歧），手动对齐时左右还可能不同名（R3-03）。
   * 文本子会话记录父目录链接（保存回传 FR-SES-004、差异文件遍历 FR-DIR-071）；
   * 表格/十六进制/图片视图当前只读，无回传与遍历需求，故不记父链接。
   */
  async openChild(parentTabId, row) {
    const found = get().findTab(parentTabId);
    const folder = found?.tab.folder;
    if (!found || !folder) return;
    // 孤立项按 BC 语义与空侧比较：缺侧沿用存在侧的相对路径，并显式传递
    // emptySide；两侧路径仍保留真实对应位置，便于后续保存回写。
    const leftRel = row.leftPath || row.rightPath;
    const rightRel = row.rightPath || row.leftPath;
    if (!leftRel || !rightRel) {
      get().setNotice(S.text.unsupportedView);
      return;
    }
    const left = joinPath(folder.left, leftRel);
    const right = joinPath(folder.right, rightRel);
    const emptySide = !row.leftPath ? 'left' : !row.rightPath ? 'right' : undefined;
    if (/\.(?:patch|diff)$/i.test(left || right)) {
      get().openPatchTab(left, folder.left || folder.right, { windowId: found.windowId });
      return;
    }
    const kind = resolveViewKind(effectiveFormatsFromSettings(), row.name);
    if (kind === 'external') {
      get().setNotice(S.text.externalView);
      return;
    }
    if (kind !== 'text') {
      const opts: OpenTabOpts = { windowId: found.windowId, emptySide };
      if (kind === 'table') get().openTableTab(left, right, opts);
      else if (kind === 'hex') get().openHexTab(left, right, opts);
      else get().openPictureTab(left, right, opts);
      return;
    }
    const baseName = (rel: string): string => rel.split('/').pop() || rel;
    try {
      const sessionId = engine.newSessionId('text');
      await engine.openText({
        sessionId,
        left,
        right,
        emptySide,
        rules: effectiveRulesFor(left, right),
      });
      const id = nextTabId('text');
      const tab: Tab = {
        id,
        kind: 'text',
        title: `${row.name}（${S.tab.textTitleSuffix}）`,
        text: {
          sessionId,
          left: { path: left, name: baseName(leftRel) },
          right: { path: right, name: baseName(rightRel) },
          emptySide,
          parentTabId,
          parentFolderSessionId: folder.sessionId,
        },
      };
      set((st) => ({
        windows: st.windows.map((w) =>
          w.id === found.windowId
            ? { ...w, tabs: [...w.tabs, tab], activeTabId: id, title: tab.title }
            : w,
        ),
        activeWindowId: found.windowId,
      }));
    } catch (err) {
      get().setNotice(`${S.folder.openFail}: ${err instanceof Error ? err.message : String(err)}`);
    }
  },

  /**
   * 子会话差异文件遍历（FR-DIR-071）：跳到父目录会话的下一/上一差异文件对，
   * 可先整文件复制到对侧（BC"复制文件到右侧并打开下一个差异"）。
   *
   * 目标在复制之前算定：复制 + 回传后当前对会判为 same 并从差异列表消失，
   * 那时再算就丢了位置。
   */
  async navigateDiffFile(tabId, dir, copyTo) {
    const generation = ++diffNavSeq;
    diffNavGenerations.set(tabId, generation);
    const st = get();
    const found = st.findTab(tabId);
    const text = found?.tab.text;
    if (!found || found.tab.closing || !text || !text.parentTabId || !text.parentFolderSessionId)
      return;
    const parent = st.findTab(text.parentTabId)?.tab.folder;
    if (!parent) return;
    // 以父标签**当前**的句柄为准：父视图刷新 / 换基文件夹都会换句柄
    const parentSessionId = parent.sessionId || text.parentFolderSessionId;
    // 跳转等于丢弃当前会话：未落盘编辑必须先经守卫（与关闭标签同一口径，R3-05）
    if (closeGuardKind(found.tab)) {
      st.setNotice(S.text.navDirty);
      return;
    }
    const rows = getDirCache(parentSessionId).getRows();
    const ordered = orderedDiffFileRows(rows);
    const current = { leftPath: text.left.path, rightPath: text.right.path };
    const index = currentDiffIndex(ordered, current, parent);
    const target = pickDiffTarget(ordered, index, dir);
    if (!target) {
      st.setNotice(S.text.noDiffFiles);
      return;
    }
    if (copyTo) {
      const rowIndex = currentDiffIndex(rows, current, parent);
      const row = rowIndex >= 0 ? rows[rowIndex] : null;
      if (row) {
        const ok = await st.askConfirm({
          title: S.text.navCopyTitle,
          message: S.text.navCopyMessage(
            row.name,
            copyTo === 'right' ? S.text.paneRight : S.text.paneLeft,
          ),
          confirmLabel: S.text.navCopyOk,
        });
        if (!ok) return;
        const ops = buildOpsForCommand(
          copyTo === 'right' ? 'copyToRight' : 'copyToLeft',
          [row],
          new Set([row.id]),
        );
        try {
          const result = await engine.executeOperations({ sessionId: parentSessionId, ops });
          if (result.failed.length > 0) {
            st.setNotice(S.text.navCopyFailed(result.failed[0].detail ?? ''));
            return;
          }
        } catch (err) {
          st.setNotice(S.text.navCopyFailed(err instanceof Error ? err.message : String(err)));
          return;
        }
        const rescan = parentRescanParams(parentSessionId);
        if (rescan) void engine.filterDir(rescan).catch(() => undefined);
      }
    }
    const left = joinPath(parent.left, target.leftPath);
    const right = joinPath(parent.right, target.rightPath);
    if (left === current.leftPath && right === current.rightPath) {
      st.setNotice(S.text.noMoreDiffFiles);
      return;
    }
    const sessionId = engine.newSessionId('text');
    try {
      await engine.openText({
        sessionId,
        left,
        right,
        rules: effectiveRulesFor(left, right),
      });
    } catch (err) {
      st.setNotice(`${S.folder.openFail}: ${err instanceof Error ? err.message : String(err)}`);
      return;
    }
    // openText 在途期间旧视图仍可能输入：替换前重查当前标签、会话与脏状态。
    const latest = get().findTab(tabId);
    if (
      diffNavGenerations.get(tabId) !== generation ||
      !latest ||
      latest.tab.closing ||
      latest.tab.text?.sessionId !== text.sessionId
    ) {
      // 只回收本次新建且未被标签采用的句柄，不能误关较新导航已采用的会话。
      if (!get().windows.some((w) => w.tabs.some((t) => tabSessionId(t) === sessionId))) {
        void engine.closeSession({ sessionId }).catch(() => undefined);
      }
      return;
    }
    const oldModel = getTextSession(text.sessionId);
    if (
      closeGuardKind(latest.tab) ||
      (oldModel && (isTextModified(oldModel) || oldModel.encodingChanging))
    ) {
      void engine.closeSession({ sessionId }).catch(() => undefined);
      st.setNotice(S.text.navDirty);
      return;
    }
    // 旧会话按关闭标签的同一套清理（句柄注销 + 模型缓存释放 + 幂等 close）
    engine.untrackSession(text.sessionId);
    deleteTextSession(text.sessionId);
    void engine.closeSession({ sessionId: text.sessionId }).catch(() => undefined);
    const baseName = (rel: string): string => rel.split('/').pop() || rel;
    const title = `${target.name}（${S.tab.textTitleSuffix}）`;
    set((state) => ({
      windows: state.windows.map((w) => {
        const tabs = w.tabs.map((t) =>
          t.id === tabId && t.text
            ? {
                ...t,
                title,
                text: {
                  ...t.text,
                  sessionId,
                  left: { path: left, name: baseName(target.leftPath) },
                  right: { path: right, name: baseName(target.rightPath) },
                },
              }
            : t,
        );
        return { ...w, tabs, title: titleOf(w.activeTabId, tabs) };
      }),
    }));
  },

  activate(tabId) {
    set((st) => {
      let focusWindowId: string | null = null;
      const windows = st.windows.map((w) => {
        const tab = w.tabs.find((t) => t.id === tabId);
        if (!tab) return w;
        focusWindowId = w.id;
        return { ...w, activeTabId: tabId, title: tab.title };
      });
      return focusWindowId ? { windows, activeWindowId: focusWindowId } : { windows };
    });
  },

  retargetTextSide(tabId, side, path) {
    set((st) => ({
      windows: st.windows.map((w) => {
        const tabs = w.tabs.map((t) => {
          if (t.id !== tabId || !t.text) return t;
          const text = {
            ...t.text,
            [side]: { path, name: basename(path) },
            // 空侧一旦保存已成为真实文件，后续重开必须读取落盘内容。
            emptySide: t.text.emptySide === side ? undefined : t.text.emptySide,
          };
          return { ...t, text, title: `${basename(text.left.path)}（${S.tab.textTitleSuffix}）` };
        });
        return { ...w, tabs, title: titleOf(w.activeTabId, tabs) };
      }),
    }));
  },

  /**
   * 拖放替换某一侧的比较对象（BC 语义：拖到哪一侧就换哪一侧）。
   *
   * 文件夹比较：替换该侧基文件夹并**在当前标签内**重开比较（不新开标签）。
   * 引擎侧 dir 会话按「打开参数指纹」复用，换根路径必须换句柄，否则引擎会
   * 拿旧参数命中幂等缓存、返回旧树。因此这里换新的 sessionId，让视图的
   * ensureOpened 以新参数重建会话。
   *
   * 文本比较：替换该侧文件路径，同样换句柄（text/open 同样按参数指纹幂等）。
   *
   * 两条路径都要回收旧会话：换比较对象后旧会话没人再用，不关就是引擎侧内存
   * 泄漏（且崩溃重放会拿旧句柄继续请求）。
   */
  retargetFolderSide(tabId, side, path): boolean {
    const found = get().findTab(tabId);
    const folder = found?.tab.folder;
    if (!folder) return false;
    const oldSessionId = folder.sessionId;
    const newSessionId = engine.newSessionId('dir');
    if (oldSessionId) {
      // 目录会话另有 UI 侧行缓存与 delta 前送订阅要一起释放
      releaseDirCache(oldSessionId);
      engine.untrackSession(oldSessionId);
      void engine.closeSession({ sessionId: oldSessionId }).catch(() => undefined);
    }
    set((st) => ({
      windows: st.windows.map((w) => {
        const tabs = w.tabs.map((t) => {
          // 从这个目录视图打开的文本子会话：父链接跟着改指新句柄
          const rebound = rebindTabSession(t, oldSessionId, newSessionId);
          if (rebound.id !== tabId || !rebound.folder) return rebound;
          const next = {
            ...rebound.folder,
            [side]: path,
            // 换根路径 = 换会话句柄：引擎 dir/open 按参数指纹幂等，
            // 同句柄换路径会命中旧缓存返回旧树。
            sessionId: newSessionId,
          };
          const title = `${basename(next.left)} ⇄ ${basename(next.right)}`;
          return { ...rebound, folder: next, title };
        });
        return { ...w, tabs, title: titleOf(w.activeTabId, tabs) };
      }),
    }));
    // 换过基文件夹即算「最近使用过」，登记进 MRU（BC 路径下拉的数据源）
    const after = get().findTab(tabId);
    if (after?.tab.folder) {
      void sessionService.recordOpened('folder-compare', {
        left: after.tab.folder.left,
        right: after.tab.folder.right,
      });
    }
    return true;
  },

  /**
   * 同时替换两侧基文件夹（BC 路径栏「交换左右」/ 两侧一起改）。
   *
   * 与 `retargetFolderSide` 的差别：一次换句柄完成两侧替换 —— 交换侧时若
   * 分两次单侧替换，会换两次句柄、关两次会话，中间那次重开是白扫。
   */
  retargetFolderSides(tabId, left, right): boolean {
    const found = get().findTab(tabId);
    const folder = found?.tab.folder;
    if (!folder) return false;
    if (folder.left === left && folder.right === right) return false;
    const oldSessionId = folder.sessionId;
    const newSessionId = engine.newSessionId('dir');
    if (oldSessionId) {
      releaseDirCache(oldSessionId);
      engine.untrackSession(oldSessionId);
      void engine.closeSession({ sessionId: oldSessionId }).catch(() => undefined);
    }
    set((st) => ({
      windows: st.windows.map((w) => {
        // 视图自身的句柄 + 文本子会话的父链接一起换（rebindTabSession）
        const tabs = w.tabs.map((t) => {
          const rebound = rebindTabSession(t, oldSessionId, newSessionId);
          if (rebound.id !== tabId || !rebound.folder) return rebound;
          const next = { ...rebound.folder, left, right, sessionId: newSessionId };
          const title = `${basename(left)} ⇄ ${basename(right)}`;
          return { ...rebound, folder: next, title };
        });
        return { ...w, tabs, title: titleOf(w.activeTabId, tabs) };
      }),
    }));
    void sessionService.recordOpened('folder-compare', { left, right });
    return true;
  },

  /** 拖放替换文本比较的某一侧文件（换句柄 → 视图按新路径重开引擎会话） */
  retargetTextSideFile(tabId, side, path): boolean {
    const found = get().findTab(tabId);
    const text = found?.tab.text;
    if (!text || !found) return false;
    // 未落盘的编辑不能被拖放悄悄丢弃（与差异文件跳转同一判据）。
    // 只拦内容守卫：命名会话参数变了本来就该变脏，那是提示用户「会话已变」，
    // 不是拦住拖放的理由。
    const model = getTextSession(text.sessionId);
    if (hasContentEdits(found.tab) || (model && isTextModified(model))) {
      get().setNotice(S.text.dropDirty);
      return false;
    }
    const oldSessionId = text.sessionId;
    const newSessionId = engine.newSessionId('text');
    // 旧会话按关闭标签的同一套清理（句柄注销 + 模型缓存释放 + 幂等 close）
    engine.untrackSession(oldSessionId);
    deleteTextSession(oldSessionId);
    void engine.closeSession({ sessionId: oldSessionId }).catch(() => undefined);
    set((st) => ({
      windows: st.windows.map((w) => {
        const tabs = w.tabs.map((t) => {
          if (t.id !== tabId || !t.text) return t;
          const next = {
            ...t.text,
            [side]: { path, name: basename(path) },
            sessionId: newSessionId,
            // 只有被替换的正是「空侧」时才清标记：空侧换成真实文件后不再有
            // 空侧概念；若换的是另一侧，空侧仍是空侧（否则引擎会去读一个
            // 并不存在的路径，把孤立项会话搞挂）。
            emptySide: t.text.emptySide === side ? undefined : t.text.emptySide,
          };
          return {
            ...t,
            text: next,
            title: `${basename(next.left.path)}（${S.tab.textTitleSuffix}）`,
          };
        });
        return { ...w, tabs, title: titleOf(w.activeTabId, tabs) };
      }),
    }));
    return true;
  },

  /**
   * 重新比较（BC 工具栏「刷新」/「开始比较」）：**同一对基文件夹**重新开始比较。
   *
   * 换新会话句柄是必须的：引擎 dir/open 对同句柄同参数是幂等的（不重扫），
   * 换句柄才会以新参数重开会话（→ 全递归扫描）。
   */
  restartFolderCompare(tabId): boolean {
    const found = get().findTab(tabId);
    const folder = found?.tab.folder;
    if (!folder) return false;
    const oldSessionId = folder.sessionId;
    const newSessionId = engine.newSessionId('dir');
    if (oldSessionId) {
      releaseDirCache(oldSessionId);
      engine.untrackSession(oldSessionId);
      void engine.closeSession({ sessionId: oldSessionId }).catch(() => undefined);
    }
    set((st) => ({
      windows: st.windows.map((w) => {
        // 视图自身的句柄 + 文本子会话的父链接一起换（rebindTabSession）
        const tabs = w.tabs.map((t) => {
          const rebound = rebindTabSession(t, oldSessionId, newSessionId);
          if (rebound.id !== tabId || !rebound.folder) return rebound;
          return { ...rebound, folder: { ...rebound.folder, sessionId: newSessionId } };
        });
        return { ...w, tabs, title: titleOf(w.activeTabId, tabs) };
      }),
    }));
    return true;
  },

  setMerge3OutputPath(tabId, path) {
    set((st) => ({
      windows: st.windows.map((w) => ({
        ...w,
        tabs: w.tabs.map((t) =>
          t.id === tabId && t.merge3 ? { ...t, merge3: { ...t.merge3, outputPath: path } } : t,
        ),
      })),
    }));
  },

  /** 关闭（未落盘编辑或命名会话有未保存修改时转 closeGuard；引擎会话幂等清理） */
  async closeTab(tabId) {
    const found = get().findTab(tabId);
    if (!found || found.tab.kind === 'home' || found.tab.closing) return;
    const general = generalSettings();
    const pending = guardOf(found.tab, general.confirmBeforeSave);
    if (pending) {
      set({ closeGuard: pending });
      return;
    }
    let switchToHomeId: string | undefined;
    if (general.closeWindowOnLastTab) {
      const win0 = get().windows.find((w) => w.id === found.windowId);
      const remainingNonHome =
        win0?.tabs.filter((t) => t.id !== tabId && t.kind !== 'home').length ?? 0;
      if (remainingNonHome === 0) {
        const homeId = win0?.tabs.find((t) => t.kind === 'home')?.id;
        if (get().windows.length > 1 || !homeId) {
          await get().closeWindow(found.windowId);
          return;
        }
        // 最后一个窗口：走正常标签清理并切回已有主页标签（不销毁再新建窗口）
        switchToHomeId = homeId;
      }
    }
    markTabsClosing(new Set([tabId]));
    await cleanupTabEngines(found.tab);
    set((st) => ({
      windows: st.windows.map((w) => {
        if (w.id !== found.windowId) return w;
        const idx = w.tabs.findIndex((t) => t.id === tabId);
        const tabs = w.tabs.filter((t) => t.id !== tabId);
        const activeTabId =
          w.activeTabId === tabId
            ? (tabs[Math.max(0, idx - 1)]?.id ?? tabs[0]?.id ?? '')
            : w.activeTabId;
        return { ...w, tabs, activeTabId, title: titleOf(activeTabId, tabs) };
      }),
    }));
    if (switchToHomeId) get().activate(switchToHomeId);
  },

  /** 关闭其他标签（保留指定标签与固定标签；home 占位不关） */
  async closeOthers(tabId) {
    const found = get().findTab(tabId);
    if (!found) return;
    const win = get().windows.find((w) => w.id === found.windowId)!;
    // 脏标签逐个确认：否则下方批量过滤会静默丢弃未保存内容（FR-SES-001 / R3-05）。
    const closing: WindowState = {
      ...win,
      tabs: win.tabs.filter((t) => t.id !== tabId && !t.pinned),
    };
    const pending = firstPendingGuard([closing], generalSettings().confirmBeforeSave);
    if (pending) {
      set({ closeGuard: pending, pendingClose: { kind: 'others', tabId } });
      return;
    }
    set({ pendingClose: null });
    const closingIds = new Set(
      win.tabs.filter((t) => t.kind !== 'home' && t.id !== tabId && !t.pinned).map((t) => t.id),
    );
    markTabsClosing(closingIds);
    for (const t of win.tabs) {
      if (t.kind !== 'home' && t.id !== tabId && !t.pinned) await cleanupTabEngines(t);
    }
    set((st) => ({
      windows: st.windows.map((w) => {
        if (w.id !== found.windowId) return w;
        const tabs = w.tabs.filter((t) => !closingIds.has(t.id));
        return { ...w, tabs, activeTabId: tabId, title: found.tab.title };
      }),
    }));
  },

  togglePin(tabId) {
    set((st) => ({
      windows: st.windows.map((w) => ({
        ...w,
        tabs: w.tabs.map((t) => (t.id === tabId ? { ...t, pinned: !t.pinned } : t)),
      })),
    }));
  },

  /** 标签在窗口内拖拽重排（HTML5 DnD 的落点索引） */
  reorderTab(tabId, toIndex) {
    set((st) => ({
      windows: st.windows.map((w) => {
        const from = w.tabs.findIndex((t) => t.id === tabId);
        if (from < 0) return w;
        const tabs = [...w.tabs];
        const [moved] = tabs.splice(from, 1);
        const dest = toIndex > from ? toIndex - 1 : toIndex;
        tabs.splice(Math.max(0, Math.min(dest, tabs.length)), 0, moved);
        return { ...w, tabs };
      }),
    }));
  },

  /** 引擎重连后重绑会话句柄（resync 降级路径：UI 侧全量重放 delta） */
  rebindSession(oldSessionId, newSessionId) {
    releaseDirCache(oldSessionId);
    deleteMergeSession(oldSessionId);
    set((st) => ({
      windows: st.windows.map((w) => ({
        ...w,
        tabs: w.tabs.map((t) => rebindTabSession(t, oldSessionId, newSessionId)),
      })),
    }));
  },

  findTab(tabId) {
    for (const w of get().windows) {
      const tab = w.tabs.find((t) => t.id === tabId);
      if (tab) return { tab, windowId: w.id };
    }
    return undefined;
  },
});

/**
 * 标签上持有引擎会话句柄的子视图种类（全覆盖清单）。
 *
 * 背景：引擎侧 sessions map 为 picture/table/hex/text/merge/merge3/dir 全部建会话，
 * 此前清理只覆盖 text/folder/merge3 → 其余类型的会话在引擎侧只增不减（内存泄漏），
 * 且崩溃重放后会拿旧句柄继续请求（410/411）。
 */
const TAB_SESSION_KINDS = [
  'text',
  'edit',
  'folder',
  'sync',
  'picture',
  'table',
  'hex',
  'merge',
  'merge3',
] as const;

/** 取标签上首个非空的引擎会话句柄（同一标签通常只有一个视图持有会话） */
export function tabSessionId(tab: Tab): string | undefined {
  for (const kind of TAB_SESSION_KINDS) {
    const holder = tab[kind] as { sessionId?: string } | undefined;
    if (holder?.sessionId) return holder.sessionId;
  }
  return undefined;
}

/**
 * 会话句柄重绑（覆盖全部视图种类，以及文本子会话的父链接）。
 *
 * 引擎重连（rebindSession）、目录视图重新比较 / 换基文件夹（换句柄）都走这里。
 */
function rebindTabSession(tab: Tab, oldSessionId: string, newSessionId: string): Tab {
  // 空句柄不重绑：否则会把所有「还没有句柄」的标签一起改掉
  if (!oldSessionId) return tab;
  let changed = false;
  const next: Tab = { ...tab };
  const mutable = next as unknown as Record<string, unknown>;
  for (const kind of TAB_SESSION_KINDS) {
    const holder = tab[kind] as { sessionId?: string } | undefined;
    if (holder?.sessionId === oldSessionId) {
      mutable[kind] = { ...holder, sessionId: newSessionId };
      changed = true;
    }
  }
  // 文本子会话靠 parentFolderSessionId 找父目录会话的行缓存（「下一个差异文件」）。
  // 父会话换句柄时旧缓存已释放：父链接不改指，子会话就会到一个空缓存里找
  // 差异文件——表现为刷新父视图后「下一个差异文件」报「父文件夹会话中没有差异文件」。
  if (next.text?.parentFolderSessionId === oldSessionId) {
    next.text = { ...next.text, parentFolderSessionId: newSessionId };
    changed = true;
  }
  return changed ? next : tab;
}

/** 关闭标签的引擎侧清理（session/close 幂等 + 目录缓存释放 + 崩溃恢复登记注销） */
export async function cleanupTabEngines(tab: Tab): Promise<void> {
  diffNavGenerations.delete(tab.id);
  const sessionId = tabSessionId(tab);
  if (!sessionId) return;
  engine.untrackSession(sessionId);
  // 先封住在途 merge 回调，避免显式丢弃后又提交排队中的决策/保存。
  if (tab.merge3?.sessionId) deleteMergeSession(tab.merge3.sessionId);
  if (tab.merge?.sessionId) deleteFolderMergeSession(tab.merge.sessionId);
  try {
    await engine.closeSession({ sessionId });
  } catch (err) {
    console.warn('[session/close] 失败', err);
  }
  // 目录视图另有 UI 侧行缓存需要释放
  if (tab.folder?.sessionId) {
    releaseDirCache(tab.folder.sessionId);
  }
  // 文本视图的会话模型缓存（编辑内容/撤销栈）随标签关闭一并释放：
  // 否则关闭后仍留有陈旧模型，且缓存只增不减（R3-05）
  if (tab.text?.sessionId) {
    deleteTextSession(tab.text.sessionId);
  }
  // 编辑视图的会话级模型（内容/引擎快照）同样随标签释放
  if (tab.edit?.sessionId) {
    deleteEditDoc(tab.edit.sessionId);
  }
}
