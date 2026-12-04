import assert from 'node:assert/strict';
import test from 'node:test';
import { isWindowsFileName, sameNativePath } from './path-identity.js';

test('Windows path identity tolerates casing and namespaced spelling only', () => {
  assert.equal(sameNativePath('C:\\Fate\\Tasks\\1', 'c:\\fate\\tasks\\1', 'win32'), true);
  assert.equal(sameNativePath('\\\\?\\C:\\Fate\\Tasks\\1', 'c:\\fate\\tasks\\1', 'win32'), true);
  assert.equal(sameNativePath('C:\\Fate\\Tasks\\1', 'C:\\Fate\\Tasks\\2', 'win32'), false);
  assert.equal(sameNativePath('/Fate/Tasks/1', '/fate/tasks/1', 'linux'), false);
});

test('Windows file names reject device names, stream syntax and ambiguous suffixes', () => {
  for (const name of ['CON', 'aux.txt', 'NUL .txt', 'COM¹.json', 'LPT9', 'log.txt:alt', 'report.', 'report ', 'a?b']) {
    assert.equal(isWindowsFileName(name), false, name);
  }
  for (const name of ['report.txt', 'COM10', 'console.log', '测试 文件.md', '.gitignore']) {
    assert.equal(isWindowsFileName(name), true, name);
  }
});
