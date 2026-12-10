import {readFileSync} from 'node:fs';

const semver=/^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-((?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*)(?:\.(?:0|[1-9]\d*|\d*[a-zA-Z-][0-9a-zA-Z-]*))*))?(?:\+([0-9a-zA-Z-]+(?:\.[0-9a-zA-Z-]+)*))?$/;
export function normalizeVersion(value:string):string {
  const version=value.trim().replace(/^v/,'');
  if(!semver.test(version))throw new Error(`Fate 版本号必须使用语义化版本，例如 0.9.0：${value}`);
  return version;
}
export interface ReleaseNote {version:string;date:string;body:string}
export function parseReleaseNotes(markdown:string):ReleaseNote[] {
  const releases:ReleaseNote[]=[];
  const seen=new Set<string>();
  // Unreleased remains in the source document, but is never presented as a release.
  for(const block of markdown.replaceAll('\r\n','\n').split(/^## /m).slice(1)) {
    const end=block.indexOf('\n');
    const match=block.slice(0,end).match(/^\[?v?([^\]\s]+)\]? - (\d{4}-\d{2}-\d{2})$/);
    if(!match)continue;
    const version=normalizeVersion(match[1]!);
    if(seen.has(version))throw new Error(`更新日志存在重复版本：${version}`);
    seen.add(version);
    releases.push({version,date:match[2]!,body:block.slice(end+1).trim()});
  }
  return releases;
}
export function validateRelease(markdown:string,serverVersion:string,webVersion:string) {
  const version=normalizeVersion(serverVersion);
  if(serverVersion!==version||webVersion!==version)throw new Error('前后端 package.json 必须使用相同的语义化版本');
  const release=parseReleaseNotes(markdown)[0];
  if(release?.version!==version)throw new Error(`请在 CHANGELOG.md 首条发布记录中补充 ${version} 的更新日志`);
  if(new Date(release.date).toISOString().slice(0,10)!==release.date)throw new Error('更新日志发布日期无效');
  const headings=[...release.body.matchAll(/^### (.+)$/gm)].map(match=>match[1]);
  if(headings.join(',')!=='Features,Changed,Fixed')throw new Error('更新日志必须按 Features、Changed、Fixed 顺序编写');
  for(const section of release.body.split(/^### /m).slice(1)) {
    if(!/^[-*] \S/m.test(section))throw new Error('每类更新日志至少填写一条说明；没有变化时写“本次无变更”。');
  }
  return release;
}

let history:ReleaseNote[]|undefined;
export function aboutInfo(version:string) {
  // Builds carry their own changelog, including when dist is relocated outside the checkout.
  const source=import.meta.url.endsWith('/src/release-info.ts');
  history??=parseReleaseNotes(readFileSync(new URL(source?'../../../CHANGELOG.md':'./CHANGELOG.md',import.meta.url),'utf8'));
  const current=normalizeVersion(version);
  return {name:'Fate',version:current,releaseDate:history.find(item=>item.version===current)?.date??null,releases:history};
}
