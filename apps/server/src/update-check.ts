import {EnvHttpProxyAgent,ProxyAgent,Socks5ProxyAgent,fetch as undiciFetch,type Dispatcher} from 'undici';
import {normalizeVersion} from './release-info.js';

const releasesURL='https://api.github.com/repos/neouks/fate/releases/latest';
const releaseDispatcher=new EnvHttpProxyAgent();
type ReleaseResponse={ok:boolean;text():Promise<string>};
type Fetcher=(url:string,init?:{signal?:AbortSignal;headers?:Record<string,string>})=>Promise<ReleaseResponse>;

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

function officialRelease(body:string) {
  const release=JSON.parse(body) as {tag_name?:unknown;draft?:unknown;prerelease?:unknown;assets?:unknown};
  if(release.draft!==false||release.prerelease!==false||typeof release.tag_name!=='string'||
    !/^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/.test(release.tag_name)){
    throw new Error('发布源尚无可用的正式版本');
  }
  const assets=new Set(Array.isArray(release.assets)?release.assets.flatMap((asset:unknown)=>{
    const name=asset&&typeof asset==='object'&&'name' in asset?asset.name:undefined;
    return typeof name==='string'?[name]:[];
  }):[]);
  return {tag:`v${normalizeVersion(release.tag_name)}`,assets};
}

function platformAssets() {
  const platform=process.platform==='win32'?'windows':process.platform;
  const arch=process.arch==='x64'?'amd64':process.arch;
  if(!['windows','darwin','linux'].includes(platform)||!['amd64','arm64'].includes(arch))return [];
  const modern=`${platform}_${arch}.zip`;
  const legacy=`fate-source-${process.platform}-${process.arch}.zip`;
  return [modern,legacy];
}

function configuredDispatcher(proxy:string):Dispatcher {
  return proxy.startsWith('socks5:')||proxy.startsWith('socks5h:')
    ?new Socks5ProxyAgent(proxy.replace(/^socks5h:/,'socks5:'))
    :new ProxyAgent(proxy);
}

export async function checkForUpdates(currentVersion:string,proxy='',fetcher?:Fetcher) {
  const dispatcher=!fetcher&&proxy?configuredDispatcher(proxy):undefined;
  const request=fetcher??((url,init)=>undiciFetch(url,{...init,dispatcher:dispatcher??releaseDispatcher}));
  try {
    let release:ReturnType<typeof officialRelease>;
    try {
      const response=await request(releasesURL,{signal:AbortSignal.timeout(10000),
        headers:{Accept:'application/vnd.github+json'}});
      if(!response.ok)throw new Error('release unavailable');
      release=officialRelease(await response.text());
    }catch {
      throw Object.assign(new Error('无法从 GitHub 获取正式发布，请检查网络或代理后重试。'),{statusCode:502});
    }
    const {tag,assets}=release;
    const latestVersion=normalizeVersion(tag);
    const comparison=compareVersions(latestVersion,currentVersion);
    const bundles=platformAssets();
    if(comparison>0&&(!assets.has('fate-updater.py')||
      (bundles.length&&!bundles.some(name=>assets.has(name)&&assets.has(name+'.sha256'))))){
      throw Object.assign(new Error('最新版本的交付包或 SHA-256 校验文件尚未就绪，请稍后重试。'),{statusCode:502});
    }
    return {
      currentVersion:normalizeVersion(currentVersion),latestVersion,
      updateAvailable:comparison>0,currentAhead:comparison<0,
      releaseUrl:`https://github.com/neouks/fate/releases/tag/${encodeURIComponent(tag)}`,
    };
  }finally{await dispatcher?.close();}
}
