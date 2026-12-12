import assert from 'node:assert/strict';
import test from 'node:test';
import {checkForUpdates,compareVersions,latestStableReleaseTag} from './update-check.js';

const feed=`<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">
  <entry><title>Fate v0.11.1</title><link rel="alternate" href="https://github.com/neouks/fate/releases/tag/v0.11.1"/></entry>
  <entry><title>Fate v0.12.0-rc.1</title><link rel="alternate" href="https://github.com/neouks/fate/releases/tag/v0.12.0-rc.1"/></entry>
  <entry><title>v0.10.9</title><link rel="alternate" href="https://github.com/neouks/fate/releases/tag/v0.10.9"/></entry>
</feed>`;

test('compares release versions, including prereleases',()=>{
  assert.equal(compareVersions('0.11.2','v0.11.1'),1);
  assert.equal(compareVersions('0.11.1+local','v0.11.1'),0);
  assert.equal(compareVersions('0.12.0-rc.2','0.12.0-rc.10'),-1);
  assert.equal(compareVersions('0.12.0-rc.1','0.12.0'),-1);
});

test('selects the highest stable release and ignores prereleases',()=>{
  assert.equal(latestStableReleaseTag(feed),'v0.11.1');
  assert.throws(()=>latestStableReleaseTag('<feed><entry><link rel="alternate" href="https://github.com/neouks/fate/releases/tag/v0.12.0-rc.1"/></entry></feed>'),/正式版本/);
});

test('checks published tags without suggesting a downgrade',async()=>{
  const fetcher=async(url:string,init?:{method?:string})=>{
    if(url.endsWith('releases.atom'))return new Response(feed,{status:200});
    assert.equal(init?.method,'HEAD');
    assert.match(url,/fate-updater\.py$/);
    return new Response(null,{status:200});
  };
  const older=await checkForUpdates('0.10.0',fetcher);
  assert.equal(older.updateAvailable,true);
  assert.equal(older.releaseUrl,'https://github.com/neouks/fate/releases/tag/v0.11.1');
  const newer=await checkForUpdates('0.11.2',fetcher);
  assert.equal(newer.updateAvailable,false);
  assert.equal(newer.currentAhead,true);
});

test('does not offer a tag before its release asset is available',async()=>{
  await assert.rejects(checkForUpdates('0.10.0',async(url:string)=>
    url.endsWith('releases.atom')?new Response(feed,{status:200}):new Response(null,{status:404})),
    /发布文件尚未就绪/);
});

test('reports an unavailable release feed instead of claiming the app is current',async()=>{
  await assert.rejects(checkForUpdates('0.11.2',async()=>new Response('limited',{status:429})),
    error=>error instanceof Error&&'statusCode' in error&&error.statusCode===502);
});
