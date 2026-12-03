import {assembleReport} from './reproduction.js';
import {reportSectionIssues} from './report-sections.js';

// Bound the serialized tool page, including escaped JSON, below the domain-tool
// output limit. Raw evidence remains intact and is read with next_offset.
export const REPORTER_PAGE_CHARACTERS = 4000;

export function reporterFindingInput(finding:Record<string,unknown>,evidence:unknown):string {
  const input={...finding};
  if(finding.report_sections){
    const invalidFields=reportSectionIssues(finding.report_sections);
    if(invalidFields.length)input.report_validation={
      invalid_fields:invalidFields,
      guidance:'旧报告包含空白或测试占位内容；请依据原始 evidence 整理实际报告，并重新核对已有复现步骤。',
    };
  }
  // Only omit an exact derived copy. Legacy or manually edited reports can
  // contain unique information and must remain available to the Reporter.
  if (finding.report_sections && typeof finding.report === 'string') {
    try {
      if (finding.report === assembleReport(finding)) {
        delete input.report;
        input.report_reused_from='report_sections + reproduction + evidence';
      }
    } catch {
      // Malformed historical structure must not prevent reading the original.
    }
  }
  // Bindings (including original headers) belong to the same paged document;
  // returning them outside the page repeats them on every continuation.
  return JSON.stringify({...input,traffic_evidence:evidence});
}
