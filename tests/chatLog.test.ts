import test from 'node:test';
import assert from 'node:assert/strict';
import { parseToolLog, toolArgsSummary, toolLabel } from '../src/pet/chatLog.ts';

test('parseToolLog: 识别工具日志并提取调用', () => {
  const log = parseToolLog(
    '{"type":"tools","calls":[{"name":"play_motion","args":"{\\"action\\":\\"done\\"}","result":"已播放动作 done"}]}',
  );
  assert.ok(log);
  assert.equal(log.calls.length, 1);
  assert.equal(log.calls[0]!.name, 'play_motion');
  assert.equal(log.calls[0]!.result, '已播放动作 done');
});

test('parseToolLog: 普通消息/坏 JSON 返回 null', () => {
  assert.equal(parseToolLog('你好呀'), null);
  assert.equal(parseToolLog('{"type":"tools"'), null); // 半截 JSON
  assert.equal(parseToolLog('{"type":"other","calls":[]}'), null);
});

test('parseToolLog: 键序无关（serde_json 字母序落库形态）', () => {
  // Rust 侧 json! 宏 + BTreeMap 实际产出：calls 在前、type 在后
  const log = parseToolLog(
    '{"calls":[{"args":"{\\"action\\": \\"pat\\"}","name":"play_motion","result":"已播放动作 pat"}],"type":"tools"}',
  );
  assert.ok(log);
  assert.equal(log.calls.length, 1);
  assert.equal(log.calls[0]!.name, 'play_motion');
  assert.equal(toolArgsSummary(log.calls[0]!.name, log.calls[0]!.args), 'pat');
});

test('toolLabel / toolArgsSummary', () => {
  assert.equal(toolLabel('play_motion'), '播放动作');
  assert.equal(toolLabel('set_outfit'), '换装');
  assert.equal(toolLabel('custom_x'), 'custom_x');
  assert.equal(toolArgsSummary('play_motion', '{"action":"pat"}'), 'pat');
  assert.equal(toolArgsSummary('set_outfit', '{"index":2}'), '服装 2');
  assert.equal(toolArgsSummary('x', 'not-json'), 'not-json');
  assert.equal(toolArgsSummary('x', '{}'), '无参数');
});

test('工具面扩充：新工具的中文标签与参数摘要', () => {
  assert.equal(toolLabel('add_todo'), '新建待办');
  assert.equal(toolLabel('create_alarm'), '设置提醒');
  assert.equal(toolLabel('list_reminders'), '查看提醒');
  assert.equal(toolLabel('read_clipboard'), '读取剪贴板');
  assert.equal(toolLabel('write_clipboard'), '复制到剪贴板');
  assert.equal(toolLabel('open_url'), '打开网页');
  assert.equal(toolLabel('web_fetch'), '抓取网页');
  assert.equal(toolLabel('dispatch_task'), '派发任务');
  assert.equal(toolLabel('check_tasks'), '查询任务');
  assert.equal(toolArgsSummary('add_todo', '{"text":"买牛奶，顺便取快递"}'), '买牛奶，顺便取快递');
  assert.equal(toolArgsSummary('create_alarm', '{"kind":"once","afterMin":10,"memo":"站起来走走"}'), '稍后 10 分钟后：站起来走走');
  assert.equal(toolArgsSummary('create_alarm', '{"kind":"daily","time":"07:30","memo":"早起"}'), '每天 07:30：早起');
  assert.equal(toolArgsSummary('create_alarm', '{"kind":"once","afterMin":30,"repeat":true}'), '稍后 每 30 分钟');
  assert.equal(toolArgsSummary('dispatch_task', '{"prompt":"修复 fling 测试里超长任务名会被截断展示"}'), '修复 fling 测试里超长任务名会被截断展示');
  const urlSummary = toolArgsSummary('open_url', '{"url":"https://example.com/a/very/long/url/that/needs/truncation"}');
  assert.ok(urlSummary.startsWith('https://example.com/a/very/long/url/that') && urlSummary.endsWith('…'), urlSummary);
  assert.equal(toolArgsSummary('web_fetch', '{"url":"https://z.com"}'), 'https://z.com');
  assert.equal(toolArgsSummary('write_clipboard', '{"text":"复制的文字"}'), '复制的文字');
  assert.equal(toolArgsSummary('check_tasks', '{}'), '');
  assert.equal(toolArgsSummary('read_clipboard', '{}'), '');
  assert.equal(toolArgsSummary('list_reminders', '{}'), '');
});

test('parseToolLog: ok 字段透传（旧记录无 ok → undefined）', () => {
  const withOk = parseToolLog(
    '{"calls":[{"id":"c1","name":"web_fetch","args":"{}","result":"网页返回 404","ok":false}],"type":"tools"}',
  );
  assert.ok(withOk);
  assert.equal(withOk.calls[0]!.ok, false);
  const legacy = parseToolLog(
    '{"calls":[{"name":"play_motion","args":"{}","result":"已播放动作 click"}],"type":"tools"}',
  );
  assert.ok(legacy);
  assert.equal(legacy.calls[0]!.ok, undefined);
});
