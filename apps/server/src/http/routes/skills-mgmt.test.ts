import assert from 'node:assert/strict';
import {mkdtemp,readFile,readdir,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import test from 'node:test';
import multipart from '@fastify/multipart';
import Fastify from 'fastify';
import {reportZip} from '../../evidence/report-zip.js';
import {registerSkillMgmtRoutes} from './skills-mgmt.js';

test('Skill ZIP validates the full file tree before writing', async t=>{
  const root=await mkdtemp(join(tmpdir(),'fate skill imports '));
  const app=Fastify();
  t.after(async()=>{
    await app.close();
    await rm(root,{recursive:true,force:true});
  });
  app.decorate('skillsRoot',root);
  await app.register(multipart);
  registerSkillMgmtRoutes(app);

  const upload=(...names:string[])=>{
    const boundary='fate-test-upload';
    const archive=reportZip(['SKILL.md',...names].map(name=>({name,bytes:Buffer.from('example')})));
    return app.inject({
      method:'POST',url:'/api/skills/upload',
      headers:{'content-type':`multipart/form-data; boundary=${boundary}`},
      payload:Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="sample.zip"\r\nContent-Type: application/zip\r\n\r\n`),
        archive,
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
    });
  };

  const invalidTrees=[['notes','notes/example.txt']];
  if(process.platform==='win32')invalidTrees.push(['notes/CON.txt'],['notes/a.txt','Notes/b.txt']);
  for(const files of invalidTrees){
    const response=await upload(...files);
    assert.equal(response.statusCode,400,response.body);
    assert.deepEqual(await readdir(root),[]);
  }

  const response=await upload('notes/示例 文件.txt');
  assert.equal(response.statusCode,200,response.body);
  assert.equal(await readFile(join(root,'sample','notes','示例 文件.txt'),'utf8'),'example');
});
