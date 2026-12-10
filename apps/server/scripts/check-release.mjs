import {readFileSync} from 'node:fs';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
const {validateRelease}=await import(pathToFileURL(path.resolve(process.env.FATE_BUILD_DIR??process.env.SERIES_BUILD_DIR??'dist','release-info.js')).href);
const json=url=>JSON.parse(readFileSync(new URL(url,import.meta.url),'utf8'));
const release=validateRelease(readFileSync(new URL('../../../CHANGELOG.md',import.meta.url),'utf8'),
  json('../package.json').version,json('../../../web/package.json').version);
const lock=json('../../../web/package-lock.json');
if(lock.version!==release.version||lock.packages[''].version!==release.version)throw new Error('请同步前端锁文件中的项目版本');
console.log(`[release] Fate v${release.version}：版本与更新日志校验通过`);
