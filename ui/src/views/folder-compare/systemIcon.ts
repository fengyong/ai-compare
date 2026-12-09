/**
 * 系统文件图标（macOS Finder 同款逻辑）的取图层。
 *
 * 后端 `file_icons` 命令走 NSWorkspace → Launch Services 的「文档类型图标」
 * （.pdf → PDF 图标、.png → 图片、.app → 应用图标、目录 → 文件夹图标…），
 * 返回 data URL。这里负责三件事：
 * - **缓存**：路径 → data URL（失败也缓存，避免反复重试）；
 * - **合批**：滚动时同一帧会冒出几十行图标 → 攒到一帧（~24ms）一次 IPC 批量取，
 *   避免每行一次往返；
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
  pending.clear();

  let result: Record<string, string> = {};
  try {
    const { invoke } = await import('@tauri-apps/api/core');
    result = await invoke<Record<string, string>>('file_icons', { paths });
  } catch {
    result = {};
  }
  for (const p of paths) {
    const url = result[p] ?? null;
    cache.set(p, url);
    resolvers.get(p)?.(url);
    inflight.delete(p);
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

/** 清缓存（文件被改名/替换后，或测试用） */
export function clearSystemIconCache(): void {
  cache.clear();
  inflight.clear();
  pending.clear();
}

/** 测试用：注入缓存命中（避免单测真的走 IPC） */
export function __setSystemIconCache(path: string, url: string | null): void {
  cache.set(path, url);
}
