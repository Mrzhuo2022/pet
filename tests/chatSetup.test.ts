import test from 'node:test';
import assert from 'node:assert/strict';
import { chatSetupIssue } from '../src/pet/chatSetup.ts';

test('聊天入口区分全局配置、缺失字段和单宠开关', () => {
  const empty = { enabled: false, baseUrl: '', model: '', apiKeySet: false };
  assert.equal(chatSetupIssue(empty, true), '请先启用 AI 聊天');
  assert.equal(chatSetupIssue({ ...empty, enabled: true }, true), '请补全 API 地址、模型名称、API key');
  const ready = { enabled: true, baseUrl: 'http://localhost/v1', model: 'test', apiKeySet: true };
  assert.equal(chatSetupIssue(ready, false), '这只桌宠的 AI 对话已关闭');
  assert.equal(chatSetupIssue(ready, true), '');
});
