// SVG sources are authoritative. PNG/ICO files are compatibility exports.
import {copyFile,readFile,writeFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import sharp from 'sharp';

const root=new URL('../',import.meta.url);
const icon=await readFile(new URL('public/fate-icon.svg',root));
const logo=await readFile(new URL('public/logo.svg',root));
await copyFile(new URL('public/fate-icon.svg',root),new URL('src/app/icon.svg',root));
await sharp(icon).resize(512,512).png().toFile(fileURLToPath(new URL('public/fate-icon.png',root)));
await sharp(logo).resize(512,512).png().toFile(fileURLToPath(new URL('public/logo.png',root)));

// ICO stores one PNG image per size; no external converter or font required.
const sizes=[16,24,32,48,64,128,256];
const images=await Promise.all(sizes.map(size=>sharp(icon).resize(size,size).png().toBuffer()));
const directory=Buffer.alloc(6+16*sizes.length);
directory.writeUInt16LE(1,2);
directory.writeUInt16LE(sizes.length,4);
let offset=directory.length;
for(let i=0;i<sizes.length;i++){
  const entry=6+i*16;
  directory[entry]=directory[entry+1]=sizes[i]===256?0:sizes[i];
  directory.writeUInt16LE(1,entry+4);
  directory.writeUInt16LE(32,entry+6);
  directory.writeUInt32LE(images[i].length,entry+8);
  directory.writeUInt32LE(offset,entry+12);
  offset+=images[i].length;
}
await writeFile(new URL('src/app/favicon.ico',root),Buffer.concat([directory,...images]));
