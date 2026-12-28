import { readFile } from 'node:fs/promises';
import {
  AlignmentType, BorderStyle, Document, ExternalHyperlink, HeadingLevel, ImageRun, LevelFormat,
  Packer, Paragraph, ShadingType, Table, TableCell, TableRow, TextRun, WidthType,
  type INumberingOptions, type IParagraphOptions, type ParagraphChild,
} from 'docx';
import { reportColors, reportFont, reportImageSize, type ReportBlock, type ReportRun } from './report-document.js';
import { highlightHttp, reportHttpColors } from './report-http.js';

const cjk = 'Noto Sans SC';
const normalFont = { ascii: 'Calibri', hAnsi: 'Calibri', eastAsia: cjk, cs: 'Calibri' };
const codeFont = { ascii: 'Consolas', hAnsi: 'Consolas', eastAsia: cjk, cs: 'Consolas' };
const headings = [HeadingLevel.HEADING_1, HeadingLevel.HEADING_2, HeadingLevel.HEADING_3,
  HeadingLevel.HEADING_4, HeadingLevel.HEADING_5, HeadingLevel.HEADING_6];
const pageContent = 675; // A4 content width in CSS pixels at 96 dpi.
const shading = (fill: string) => ({ type: ShadingType.CLEAR, fill });
const rule = { style: BorderStyle.SINGLE, color: reportColors.line, size: 6, space: 4 };

function codeChildren(text: string, http: boolean) {
  const value = text.replaceAll('\t', '    ');
  const lines = http ? highlightHttp(value) : value.split('\n').map(text => [{ text, tone: undefined }]);
  return lines.flatMap((line, index) => {
    const runs = line.length ? line : [{ text: '', tone: undefined }];
    return runs.map((run, portion) => new TextRun({
      text: run.text, color: run.tone ? reportHttpColors[run.tone] : undefined,
      font: codeFont, size: 18, break: index && portion === 0 ? 1 : undefined,
    }));
  });
}

function textChildren(run: Extract<ReportRun, { kind: 'text' }>): ParagraphChild[] {
  const parts = run.text.split('\n').map((text, index) => new TextRun({
    text,
    break: index ? 1 : undefined,
    bold: run.bold,
    italics: run.italic,
    strike: run.strike,
    font: run.code ? codeFont : undefined,
    shading: run.code ? shading(reportColors.code) : undefined,
    style: run.link ? 'Hyperlink' : undefined,
  }));
  return run.link ? [new ExternalHyperlink({ link: run.link, children: parts })] : parts;
}

function paragraphsForRuns(runs: ReportRun[], width: number, options: IParagraphOptions = {}): Paragraph[] {
  const paragraphs: Paragraph[] = [];
  let children: ParagraphChild[] = [];
  for (const run of runs) {
    if (run.kind === 'text') {
      children.push(...textChildren(run));
      continue;
    }
    if (children.length) paragraphs.push(new Paragraph({ ...options, children }));
    children = [];
    const { image, alt } = run;
    paragraphs.push(new Paragraph({
      ...options,
      keepNext: Boolean(alt),
      children: [new ImageRun({
        type: image.type, data: image.bytes, transformation: reportImageSize(image, width, 675),
        altText: { name: 'report-evidence', title: alt || '报告截图', description: alt || '报告截图' },
      })],
    }));
    if (alt) paragraphs.push(new Paragraph({
      ...options,
      children: [new TextRun({ text: alt, size: 18, color: reportColors.muted })],
    }));
  }
  if (children.length || !paragraphs.length) paragraphs.push(new Paragraph({ ...options, children }));
  return paragraphs;
}

export async function renderReportWord(blocks: ReportBlock[]): Promise<Buffer> {
  const numbering: Array<INumberingOptions['config'][number]> = [];

  function render(items: ReportBlock[], width = pageContent, options: IParagraphOptions = {}, depth = 0): Array<Paragraph | Table> {
    return items.flatMap((block): Array<Paragraph | Table> => {
      switch (block.kind) {
        case 'paragraph': return paragraphsForRuns(block.runs, width, options);
        case 'heading': return paragraphsForRuns(block.runs, width, {
          ...options, heading: headings[block.level - 1], keepNext: true,
        });
        case 'rule': return [new Paragraph({
          border: { bottom: rule }, spacing: { before: 55, after: 65, line: 90 }, keepNext: true,
        })];
        case 'conclusion': return [
          new Paragraph({
            ...options,
            border: { top: { ...rule, size: 4, space: 6 } },
            spacing: { before: 95, after: 40 },
            keepNext: true,
            children: [new TextRun({ text: '结论', bold: true, color: reportColors.title })],
          }),
          ...render(block.blocks, width, options, depth),
        ];
        case 'quote': return render(block.blocks, width - 24, {
          ...options, border: { left: { ...rule, color: reportColors.accent, size: 14, space: 8 } },
          indent: { left: (options.indent?.left as number ?? 0) + 330, right: 100 },
          shading: shading(reportColors.quote),
        }, depth);
        case 'code': return [new Paragraph({
          ...options, shading: shading(reportColors.code), wordWrap: true,
          indent: { left: (options.indent?.left as number ?? 0) + 105, right: 105 },
          children: codeChildren(block.text,block.language === 'http'),
        })];
        case 'list': {
          const reference = 'report-list-' + numbering.length;
          numbering.push({
            reference,
            levels: [{
              level: 0, start: block.start, format: block.ordered ? LevelFormat.DECIMAL : LevelFormat.BULLET,
              text: block.ordered ? '%1.' : '•', alignment: AlignmentType.LEFT,
              style: { paragraph: { indent: { left: 380 + 320 * depth, hanging: 260 } } },
            }],
          });
          return block.items.flatMap(item => {
            const first = item.blocks[0];
            const base = first?.kind === 'paragraph' ? first.runs : [];
            const task: ReportRun[] = item.checked === undefined ? [] : [
              { kind: 'text', text: item.checked ? '☑ ' : '☐ ' },
            ];
            const head = paragraphsForRuns([...task, ...base], width - 28, {
              ...options, numbering: { reference, level: 0 },
            });
            const rest = first?.kind === 'paragraph' ? item.blocks.slice(1) : item.blocks;
            return [...head, ...render(rest, width - 28, { ...options, indent: { left: 380 + 320 * depth } }, depth + 1)];
          });
        }
        case 'table': return [new Table({
          width: { type: WidthType.PERCENTAGE, size: 100 },
          margins: { top: 65, bottom: 40, left: 100, right: 100 },
          rows: block.rows.map((row, index) => new TableRow({
            tableHeader: index === 0,
            children: row.map((runs, column) => new TableCell({
              shading: index === 0 ? shading(reportColors.code) : undefined,
              children: paragraphsForRuns(runs, width / row.length - 15, {
                alignment: block.align[column] ?? AlignmentType.LEFT,
              }),
            })),
          })),
        })];
      }
    });
  }

  const children = render(blocks);
  const document = new Document({
    title: '发现报告',
    fonts: [{ name: cjk, data: await readFile(reportFont) }],
    styles: {
      default: {
        document: {
          run: { font: normalFont, size: 22, color: reportColors.text },
          paragraph: { spacing: { after: 115, line: 280 } },
        },
        heading1: {
          run: { font: normalFont, size: 46, bold: true, color: reportColors.title },
          paragraph: { spacing: { after: 270 }, keepNext: true },
        },
        heading2: {
          run: { font: normalFont, size: 30, bold: true, color: reportColors.title },
          paragraph: { spacing: { before: 170, after: 105 }, keepNext: true },
        },
        heading3: {
          run: { font: normalFont, size: 24, bold: true, color: reportColors.accent },
          paragraph: { spacing: { before: 90, after: 100 }, keepNext: true },
        },
      },
    },
    numbering: { config: numbering },
    sections: [{
      properties: { page: { size: { width: 11906, height: 16838 }, margin: { top: 900, bottom: 900, left: 900, right: 900 } } },
      children: children.length ? children : [new Paragraph('')],
    }],
  });
  return Packer.toBuffer(document);
}
