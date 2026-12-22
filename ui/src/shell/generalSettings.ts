import { sessionService } from '../session/service';
import { readGroup } from '../session/scopes';

/** 通用页生效值（设置对话框「通用」组 → 壳行为） */
export interface GeneralSettingsValues {
  showHomeOnStart: boolean;
  closeWindowOnLastTab: boolean;
  confirmBeforeSave: boolean;
}

export function generalSettingsFromGroup(group: { [key: string]: unknown }): GeneralSettingsValues {
  return {
    showHomeOnStart: group.showHomeOnStart !== false,
    closeWindowOnLastTab: group.closeWindowOnLastTab === true,
    confirmBeforeSave: group.confirmBeforeSave !== false,
  };
}

export function generalSettings(): GeneralSettingsValues {
  try {
    return generalSettingsFromGroup(readGroup(sessionService.getGlobalSettings(), 'general'));
  } catch {
    return generalSettingsFromGroup({});
  }
}
