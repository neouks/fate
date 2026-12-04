import assert from 'node:assert/strict';
import test from 'node:test';
import { sameNativePath } from './path-identity.js';

test('Windows path identity tolerates casing and namespaced spelling only', () => {
  assert.equal(sameNativePath('C:\\Fate\\Tasks\\1', 'c:\\fate\\tasks\\1', 'win32'), true);
  assert.equal(sameNativePath('\\\\?\\C:\\Fate\\Tasks\\1', 'c:\\fate\\tasks\\1', 'win32'), true);
  assert.equal(sameNativePath('C:\\Fate\\Tasks\\1', 'C:\\Fate\\Tasks\\2', 'win32'), false);
  assert.equal(sameNativePath('/Fate/Tasks/1', '/fate/tasks/1', 'linux'), false);
});
