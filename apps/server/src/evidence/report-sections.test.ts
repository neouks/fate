import assert from 'node:assert/strict';
import test from 'node:test';
import {assembleReport} from './reproduction.js';
import {reportSections,reportSectionIssues} from './report-sections.js';

const brief = {
  description: '未授权用户可读取订单详情。',
  impact: ['可查看其他用户的订单。'],
  remediation: ['在订单详情接口按当前用户校验订单归属。'],
  discovery: {},
};

test('新的结构化报告拒绝空建议和占位内容，历史报告仍可读取', () => {
  const legacy = {...brief,remediation: []};
  for (const reporter of [true, false]) {
    assert.throws(() => reportSections(legacy,reporter), /至少需要一条修复建议/);
    for (const remediation of [['   '], ['待补充']]) {
      assert.throws(() => reportSections({...brief,remediation},reporter), /remediation\[0\]/);
    }
  }
  assert.deepEqual(reportSectionIssues(legacy),[]);
});

test('精简报告正文输出修复建议', () => {
  const markdown=assembleReport({name:'订单越权访问',summary:brief.description,
    report_sections:reportSections(brief,true),evidence_version:1,report_evidence_version:1});
  assert.match(markdown,/## 修复建议\n- 在订单详情接口按当前用户校验订单归属。/);
  assert.doesNotMatch(markdown,/尚未整理复现过程/);
});

test('报告按步骤分隔，区分预期和结论，原始文本中的反引号不截断代码块', () => {
  const step = {action:'打开 **预览**', expected:'显示标题', proves:'标题完整\n格式正确',
    request:'预览', response:'示例\n```\n正文', verified:true};
  const markdown = assembleReport({
    name:'排版检查', report_sections:brief, evidence_version:1, report_evidence_version:1,
    reproduction:{entry_point:'文档',prerequisites:['已保存'],steps:[{...step,id:'a'},{...step,id:'b',expected:'',proves:''}]}
  });
  assert.match(markdown,/### 步骤 1\n\n打开 \*\*预览\*\*/);
  assert.match(markdown,/\*\*预期结果\*\*\n\n显示标题/);
  assert.match(markdown,/> \*\*结论\*\*\n> *\n> 标题完整\n> 格式正确/);
  assert.match(markdown,/````\n示例\n```\n正文\n````\n\n---\n\n### 步骤 2/);
  assert.doesNotMatch(markdown.split('### 步骤 2')[1]!,/预期结果|结论/);
});
