import assert from 'node:assert/strict';
import test from 'node:test';
import {validateToolArguments} from '@earendil-works/pi-ai/utils/validation';
import type {Database} from '../db/index.js';
import {runContext} from './context.js';
import {reportFindingTool} from './findings.js';

const brief={vulnclass:'权限校验',severity:'low',summary:'用户可以读取其他用户的记录。',evidence:'隔离样例中的记录归属不匹配',
  remediation:['读取记录前检查当前用户是否有权访问该记录。']};

test('首次登记公开必填修复建议，证据补正仍不要求报告字段',()=>{
  for(const role of ['worker','mainagent','pentest'] as const){
    const tool=reportFindingTool(runContext({} as Database,1,1,role));
    const validate=(arguments_:Record<string,unknown>)=>validateToolArguments(tool,{type:'toolCall',id:'fixture',name:tool.name,arguments:arguments_});
    assert.doesNotThrow(()=>validate(brief));
    const {remediation,...missing}=brief;
    for(const input of [missing,{...brief,remediation:[]},{...brief,remediation:[' ']}])assert.throws(()=>validate(input));
    assert.doesNotThrow(()=>validate({finding_id:1,evidence_version:1,evidence:'新增保存的原始证据'}));
    assert.throws(()=>validate({finding_id:1,evidence_version:1,remediation}));
  }
});

test('宿主在任何写入前拒绝缺失、空白或占位的简要报告建议',async()=>{
  // No database is supplied: invalid briefs must be rejected before storage is touched.
  const tool=reportFindingTool(runContext({} as Database,1,1,'worker'));
  for(const remediation of [undefined,[],[' '],['待补充']]){
    const result=await tool.execute('invalid-brief',{...brief,severity:'low',remediation},undefined,undefined,{} as never);
    assert.equal(result.isError,true);
    assert.match(JSON.stringify(result.content),/remediation/);
  }
});
