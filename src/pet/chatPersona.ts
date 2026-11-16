/**
 * 人设解析（共享）：桌宠选了人设预设则预设优先（附语言指令），否则皮肤包 persona。
 * 三个消费方：ChatApp / 桌宠输入条（PetInputApp）/ 设置页对话记录的聊天入口。
 */
import {
  fetchManifest,
  loadPackList,
  presetLanguageDirective,
  type AiPreset,
  type PetInfo,
} from './petpack';

const manifestCache = new Map<string, string | undefined>();

/** 皮肤包内容变更（编辑器保存/热重载）后清缓存，下次解析重新取 manifest 的人设 */
export function invalidatePersonaCache(packId?: string): void {
  if (packId === undefined) manifestCache.clear();
  else manifestCache.delete(packId);
}

export async function resolvePersona(
  pet: PetInfo | null,
  presets: AiPreset[],
): Promise<string | undefined> {
  if (!pet) return undefined;
  const preset = presets.find((p) => p.id === pet.personaPreset);
  if (pet.personaPreset && preset) {
    const lang = presetLanguageDirective(preset.language);
    return lang ? `${preset.prompt.trim()}\n${lang}` : preset.prompt.trim();
  }
  try {
    const packs = await loadPackList();
    const packId = pet.petpack ?? packs[0]?.id;
    const pack = packs.find((p) => p.id === packId);
    if (!pack) return undefined;
    if (!manifestCache.has(pack.id)) {
      const m = await fetchManifest(pack.baseUrl);
      manifestCache.set(pack.id, m.persona?.prompt?.trim() || undefined);
    }
    return manifestCache.get(pack.id);
  } catch {
    return undefined;
  }
}
