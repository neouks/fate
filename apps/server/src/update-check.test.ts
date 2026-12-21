import assert from 'node:assert/strict';
import test from 'node:test';
import {checkForUpdates} from './update-check.js';

test('update check requires a published release and verifies asset availability',async()=>{
  const platform=process.platform==='win32'?'windows':process.platform;
  const arch=process.arch==='x64'?'amd64':process.arch;
  const bundle=`${platform}_${arch}.zip`;
  const assets=['fate-updater.py',bundle,bundle+'.sha256'].map(name=>({name}));
  let release={tag_name:'v1.2.3',draft:false,prerelease:false,assets};
  const fetcher=async(url:string)=>{
    assert.equal(url,'https://api.github.com/repos/neouks/fate/releases/latest');
    return {ok:true,text:async()=>JSON.stringify(release)};
  };
  assert.equal((await checkForUpdates('1.2.2','',fetcher)).latestVersion,'1.2.3');
  release={...release,assets:[{name:bundle}]};
  await assert.rejects(checkForUpdates('1.2.2','',fetcher),/交付包或 SHA-256 校验文件尚未就绪/);
  assert.equal((await checkForUpdates('1.2.3','',fetcher)).updateAvailable,false);
  release={...release,prerelease:true};
  await assert.rejects(checkForUpdates('1.2.2','',fetcher),/无法从 GitHub 获取正式发布/);
});
