import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { SessionManager } from '@earendil-works/pi-coding-agent';

test('Pi SDK persists and reopens a conversation under a Unicode path with spaces', async t => {
  const root = await mkdtemp(join(tmpdir(), 'fate Pi 会话 '));
  t.after(() => rm(root, { recursive: true, force: true }));
  const cwd = join(root, '工作 目录');
  await mkdir(cwd);

  const session = SessionManager.create(cwd, join(root, '会话 记录'));
  const first = session.appendMessage({ role: 'user', content: '会话第一条消息', timestamp: 1 });
  const file = session.getSessionFile();
  assert.ok(file);

  const reopened = SessionManager.open(file);
  assert.equal(reopened.getSessionId(), session.getSessionId());
  assert.equal(reopened.getLeafId(), first);
  const second = reopened.appendMessage({ role: 'user', content: '重新打开后继续保存', timestamp: 2 });

  const messages = SessionManager.open(file).getEntries().filter(entry => entry.type === 'message');
  assert.deepEqual(messages.map(entry => entry.id), [first, second]);
  assert.deepEqual(messages.map(entry => entry.message.content), ['会话第一条消息', '重新打开后继续保存']);
});
