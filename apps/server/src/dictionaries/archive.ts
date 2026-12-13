import path from 'node:path';
import {crc32,deflateRawSync,gunzipSync,inflateRawSync} from 'node:zlib';
import {Parser} from 'tar';
import {isWindowsFileName} from '../path-identity.js';

export const IMPORT_LIMITS={upload:32*1024*1024,expanded:64*1024*1024,file:16*1024*1024,files:512,lines:250_000,totalLines:500_000};
export type DictionaryFile={path:string;category:string|null;name:string;lines:string[];total:number};
export const importError=(message:string)=>Object.assign(new Error(message),{statusCode:400});
/** Encode reserved characters and device names even when exporting on Linux. */
export function dictionaryExportName(name:string):string {
  const escape=(value:string)=>Array.from(Buffer.from(value)).map(byte=>'%'+byte.toString(16).padStart(2,'0')).join('');
  const encoded=name.replace(/[%<>:"/\\|?*\x00-\x1f]|^\.+|[. ]+$/g,escape);
  return isWindowsFileName(encoded)?encoded:encoded.replace(/^./u,escape);
}
function safePath(raw:string):string {
  const value=raw.replaceAll('\\','/');
  if(value.startsWith('/')||/^[a-z]:/i.test(value)||/[\0-\x1f]/.test(value)||value.split('/').includes('..'))throw importError('压缩包包含不安全路径');
  const parts=value.split('/').filter(p=>p&&p!=='.');
  if(!parts.length||value.length>1024)throw importError('文件路径无效或过长');
  return parts.join('/');
}
function decode(data:Buffer,encoding?:string):string {
  if(encoding)return new TextDecoder(encoding,{fatal:true}).decode(data);
  if(data[0]===0xff&&data[1]===0xfe)return new TextDecoder('utf-16le',{fatal:true}).decode(data);
  if(data[0]===0xfe&&data[1]===0xff)return new TextDecoder('utf-16be',{fatal:true}).decode(data);
  try{return new TextDecoder('utf-8',{fatal:true}).decode(data);}catch{return new TextDecoder('gb18030',{fatal:true}).decode(data);}
}
const textExtension=(name:string)=>['','.txt','.dic','.list','.lst','.csv','.tsv'].includes(path.posix.extname(name).toLowerCase());

/** In-memory parsing only: never extract paths or execute uploaded content. */
export class DictionaryImport {
  files:DictionaryFile[]=[];
  skipped:string[]=[];
  private bytes=0;
  private entries=0;
  private lines=0;
  private uploaded=0;
  private add(raw:string,data:Buffer){
    const file=safePath(raw);
    if(++this.entries>IMPORT_LIMITS.files)throw importError('单次最多解析 512 个文件');
    this.bytes+=data.length;
    if(this.bytes>IMPORT_LIMITS.expanded||data.length>IMPORT_LIMITS.file)throw importError('展开总大小不得超过 64 MB，单文件不得超过 16 MB');
    if(file.split('/').some(p=>p.startsWith('.' )||p==='__MACOSX')||!textExtension(file)){this.skipped.push(file);return;}
    const parts=file.split('/');
    const leaf=parts.pop()!;
    const name=path.posix.parse(leaf).name.trim();
    const category=parts.pop()?.trim()||null;
    if(!name||name.length>120||(category&&category.length>80))throw importError(`${file}：名称最多 120 字符，分类最多 80 字符`);
    let content:string;
    try{content=decode(data);}catch{throw importError(`${file}：无法识别文本编码，请转换为 UTF-8`);}
    const lines=content.replace(/^\uFEFF/,'').split(/\r\n|\r|\n/).filter(Boolean);
    if(lines.some(line=>line.length>2048||/[\0-\x08\x0b\x0c\x0e-\x1f]/.test(line)))throw importError(`${file}：包含二进制内容或超过 2048 字符的行`);
    this.lines+=lines.length;
    if(lines.length>IMPORT_LIMITS.lines||this.lines>IMPORT_LIMITS.totalLines)throw importError('单文件最多 25 万行，单批次最多 50 万行');
    this.files.push({path:file,category,name,lines:[...new Set(lines)],total:lines.length});
  }
  async addUpload(filename:string,data:Buffer){
    this.uploaded+=data.length;
    if(this.uploaded>IMPORT_LIMITS.upload)throw importError('单批次上传不得超过 32 MB');
    const file=safePath(filename),lower=file.toLowerCase();
    try {
      if(lower.endsWith('.zip'))this.zip(data);
      else if(/\.(tar|tar\.gz|tgz)$/.test(lower))await this.tar(lower.endsWith('.tar')?data:gunzipSync(data,{maxOutputLength:IMPORT_LIMITS.expanded}));
      else if(lower.endsWith('.gz'))this.add(file.slice(0,-3),gunzipSync(data,{maxOutputLength:IMPORT_LIMITS.file}));
      else if(textExtension(file)||file.includes('/'))this.add(file,data);
      else throw importError('支持 TXT、DIC、LIST、LST、CSV、TSV、ZIP、TAR、TAR.GZ、TGZ 和 GZ');
    } catch(error){
      if((error as {statusCode?:number}).statusCode)throw error;
      throw importError(`${file}：压缩包损坏、超出大小限制或编码不受支持`);
    }
  }
  private zip(data:Buffer){
    let end=-1;
    for(let i=data.length-22;i>=Math.max(0,data.length-65557);i--){
      if(data.readUInt32LE(i)===0x06054b50&&i+22+data.readUInt16LE(i+20)===data.length){end=i;break;}
    }
    if(end<0)throw importError('ZIP 目录不完整');
    const count=data.readUInt16LE(end+10),size=data.readUInt32LE(end+12);
    let cursor=data.readUInt32LE(end+16);
    const central=cursor;
    if(data.readUInt32LE(end+4)!==0||count!==data.readUInt16LE(end+8)||count===65535||cursor+size!==end)throw importError('不支持分卷或 ZIP64 压缩包');
    if(count>IMPORT_LIMITS.files*2)throw importError('ZIP 文件数量超出限制');
    for(let i=0;i<count;i++){
      if(cursor+46>end||data.readUInt32LE(cursor)!==0x02014b50)throw importError('ZIP 文件目录损坏');
      const flags=data.readUInt16LE(cursor+8),method=data.readUInt16LE(cursor+10),crc=data.readUInt32LE(cursor+16);
      const packed=data.readUInt32LE(cursor+20),unpacked=data.readUInt32LE(cursor+24);
      const len=data.readUInt16LE(cursor+28),extra=data.readUInt16LE(cursor+30),comment=data.readUInt16LE(cursor+32),local=data.readUInt32LE(cursor+42);
      if(cursor+46+len+extra+comment>end)throw importError('ZIP 文件名越界');
      const nameBytes=data.subarray(cursor+46,cursor+46+len);
      const name=decode(nameBytes,flags&0x800?'utf-8':undefined);
      safePath(name);
      const mode=data.readUInt32LE(cursor+38)>>>16;
      if((mode&0xf000)===0xa000)throw importError('不支持符号链接');
      if(flags&1||![0,8].includes(method))throw importError('ZIP 加密或压缩方式不受支持，请使用普通 ZIP');
      if(unpacked>IMPORT_LIMITS.file||this.bytes+unpacked>IMPORT_LIMITS.expanded)throw importError('ZIP 展开大小超出限制');
      if(local+30>central||data.readUInt32LE(local)!==0x04034b50)throw importError('ZIP 文件头损坏');
      const start=local+30+data.readUInt16LE(local+26)+data.readUInt16LE(local+28);
      if(start+packed>central||!data.subarray(local+30,local+30+data.readUInt16LE(local+26)).equals(nameBytes)||data.readUInt16LE(local+8)!==method||data.readUInt16LE(local+6)!==flags)throw importError('ZIP 文件头与目录不一致');
      const raw=data.subarray(start,start+packed);
      const content=method===8?inflateRawSync(raw,{maxOutputLength:IMPORT_LIMITS.file}):raw;
      if(content.length!==unpacked||crc32(content)!==crc)throw importError('ZIP 文件校验失败');
      if(!name.endsWith('/'))this.add(name,content);
      cursor+=46+len+extra+comment;
    }
    if(cursor!==end)throw importError('ZIP 目录长度不一致');
  }
  private async tar(data:Buffer){
    if(data.length>IMPORT_LIMITS.expanded)throw importError('TAR 展开大小超出限制');
    await new Promise<void>((resolve,reject)=>{
      let entries=0;
      const parser=new Parser({strict:true,maxMetaEntrySize:4096,onReadEntry:entry=>{
        try {
          if(++entries>IMPORT_LIMITS.files*2)throw importError('TAR 文件数量超出限制');
          if(entry.type==='Directory'&&/^([.]\/?)+$/.test(entry.path)){entry.resume();return;}
          safePath(entry.path);
          if(entry.type==='Directory'){entry.resume();return;}
          if(!['File','OldFile'].includes(entry.type))throw importError('TAR 只支持普通文件和目录');
          if(entry.size>IMPORT_LIMITS.file||this.bytes+entry.size>IMPORT_LIMITS.expanded)throw importError('TAR 展开大小超出限制');
          const chunks:Buffer[]=[];
          entry.on('data',chunk=>chunks.push(Buffer.from(chunk)));
          entry.on('end',()=>{try{this.add(entry.path,Buffer.concat(chunks));}catch(error){parser.abort(error as Error);}});
          entry.resume();
        }catch(error){parser.abort(error as Error);}
      }});
      parser.on('error',reject);parser.on('end',resolve);parser.end(data);
    });
  }
}

/** Standard UTF-8 ZIP (store/deflate), portable across Windows and macOS. */
export function dictionaryZip(files:{path:string;data:Buffer}[]):Buffer {
  const local:Buffer[]=[],central:Buffer[]=[];
  let offset=0,total=0;
  if(files.length>IMPORT_LIMITS.files)throw importError('单次最多导出 512 个字典，请按分类导出');
  for(const file of files){
    const name=Buffer.from(safePath(file.path));
    total+=file.data.length;
    if(total>IMPORT_LIMITS.expanded||file.data.length>IMPORT_LIMITS.file)throw importError('批量导出超过大小限制，请分分类或单独导出');
    const body=deflateRawSync(file.data),crc=crc32(file.data);
    const header=Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);header.writeUInt16LE(20,4);header.writeUInt16LE(0x800,6);header.writeUInt16LE(8,8);
    header.writeUInt16LE(33,12);header.writeUInt32LE(crc,14);header.writeUInt32LE(body.length,18);header.writeUInt32LE(file.data.length,22);header.writeUInt16LE(name.length,26);
    const directory=Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);directory.writeUInt16LE(20,4);header.copy(directory,6,4,30);directory.writeUInt32LE(offset,42);
    local.push(header,name,body);central.push(directory,name);offset+=header.length+name.length+body.length;
  }
  const directory=Buffer.concat(central),end=Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);end.writeUInt16LE(files.length,8);end.writeUInt16LE(files.length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
  return Buffer.concat([...local,directory,end]);
}
