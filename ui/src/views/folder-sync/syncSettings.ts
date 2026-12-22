import type { SyncPreset } from '../../protocol/types';
import { sessionService } from '../../session/service';
import { readGroup } from '../../session/scopes';
import { DEFAULT_SYNC_STRATEGY, type SyncStrategyUi } from './syncPlan';
import { SYNC_PRESETS } from '../folder-compare/dirOps';

export interface SyncInitialSettings {
  preset: SyncPreset;
  strategy: SyncStrategyUi;
}

export function syncSettingsFromGroup(group: { [key: string]: unknown }): SyncInitialSettings {
  const rawPreset = group['preset'] ?? group['method'];
  const preset: SyncPreset = (SYNC_PRESETS as readonly string[]).includes(String(rawPreset))
    ? (rawPreset as SyncPreset)
    : 'mirrorLeftToRight';
  const del = group['deleteOrphans'] ?? group['syncDeletions'];
  const empty = group['syncEmptyDirs'] ?? group['includeEmptyDirs'];
  const readonlyRaw = group['readonlySide'];
  const readonlySide: SyncStrategyUi['readonlySide'] =
    readonlyRaw === 'left' || readonlyRaw === 'right' ? readonlyRaw : 'none';
  return {
    preset,
    strategy: {
      ...DEFAULT_SYNC_STRATEGY,
      deleteOrphans: typeof del === 'boolean' ? del : DEFAULT_SYNC_STRATEGY.deleteOrphans,
      leftWins: group['leftWins'] === true,
      readonlySide,
      syncEmptyDirs: typeof empty === 'boolean' ? empty : DEFAULT_SYNC_STRATEGY.syncEmptyDirs,
    },
  };
}

/** 同步视图初始 preset / strategy：global → folder-sync 类型默认 → 会话覆盖 */
export function effectiveSyncSettings(sessionNodeId?: string | null): SyncInitialSettings {
  try {
    const overrides = sessionNodeId
      ? sessionService.getSession(sessionNodeId)?.overrides
      : undefined;
    const values = sessionService.resolveSessionEffective('folder-sync', overrides).values;
    return syncSettingsFromGroup(readGroup(values, 'sync'));
  } catch {
    return syncSettingsFromGroup({});
  }
}
