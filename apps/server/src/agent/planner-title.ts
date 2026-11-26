/** Display-only convention, never evidence of dispatch or goal completion. */
export const PLANNER_TITLE_PROTOCOL = '调用工具时使用原生工具协议，省略旁白。最终只返回 JSON 对象 {"planning_title":"整体方向","summary":"一句话结论或阻塞原因"}。标题最多 40 字，summary 最多 160 字。以工具回执为准，不重复列出已提交的数据。';

function validTitle(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const title = value.trim();
  return title && Array.from(title).length <= 40 && !/[\x00-\x1f\x7f<>]/.test(title) ? title : null;
}

export function plannerTitle(text: string | undefined): string | null {
  if (!text) return null;
  const trimmed=text.trim(),lineEnd=trimmed.indexOf('\n');
  if (trimmed.startsWith('{')) {
    try {
      return validTitle(JSON.parse(trimmed)?.planning_title);
    } catch {
      return null;
    }
  }
  const match = /^<planning_title>([^<>\r\n]+)<\/planning_title>$/.exec(lineEnd<0?trimmed:trimmed.slice(0,lineEnd).replace(/\r$/,''));
  if (!match || trimmed.indexOf('<planning_title>',1)!==-1) return null;
  return validTitle(match[1]);
}
