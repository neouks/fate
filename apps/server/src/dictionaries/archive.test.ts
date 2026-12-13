import assert from 'node:assert/strict';
import test from 'node:test';
import {gzipSync} from 'node:zlib';
import {Header} from 'tar';
import {DictionaryImport,dictionaryZip,dictionaryExportName} from './archive.js';
import {isWindowsFileName} from '../path-identity.js';

test('dictionary exports can be extracted on Windows, including reserved device names',()=>{
  const names=['CON','con.txt','PRN','NUL','COM1','LPT²','CONIN$','CON .json','a/b','a\\b','a?b','a%b','中文字典','trailing.','trailing '];
  const encoded=names.map(dictionaryExportName);
  assert.equal(new Set(encoded).size,names.length);
  for(const name of encoded){assert.ok(isWindowsFileName(name),name);assert.ok(isWindowsFileName(name+'.txt'),name);}
  assert.equal(dictionaryExportName('中文字典'),'中文字典');
});

test('ZIP roundtrip preserves categories, Chinese names, whitespace and duplicates',async()=>{
  const batch=new DictionaryImport();
  await batch.addUpload('fixture.zip',dictionaryZip([
    {path:'账号/用户.txt',data:Buffer.from('\uFEFFadmin\r\n 用户 \r\nadmin\r\n')},
    {path:'另一分类/用户.txt',data:Buffer.from('guest')},
    {path:'root.txt',data:Buffer.alloc(0)},
    {path:'__MACOSX/._users.txt',data:Buffer.from('ignored')},
    {path:'image.png',data:Buffer.from('ignored')},
  ]));
  assert.deepEqual(batch.files.map(f=>[f.category,f.name,f.lines,f.total]),[['账号','用户',['admin',' 用户 '],3],['另一分类','用户',['guest'],1],[null,'root',[],0]]);
  assert.equal(batch.skipped.length,2);
});
test('folder uploads and GZ decode text with explicit bounds',async()=>{
  const batch=new DictionaryImport();
  await batch.addUpload('root/服务/ports.lst',Buffer.from('80\n443\n'));
  await batch.addUpload('names.txt.gz',gzipSync(Buffer.from('alice\nbob')));
  await batch.addUpload('unicode.txt',Buffer.concat([Buffer.from([255,254]),Buffer.from('中文\n','utf16le')]));
  assert.equal(batch.files[0]?.category,'服务');assert.deepEqual(batch.files[1]?.lines,['alice','bob']);assert.deepEqual(batch.files[2]?.lines,['中文']);
  await assert.rejects(batch.addUpload('../escape.txt',Buffer.from('a')),/路径/);
  await assert.rejects(batch.addUpload('binary.txt',Buffer.from([0,1,2])),/二进制/);
  await assert.rejects(batch.addUpload('long.txt',Buffer.from('a'.repeat(2049))),/2048/);
  await assert.rejects(batch.addUpload('archive.rar',Buffer.from('')),/支持/);
});
test('ZIP rejects corruption, symlinks, encrypted entries and traversal',async()=>{
  const original=dictionaryZip([{path:'cat/a.txt',data:Buffer.from('hello')}]);
  const run=(data:Buffer)=>new DictionaryImport().addUpload('test.zip',data);
  const corrupt=Buffer.from(original);corrupt[31]=corrupt[31]!^1;await assert.rejects(run(corrupt),/不一致/);
  const crc=Buffer.from(original);const central=crc.indexOf(Buffer.from([0x50,0x4b,1,2]));crc.writeUInt32LE(1,central+16);await assert.rejects(run(crc),/校验/);
  const encrypted=Buffer.from(original);encrypted.writeUInt16LE(1,central+8);await assert.rejects(run(encrypted),/加密/);
  const symlink=Buffer.from(original);symlink.writeUInt32LE(0xa0000000,central+38);await assert.rejects(run(symlink),/链接/);
  const traversal=Buffer.from(original);traversal.write('../aa.txt',30);traversal.write('../aa.txt',central+46);await assert.rejects(run(traversal),/路径/);
  await assert.rejects(run(original.subarray(0,-1)),/不完整/);
});
function tarFile(name:string,body:Buffer,type:'File'|'SymbolicLink'='File'){
  const header=new Header({path:name,size:body.length,mode:0o644,mtime:new Date(0),type,linkpath:type==='SymbolicLink'?'/tmp/target':undefined});
  header.encode();return Buffer.concat([header.block!,body,Buffer.alloc((512-body.length%512)%512),Buffer.alloc(1024)]);
}
test('TAR and TGZ parsing never extracts paths or follows symlinks',async()=>{
  const tar=tarFile('分类/字典.txt',Buffer.from('a\nb\n'));
  for(const [name,data] of [['test.tar',tar],['test.tgz',gzipSync(tar)]] as const){
    const batch=new DictionaryImport();await batch.addUpload(name,data);assert.equal(batch.files[0]?.category,'分类');assert.deepEqual(batch.files[0]?.lines,['a','b']);
  }
  await assert.rejects(new DictionaryImport().addUpload('link.tar',tarFile('link.txt',Buffer.alloc(0),'SymbolicLink')),/普通文件/);
  await assert.rejects(new DictionaryImport().addUpload('bad.tar',Buffer.from('broken')),/损坏/);
});
