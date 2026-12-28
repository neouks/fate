const requestLine = /^([A-Z][A-Z0-9-]*)(\s+)(\S+)(\s+)(HTTP\/\S+)$/;
const responseLine = /^(HTTP\/\S+)(\s+)(\d{3})(.*)$/;
const headerLine = /^([!#$%&'*+.^_`|~\w-]+:)(.*)$/;

export type HttpTone = 'method' | 'target' | 'version' | 'header' | 'value' | 'number' | 'literal' | 'success' | 'redirect' | 'error';
export interface HttpRun { text: string; tone?: HttpTone }

export const reportHttpColors: Record<HttpTone, string> = {
  method: '174990', target: '08715F', version: '665297', header: '174990', value: '08715F',
  number: '8B5118', literal: '743C8D', success: '217041', redirect: '295693', error: 'A02F3E',
};

export function firstHttpLine(text: string) {
  return (text.split('\n', 1)[0] ?? '').trimEnd();
}

export function httpHeadline(request: string, response: string) {
  const req = requestLine.exec(firstHttpLine(request));
  const res = responseLine.exec(firstHttpLine(response));
  return { method: req?.[1], target: req?.[3], status: res?.[3], statusLabel: res ? (res[3] ?? '') + (res[4] ?? '') : undefined };
}

export function hasHttpPacket(request: string, response: string) {
  const headline = httpHeadline(request, response);
  return Boolean(headline.method || headline.status);
}

export function httpStatusTone(status: string): HttpTone {
  if (status.startsWith('2')) return 'success';
  if (status.startsWith('3')) return 'redirect';
  if (/^[45]/.test(status)) return 'error';
  return 'number';
}

function bodyRuns(line: string, format: 'json' | 'markup' | 'plain'): HttpRun[] {
  if (format === 'plain') return [{ text: line }];
  const tokens = format === 'json'
    ? /("(?:[^"\\]|\\.)*(?:"|$))(\s*:)?|\b(true|false|null)\b|-?\b\d+(?:\.\d+)?(?:[eE][+-]?\d+)?\b/g
    : /<\/?[A-Za-z][^>]*>|<!--.*?-->/g;
  const runs: HttpRun[] = [];
  let end = 0;
  for (const token of line.matchAll(tokens)) {
    if (token.index > end) runs.push({ text: line.slice(end, token.index) });
    end = token.index + token[0].length;
    let tone: HttpTone = 'number';
    if (format === 'markup' || token[2]) tone = 'header';
    else if (token[1]) tone = 'value';
    else if (token[3]) tone = 'literal';
    runs.push({ text: token[0], tone });
  }
  if (end < line.length) runs.push({ text: line.slice(end) });
  return runs;
}

export function highlightHttp(text: string): HttpRun[][] {
  const lines = text.replaceAll('\r\n', '\n').split('\n');
  const separator = lines.indexOf('');
  const firstBody = separator >= 0 ? lines.slice(separator + 1).find(line => line.trim())?.trimStart() : undefined;
  const format = firstBody?.startsWith('<') ? 'markup' : /^[{\[]/.test(firstBody ?? '') ? 'json' : 'plain';
  return lines.map((line, index) => {
    if (index === 0) {
      const request = requestLine.exec(line);
      if (request) return [
        { text: request[1]!, tone: 'method' }, { text: request[2]! }, { text: request[3]!, tone: 'target' },
        { text: request[4]! }, { text: request[5]!, tone: 'version' },
      ];
      const response = responseLine.exec(line);
      if (response) return [
        { text: response[1]!, tone: 'version' }, { text: response[2]! },
        { text: response[3]!, tone: httpStatusTone(response[3]!) }, { text: response[4]! },
      ];
    }
    if (separator < 0 || index < separator) {
      const header = headerLine.exec(line);
      if (header) return [{ text: header[1]!, tone: 'header' }, { text: header[2]!, tone: 'value' }];
    }
    return separator >= 0 && index > separator ? bodyRuns(line, format) : [{ text: line }];
  });
}
