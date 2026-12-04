import assert from 'node:assert/strict';
import test from 'node:test';
import { executableCommand, quoteForShell, renderToolTemplate } from './custom.js';

test('quotes dynamic command arguments for their selected shell', () => {
  assert.equal(quoteForShell("a'b", 'bash'), "'a'\\''b'");
  assert.equal(quoteForShell("a'b", 'powershell'), "'a''b'");
  assert.equal(renderToolTemplate('Get-Item {path}', { path: "C:\\Program Files\\a'b" },
    value => quoteForShell(value, 'powershell')), "Get-Item 'C:\\Program Files\\a''b'");
  assert.equal(quoteForShell('C:\\Program Files\\Fate', 'cmd'), '"C:\\Program Files\\Fate"');
  assert.equal(quoteForShell('C:\\Program Files\\', 'cmd'), '"C:\\Program Files\\\\"');
  assert.equal(executableCommand('C:\\Program Files\\Fate\\scan.exe', '-v', 'powershell'),
    "& 'C:\\Program Files\\Fate\\scan.exe' -v");
  assert.throws(() => quoteForShell('%TEMP%', 'cmd'), /无法安全引用/);
});
