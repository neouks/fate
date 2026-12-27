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
