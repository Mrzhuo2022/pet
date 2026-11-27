export interface ChatSetup {
  enabled: boolean;
  baseUrl: string;
  model: string;
  apiKeySet: boolean;
  asrApiKeySet?: boolean;
}

export function chatSetupIssue(setup: ChatSetup | null, petEnabled: boolean): string {
  if (!setup) return '正在读取 AI 配置…';
  if (!setup.enabled) return '请先启用 AI 聊天';
  const missing = [
    !setup.baseUrl.trim() && 'API 地址',
    !setup.model.trim() && '模型名称',
    !setup.apiKeySet && 'API key',
  ].filter(Boolean);
  if (missing.length) return `请补全 ${missing.join('、')}`;
  return petEnabled ? '' : '这只桌宠的 AI 对话已关闭';
}
