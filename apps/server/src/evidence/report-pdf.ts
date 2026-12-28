import PdfPrinter from 'pdfmake';
import type { Content, ContentText, CustomTableLayout, TDocumentDefinitions } from 'pdfmake/interfaces.js';
import { reportColors, reportFont, reportImageSize, type ReportBlock, type ReportRun } from './report-document.js';
import { highlightHttp, reportHttpColors } from './report-http.js';

const hex = (color: string) => '#' + color;
const pageWidth = 595.28;
const pageMargin = 45;
const contentWidth = pageWidth - pageMargin * 2;
const codeFontSize = 8.5;

function packetTextRuns(text: string, width: number, monospace: boolean, http: boolean): ContentText[] {
  const lineWidth = width - 20; // Matches the two code-cell paddings.
  const value = text.replaceAll('\t', '    ');
  const lines = http ? highlightHttp(value) : value.split('\n').map(text => [{ text, tone: undefined }]);
  const output: ContentText[] = [];
  for (const [index,line] of lines.entries()) {
    if (index > 0) output.push({ text: '\n' });
    let used = 0;
    for (const run of line) {
      let result = '';
      for (const char of run.text) {
        // Courier glyphs are fixed-width. Use conservative widths for CJK and other non-ASCII code.
        const estimate = monospace ? 0.6 * codeFontSize : codeFontSize * (/^[\x20-\x7e]$/.test(char) ? 0.72 : 1.25);
        if (used && used + estimate > lineWidth) {
          result += '\n';
          used = 0;
        }
        result += char;
        used += estimate;
      }
      if (result) output.push({ text: result, color: run.tone ? hex(reportHttpColors[run.tone]) : undefined });
    }
  }
  return output;
}

function textRun(run: Extract<ReportRun, { kind: 'text' }>): ContentText {
  return {
    text: run.text,
    bold: run.bold,
    italics: run.italic,
    color: run.bold || run.link ? hex(reportColors.accent) : undefined,
    link: run.link,
    decoration: run.strike ? 'lineThrough' : run.link ? 'underline' : undefined,
    background: run.code ? hex(reportColors.code) : undefined,
    font: run.code && /^[\x20-\x7E]*$/.test(run.text) ? 'Mono' : undefined,
  };
}

const calloutLayout: CustomTableLayout = {
  hLineWidth: () => 0, vLineWidth: index => index === 0 ? 2 : 0,
  vLineColor: () => hex(reportColors.accent),
  paddingLeft: () => 11, paddingRight: () => 11,
  paddingTop: () => 7, paddingBottom: () => 3,
};

const codeLayout: CustomTableLayout = {
  hLineWidth: () => 0, vLineWidth: () => 0,
  paddingLeft: () => 10, paddingRight: () => 10,
  paddingTop: () => 7, paddingBottom: () => 7,
};

function contentForRuns(runs: ReportRun[], width: number): Content[] {
  const nodes: Content[] = [];
  let text: ContentText[] = [];
  for (const run of runs) {
    if (run.kind === 'text') {
      text.push(textRun(run));
      continue;
    }
    if (text.length) nodes.push({ text });
    text = [];
    const { image } = run;
    const { width: w, height: h } = reportImageSize(image, width, 535);
    const mime = image.type === 'png' ? 'image/png' : 'image/jpeg';
    nodes.push({ image: `data:${mime};base64,${image.bytes.toString('base64')}`, width: w, height: h, margin: [0, 4, 0, 4] });
    if (run.alt) nodes.push({ text: run.alt, style: 'caption' });
  }
  if (text.length) nodes.push({ text });
  return nodes;
}

function renderBlocks(blocks: ReportBlock[], width = contentWidth): Content[] {
  return blocks.flatMap((block): Content[] => {
    switch (block.kind) {
      case 'paragraph': return [{ stack: contentForRuns(block.runs, width), margin: [0, 0, 0, 7] }];
      case 'heading': return [{
        stack: contentForRuns(block.runs, width),
        style: block.level === 1 ? 'title' : block.level === 2 ? 'section' : 'step',
        headlineLevel: block.level,
      }];
      case 'rule': return [{
        canvas: [{ type: 'line', x1: 0, x2: width, y1: 0, y2: 0, lineWidth: 0.75, lineColor: hex(reportColors.line) }],
        margin: [0, 7, 0, 4],
      }];
      case 'conclusion': return [
        {
          stack: [
            { canvas: [{ type: 'line', x1: 0, x2: width, y1: 0, y2: 0, lineWidth: 0.5, lineColor: hex(reportColors.line) }] },
            { text: '结论', bold: true, fontSize: 11, color: hex(reportColors.title), margin: [0, 5, 0, 3] },
          ],
          headlineLevel: 3,
          margin: [0, 2, 0, 0],
        },
        ...renderBlocks(block.blocks, width),
      ];
      case 'quote': return [{
        table: { widths: ['*'], body: [[{ stack: renderBlocks(block.blocks, width - 24), fillColor: hex(reportColors.quote) }]] },
        layout: calloutLayout, margin: [0, 0, 0, 8],
      }];
      case 'code': {
        const monospace = /^[\x20-\x7e\r\n\t]*$/.test(block.text);
        return [{
          table: { widths: ['*'], body: [[{
            text: packetTextRuns(block.text, width, monospace, block.language === 'http'), font: monospace ? 'Mono' : 'Noto',
            fillColor: hex(reportColors.code), fontSize: codeFontSize,
            preserveLeadingSpaces: true, preserveTrailingSpaces: true,
          }]] },
          layout: codeLayout, margin: [0, 0, 0, 9],
        }];
      }
      case 'list': {
        const items = block.items.map(item => ({
          stack: [
            ...(item.checked === undefined ? [] : [{ text: item.checked ? '已完成' : '待完成', color: hex(reportColors.muted) }]),
            ...renderBlocks(item.blocks, width - 22),
          ],
        }));
        return block.ordered ? [{ ol: items, start: block.start }] : [{ ul: items }];
      }
      case 'table': return [{
        table: {
          headerRows: 1,
          widths: block.align.map(() => '*'),
          body: block.rows.map((row, index) => row.map((runs, column) => ({
            stack: contentForRuns(runs, width / row.length - 12),
            alignment: block.align[column] ?? 'left',
            fillColor: index === 0 ? hex(reportColors.code) : undefined,
            bold: index === 0,
          }))),
        },
        layout: 'lightHorizontalLines',
        margin: [0, 0, 0, 8],
      }];
    }
  });
}

export async function renderReportPdf(blocks: ReportBlock[]): Promise<Buffer> {
  const printer = new PdfPrinter({
    Noto: { normal: reportFont, bold: reportFont, italics: reportFont, bolditalics: reportFont },
    Mono: { normal: 'Courier', bold: 'Courier-Bold', italics: 'Courier-Oblique', bolditalics: 'Courier-BoldOblique' },
  });
  const definition: TDocumentDefinitions = {
    pageSize: 'A4',
    pageMargins: pageMargin,
    info: { title: '发现报告' },
    defaultStyle: { font: 'Noto', fontSize: 10.5, color: hex(reportColors.text), lineHeight: 1.17 },
    styles: {
      title: { fontSize: 23, color: hex(reportColors.title), margin: [0, 0, 0, 16] },
      section: { fontSize: 15, color: hex(reportColors.title), margin: [0, 9, 0, 6] },
      step: { fontSize: 12, color: hex(reportColors.accent), margin: [0, 5, 0, 5] },
      caption: { fontSize: 9, color: hex(reportColors.muted), margin: [0, 1, 0, 6] },
    },
    content: renderBlocks(blocks),
    pageBreakBefore: (current, following) => Boolean(current.headlineLevel && !following.length),
    footer: (page, count) => ({ text: `${page} / ${count}`, alignment: 'center', fontSize: 8, color: hex(reportColors.muted), margin: [0, 12, 0, 0] }),
  };

  return new Promise((resolve, reject) => {
    const document = printer.createPdfKitDocument(definition);
    const chunks: Buffer[] = [];
    document.on('data', (chunk: Buffer) => chunks.push(chunk));
    document.on('end', () => resolve(Buffer.concat(chunks)));
    document.on('error', reject);
    document.end();
  });
}
