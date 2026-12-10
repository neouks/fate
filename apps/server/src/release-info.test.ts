import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import test from 'node:test';
import {normalizeVersion,parseReleaseNotes,validateRelease,aboutInfo} from './release-info.js';

const notes=`# 更新日志
## Unreleased
- 尚未发布的变更。
## 0.9.0 - 2026-12-10
### Features
- 新增关于。
### Changed
- 统一版本。
### Fixed
- 修复构建。
## 0.8.0 - 2026-11-19
- 保留历史原文。
`;
test('keeps released history and markdown while excluding unreleased notes',()=>{
  const parsed=parseReleaseNotes(notes.replaceAll('\n','\r\n'));
  assert.deepEqual(parsed.map(item=>item.version),['0.9.0','0.8.0']);
  assert.equal(parsed[1]?.body,'- 保留历史原文。');
  assert.throws(()=>parseReleaseNotes(notes+'\n## 0.9.0 - 2026-12-10\n- duplicate'),/重复版本/);
});
test('release validation catches drift, missing notes and incorrect categories',()=>{
  assert.equal(validateRelease(notes,'0.9.0','0.9.0').version,'0.9.0');
  assert.throws(()=>validateRelease(notes,'0.9.0','2.2.0'),/相同/);
  assert.throws(()=>validateRelease(notes,'0.9.1','0.9.1'),/补充/);
  assert.throws(()=>validateRelease(notes.replace('### Fixed','### Fixes'),'0.9.0','0.9.0'),/Features、Changed、Fixed/);
  assert.throws(()=>validateRelease(notes.replace('- 新增关于。',''),'0.9.0','0.9.0'),/每类/);
});
test('normalizes SemVer and reports the running version rather than the newest log entry',()=>{
  assert.equal(normalizeVersion('v0.9.0-rc.1+build.7'),'0.9.0-rc.1+build.7');
  for(const invalid of ['latest','0.9','01.2.3','1.2.3-01'])assert.throws(()=>normalizeVersion(invalid));
  const info=aboutInfo('v0.8.0');
  assert.equal(info.version,'0.8.0');
  assert.equal(info.releaseDate,'2026-11-19');
  const currentVersion=JSON.parse(readFileSync(new URL('../package.json',import.meta.url),'utf8')).version;
  assert.equal(info.releases[0]?.version,currentVersion);
  assert.notEqual(info.version,info.releases[0]?.version);
});
