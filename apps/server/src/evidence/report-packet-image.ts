import type { Database } from '../db/index.js';
import { readBlobRange } from './blobs.js';
import { packetHead } from './packets.js';
import { evidenceSnapshot } from './store.js';
import { hasHttpPacket, highlightHttp, httpHeadline, httpStatusTone, type HttpRun, type HttpTone } from './report-http.js';
import type { Reproduction, ReproStep } from './reproduction.js';

const mime = 'image/png';
const limit = 12_000;
const panelWidth = 660;
const margin = 12;
const padding = 18;
const headerY = 52;
const bodyY = 94;
const lineHeight = 22;
const maxRows = 26;
const darkColors: Record<HttpTone, string> = {
  method: '#f1c27a', target: '#e2e2e9', version: '#c5aef3', header: '#9fcafd', value: '#bad49c',
  number: '#f1c27a', literal: '#c5aef3', success: '#a8dba8', redirect: '#a8c4ff', error: '#ffacaa',
};

export function reportPacketImages(findingId: string, reproduction: Reproduction | null | undefined) {
  return (reproduction?.steps ?? []).flatMap((step, index) => {
    if (!step.verified || !hasHttpPacket(step.request, step.response)) return [];
    const image = {
      id: `packet-${findingId}-${index + 1}`, step_id: step.id, caption: '', mime, position: index, generated: true as const,
    };
    return [{ image, step }];
  });
}

async function screenshotPackets(db: Database, taskId: number, step: ReproStep) {
  if (!step.traffic_id) return { request: step.request.slice(0, limit), response: step.response.slice(0, limit) };
  // Use contiguous saved bytes, so report excerpts and their markers never become part of the screenshot.
  const snap = await evidenceSnapshot(db, step.traffic_id, taskId);
  async function readSide(head: unknown, hash: unknown) {
    if (!head) return '';
    const prefix = packetHead(String(head)).slice(0, limit);
    if (prefix.length === limit || !hash) return prefix;
    const { bytes, total } = await readBlobRange(db, String(hash), 0, limit - prefix.length);
    if (bytes.includes(0)) return prefix;
    try {
      return prefix + new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes, { stream: bytes.length < total });
    } catch {
      return prefix;
    }
  }
  const [request, response] = await Promise.all([
    readSide(snap.req_head, snap.req_hash), readSide(snap.resp_head, snap.resp_hash),
  ]);
  return { request, response };
}

const xml = (value: string) => value
  .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '\ufffd')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');

function columns(char: string) {
  return /^[\x20-\x7e]$/.test(char) ? 1 : 2;
}

function rowsFor(packet: string) {
  const rows: Array<{ number?: number; runs: HttpRun[] }> = [];
  for (const [index, line] of highlightHttp(packet.replaceAll('\t', '    ')).entries()) {
    let row: (typeof rows)[number] = { number: index + 1, runs: [] };
    rows.push(row);
    let used = 0;
    for (const run of line) {
      for (const char of run.text) {
        const advance = columns(char);
        if (used + advance > 62) {
          if (rows.length >= maxRows) return rows;
          row = { runs: [] };
          rows.push(row);
          used = 0;
        }
        const last = row.runs.at(-1);
        if (last?.tone === run.tone && last) last.text += char;
        else row.runs.push({ text: char, tone: run.tone });
        used += advance;
      }
    }
    if (rows.length >= maxRows) break;
  }
  return rows;
}

function packetSvg(request: string, response: string) {
  const width = panelWidth * 2 + margin * 3;
  const panes = [{ title: 'Request', rows: rowsFor(request) }, { title: 'Response', rows: rowsFor(response) }];
  const bodyHeight = Math.max(7, ...panes.map(pane => pane.rows.length)) * lineHeight + padding * 2;
  const height = bodyY + bodyHeight + margin;
  const font = 'Menlo,Consolas,DejaVu Sans Mono,Noto Sans CJK SC,monospace';
  const text = (x: number, y: number, value: string, color = '#e2e2e9', size = 15) =>
    `<text x="${x}" y="${y}" fill="${color}" font-size="${size}">${xml(value)}</text>`;
  const pill = (label: string, x: number, y: number, color: string) => {
    const w = Array.from(label).reduce((n, char) => n + columns(char), 0) * 9 + 20;
    return { width: w, svg: `<rect x="${x}" y="${y-17}" width="${w}" height="24" rx="6" fill="#333344"/>` + text(x + 10, y, label, color, 13) };
  };
  const headline = httpHeadline(request, response);
  const startX = margin + padding;
  const summary: string[] = [];
  if (headline.method && headline.target) {
    const method = pill(headline.method.slice(0, 16), startX, 31, darkColors.method);
    summary.push(method.svg, text(startX + method.width + 14, 31, Array.from(headline.target).slice(0, 85).join('')));
  }
  if (headline.status && headline.statusLabel) {
    const label = headline.statusLabel.slice(0, 32);
    const box = pill(label, 0, 31, darkColors[httpStatusTone(headline.status)]);
    summary.push(`<g transform="translate(${width-startX-box.width},0)">${box.svg}</g>`);
  }
  const panels = panes.map((pane, index) => {
    const x = margin + index * (panelWidth + margin);
    const rows = pane.rows.map((row, i) => {
      const y = bodyY + padding + (i + 1) * lineHeight - 6;
      const label = row.number ? text(x + padding, y, String(row.number), '#a4a5b3', 13) : '';
      const runs = row.runs.map(run => `<tspan fill="${run.tone ? darkColors[run.tone] : '#e2e2e9'}">${xml(run.text)}</tspan>`).join('');
      return `${label}<text x="${x+53}" y="${y}" font-size="15" clip-path="url(#pane${index})">${runs}</text>`;
    }).join('');
    return `<clipPath id="pane${index}"><rect x="${x+53}" y="${bodyY}" width="${panelWidth-53-padding}" height="${bodyHeight}"/></clipPath>
      <rect x="${x}" y="${headerY}" width="${panelWidth}" height="${height-headerY-margin}" fill="#191a20" stroke="#373944"/>
      <rect x="${x}" y="${headerY}" width="${panelWidth}" height="${bodyY-headerY}" fill="#24252e" stroke="#373944"/>
      <path d="M ${x+41} ${bodyY} V ${height-margin}" stroke="#373944"/>
      ${text(x + padding, 79, pane.title, '#e2e2e9', 16)}
      ${pill('RAW', x + panelWidth - padding - 47, 79, darkColors.version).svg}
      ${rows}`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${height}" width="${width*2}" height="${height*2}">
    <rect width="${width}" height="${height}" fill="#15161b"/>
    <g font-family="${font}" xml:space="preserve">${summary.join('')}${panels}</g>
  </svg>`;
}

export async function renderReportPacketImage(db: Database, taskId: number, step: ReproStep) {
  const { request, response } = await screenshotPackets(db, taskId, step);
  if (!hasHttpPacket(request, response)) throw Object.assign(new Error('没有可生成截图的 HTTP 报文'), { statusCode: 404 });
  const { default: sharp } = await import('sharp');
  return sharp(Buffer.from(packetSvg(request, response))).png().toBuffer();
}
