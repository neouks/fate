// 把非 TS 资产（schema SQL）从 src 拷进 dist，保证编译产物可独立运行。
import { copyFileSync, existsSync, mkdirSync, readdirSync } from "node:fs";
import path from "node:path";

copyFileSync(new URL('../../../CHANGELOG.md',import.meta.url),path.resolve(process.env.FATE_BUILD_DIR ?? process.env.SERIES_BUILD_DIR ?? 'dist','CHANGELOG.md'));

// Node 22.19's native cpSync crashes on Windows paths containing Unicode.
// These assets are regular first-party files; copy them with explicit paths.
function copyDirectory(source,destination){
  mkdirSync(destination,{recursive:true});
  for(const entry of readdirSync(source,{withFileTypes:true})){
    const from=path.join(source,entry.name),to=path.join(destination,entry.name);
    if(entry.isDirectory())copyDirectory(from,to);
    else if(entry.isFile())copyFileSync(from,to);
    else throw new Error(`构建资源必须是普通文件：${from}`);
  }
}

const src = path.resolve("src/db/sql");
const dest = path.resolve(process.env.FATE_BUILD_DIR ?? process.env.SERIES_BUILD_DIR ?? "dist", "db/sql");
if (existsSync(src)) {
  copyDirectory(src, dest);
  console.log(`[copy-assets] ${src} -> ${dest}`);
} else {
  console.warn(`[copy-assets] 缺少 ${src}，跳过`);
}
copyFileSync(path.resolve('src/pi/mcp-fetch-proxy.mjs'),path.resolve(process.env.FATE_BUILD_DIR ?? process.env.SERIES_BUILD_DIR ?? 'dist','pi/mcp-fetch-proxy.mjs'));

copyFileSync(path.resolve('src/search/web-access-worker.mjs'),path.resolve(process.env.FATE_BUILD_DIR ?? process.env.SERIES_BUILD_DIR ?? 'dist','search/web-access-worker.mjs'));
