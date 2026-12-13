import {load} from 'cheerio';
import {EnvHttpProxyAgent,ProxyAgent,Socks5ProxyAgent,fetch as undiciFetch,type Dispatcher} from 'undici';
import {normalizeVersion} from './release-info.js';

const releasesURL='https://github.com/neouks/fate/releases.atom';
const tagIndexURL='https://data.jsdelivr.com/v1/package/gh/neouks/fate';
const feedDispatcher=new EnvHttpProxyAgent();
type FeedResponse={ok:boolean;text():Promise<string>};
type Fetcher=(url:string,init?:{signal?:AbortSignal;headers?:Record<string,string>;method?:string})=>Promise<FeedResponse>;

export function compareVersions(left:string,right:string):number {
  const parts=(value:string)=>{
    const version=normalizeVersion(value).split('+',1)[0]!;
    const separator=version.indexOf('-');
    return {
      numbers:(separator<0?version:version.slice(0,separator)).split('.').map(BigInt),
      prerelease:separator<0?[]:version.slice(separator+1).split('.'),
    };
  };
  const a=parts(left),b=parts(right);
  for(let i=0;i<3;i++){
    if(a.numbers[i]!<b.numbers[i]!)return -1;
    if(a.numbers[i]!>b.numbers[i]!)return 1;
  }
  if(!a.prerelease.length||!b.prerelease.length)
    return a.prerelease.length===b.prerelease.length?0:a.prerelease.length?-1:1;
  for(let i=0;i<Math.max(a.prerelease.length,b.prerelease.length);i++){
    const leftID=a.prerelease[i],rightID=b.prerelease[i];
    if(leftID===undefined||rightID===undefined)return leftID===undefined?-1:1;
    if(leftID===rightID)continue;
    const leftNumeric=/^\d+$/.test(leftID),rightNumeric=/^\d+$/.test(rightID);
    if(leftNumeric&&rightNumeric)return BigInt(leftID)<BigInt(rightID)?-1:1;
    if(leftNumeric!==rightNumeric)return leftNumeric?-1:1;
    return leftID<rightID?-1:1;
  }
  return 0;
}

export function latestStableReleaseTag(feed:string):string {
  const $=load(feed,{xmlMode:true});
  const tags=$('entry').toArray().flatMap(entry=>{
    const href=$(entry).find('link[rel="alternate"]').attr('href');
    if(!href)return [];
    let url:URL;
    try {url=new URL(href);}catch{return [];}
    if(url.origin!=='https://github.com')return [];
    const match=url.pathname.match(/^\/neouks\/fate\/releases\/tag\/(v[^/]+)$/);
    if(!match)return [];
    let tag:string;
    try {tag=decodeURIComponent(match[1]!);}catch{return [];}
    try {
      if(normalizeVersion(tag).split('+',1)[0]!.includes('-'))return [];
    }catch{return [];}
    return [tag];
  });
  if(!tags.length)throw new Error('发布源尚无可用的正式版本');
  return tags.reduce((latest,tag)=>compareVersions(tag,latest)>0?tag:latest);
}

export function latestStableTagFromIndex(index:string):string {
  const versions=(JSON.parse(index) as {versions?:unknown}).versions;
  if(!Array.isArray(versions))throw new Error('版本索引格式无效');
  const tags=versions.flatMap((value:unknown)=>{
    if(typeof value!=='string')return [];
    try {
      const version=normalizeVersion(value);
      return version.includes('-')?[]:[`v${version}`];
    }catch{return [];}
  });
  if(!tags.length)throw new Error('版本索引尚无正式版本');
  return tags.reduce((latest,tag)=>compareVersions(tag,latest)>0?tag:latest);
}

function configuredDispatcher(proxy:string):Dispatcher {
  return proxy.startsWith('socks5:')||proxy.startsWith('socks5h:')
    ?new Socks5ProxyAgent(proxy.replace(/^socks5h:/,'socks5:'))
    :new ProxyAgent(proxy);
}

export async function checkForUpdates(currentVersion:string,proxy='',fetcher?:Fetcher) {
  const dispatcher=!fetcher&&proxy?configuredDispatcher(proxy):undefined;
  const request=fetcher??((url,init)=>undiciFetch(url,{...init,dispatcher:dispatcher??feedDispatcher}));
  try {
    let tag:string|undefined;
    let fromReleaseFeed=false;
    try {
      const response=await request(releasesURL,{signal:AbortSignal.timeout(10000),headers:{Accept:'application/atom+xml'}});
      if(response.ok){tag=latestStableReleaseTag(await response.text());fromReleaseFeed=true;}
    }catch { /* The tag index remains available when GitHub is unreachable. */ }
    if(!tag){
      try {
        const response=await request(tagIndexURL,{signal:AbortSignal.timeout(10000),headers:{Accept:'application/json'}});
        if(!response.ok)throw new Error('version index unavailable');
        tag=latestStableTagFromIndex(await response.text());
      }catch {
        throw Object.assign(new Error('无法连接版本发布源，请检查网络或代理设置后重试。'),{statusCode:502});
      }
    }
    const latestVersion=normalizeVersion(tag);
    const comparison=compareVersions(latestVersion,currentVersion);
    if(fromReleaseFeed&&comparison>0){
      try {
        const asset=await request(`https://github.com/neouks/fate/releases/download/${encodeURIComponent(tag)}/fate-updater.py`,
          {method:'HEAD',signal:AbortSignal.timeout(10000)});
        if(!asset.ok)throw new Error('release asset unavailable');
      }catch {
        throw Object.assign(new Error('最新版本的发布文件尚未就绪，请稍后重试。'),{statusCode:502});
      }
    }
    return {
      currentVersion:normalizeVersion(currentVersion),latestVersion,
      updateAvailable:comparison>0,currentAhead:comparison<0,
      releaseUrl:`https://github.com/neouks/fate/releases/tag/${encodeURIComponent(tag)}`,
    };
  }finally{await dispatcher?.close();}
}
