/**
 * 系统文件图标（macOS Finder 同款逻辑）的取图层。
 *
 * 后端 `file_icons` 命令：图片走 ImageIO 缩略图，其余走 NSWorkspace →
 * Launch Services 的「文档类型图标」（.pdf → PDF 图标、.app → 应用图标、
 * 目录 → 文件夹图标…），返回 data URL。这里负责四件事：
 * - **缓存**：路径 → data URL（失败也缓存，避免反复重试）；
 * - **合批**：滚动时同一帧会冒出几十行图标 → 攒到一帧（~24ms）一次 IPC 批量取，
 *   避免每行一次往返；
 * - **失效**：文件被复制/替换后缩略图会过时 → `clearSystemIconCache` 让缓存
 *   整体失效，并通知已挂载的行图标重新取（壳侧缓存按 mtime|size 指纹，变了的
 *   文件会重新生成）；
 * - **降级**：非 Tauri 环境 / 命令失败 → 返回 null，UI 回退自绘的文件夹/文档图标。
 */

/** 路径 → data URL（null = 取不到） */
const cache = new Map<string, string | null>();
/** 在途请求（同一路径只发一次） */
const inflight = new Map<string, Promise<string | null>>();
/** 待取批次：路径 → 解析回调 */
const pending = new Map<string, (v: string | null) => void>();
/** 合批定时器 */
let flushTimer: number | null = null;

/**
 * 缓存代数：每次失效 +1。
 * 在途批次回来时若代数已变，说明批次期间文件状态被判过时 → 结果不写回缓存。
 */
let generation = 0;
/** 失效订阅者（已挂载的行图标据此重新取图标） */
const generationListeners = new Set<() => void>();

/** 合批窗口（ms）：一帧内出现的行图标攒一起取 */
const BATCH_MS = 24;

function scheduleFlush(): void {
  if (flushTimer != null) return;
  flushTimer = window.setTimeout(() => {
    flushTimer = null;
    void flush();
  }, BATCH_MS);
}

async function flush(): Promise<void> {
  if (pending.size === 0) return;
  const paths = [...pending.keys()];
  const resolvers = new Map(paths.map((p) => [p, pending.get(p)!]));
  const flights = new Map(paths.map((p) => [p, inflight.get(p)]));
  pending.clear();
  const gen = generation;

  let result: Record<string, string> = {};
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    result = await invoke<Record<string, string>>('file_icons', { paths });
  } catch {
    result = {};
  }
  for (const p of paths) {
    const url = result[p] ?? null;
    if (gen === generation) cache.set(p, url);
    // 批次在途期间缓存失效过：不把过时结果交给等待方（他们已按新代数重新请求）
    resolvers.get(p)?.(gen === generation ? url : null);
    if (inflight.get(p) === flights.get(p)) inflight.delete(p);
  }
}

/** 取某路径的系统图标（data URL）；不可用返回 null */
export function systemIconUrl(path: string): Promise<string | null> {
  if (!path) return Promise.resolve(null);
  const hit = cache.get(path);
  if (hit !== undefined) return Promise.resolve(hit);
  const existing = inflight.get(path);
  if (existing) return existing;
  const p = new Promise<string | null>((resolve) => {
    pending.set(path, resolve);
  });
  inflight.set(path, p);
  scheduleFlush();
  return p;
}

/** 同步读缓存（未缓存/取不到都是 null）；用于首帧直接画出已知图标，避免回退态闪烁 */
export function peekSystemIconUrl(path: string): string | null {
  return cache.get(path) ?? null;
}

/** 当前缓存代数（`useSyncExternalStore` 的快照） */
export function systemIconGeneration(): number {
  return generation;
}

/** 订阅缓存失效；返回退订函数 */
export function subscribeSystemIcons(fn: () => void): () => void {
  generationListeners.add(fn);
  return () => {
    generationListeners.delete(fn);
  };
}

/**
 * 让图标缓存整体失效（文件被复制/替换/改名后，或目录视图重新打开时）。
 *
 * - 还没发出去的请求：直接以 null 应答——等待方拿不到应答的话会永远停在回退态；
 * - 在途批次：回来后不写回缓存；
 * - 已挂载的行图标：收到通知后按新代数重新取。
 */
export function clearSystemIconCache(): void {
  generation++;
  const waiters = [...pending.values()];
  pending.clear();
  inflight.clear();
  cache.clear();
  if (flushTimer != null) {
    window.clearTimeout(flushTimer);
    flushTimer = null;
  }
  for (const w of waiters) w(null);
  for (const fn of generationListeners) fn();
}

/** 测试用：注入缓存命中（避免单测真的走 IPC） */
export function __setSystemIconCache(path: string, url: string | null): void {
  cache.set(path, url);
}
