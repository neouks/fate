import { createRequire } from 'node:module';
import { marked, type MarkedToken, type Token } from 'marked';
import sharp from 'sharp';

export const reportColors = {
  text: '202B3A', title: '182638', accent: '1C557B', muted: '53677A',
  line: 'C8D4E0', code: 'F0F3F7', quote: 'EAF3FA',
};
export const reportFont = createRequire(import.meta.url).resolve('@inkbar/fonts/files/NotoSansSC-Regular.otf');

export interface ReportImage {
  bytes: Buffer;
  type: 'png' | 'jpg';
  width: number;
  height: number;
}

interface InlineStyle {
  bold?: boolean;
  italic?: boolean;
  strike?: boolean;
  code?: boolean;
  link?: string;
}

export type ReportRun =
  | ({ kind: 'text'; text: string } & InlineStyle)
  | { kind: 'image'; image: ReportImage; alt: string };

interface ListItem {
  checked?: boolean;
  blocks: ReportBlock[];
}

export type ReportBlock =
  | { kind: 'paragraph'; runs: ReportRun[] }
  | { kind: 'heading'; level: number; runs: ReportRun[] }
  | { kind: 'rule' }
  | { kind: 'code'; text: string; language?: string }
  | { kind: 'quote' | 'conclusion'; blocks: ReportBlock[] }
  | { kind: 'list'; ordered: boolean; start: number; items: ListItem[] }
  | { kind: 'table'; rows: ReportRun[][][]; align: Array<'left' | 'center' | 'right' | null> };

export async function prepareReportImage(bytes: Buffer): Promise<ReportImage> {
  const source = sharp(bytes, { limitInputPixels: 64_000_000 });
  const metadata = await source.metadata();
  if (metadata.width && metadata.height && (!metadata.orientation || metadata.orientation === 1)
    && (metadata.format === 'png' || metadata.format === 'jpeg')) {
    return { bytes, type: metadata.format === 'png' ? 'png' : 'jpg', width: metadata.width, height: metadata.height };
  }
  // Office and PDF readers support PNG consistently. For animated uploads use the first frame.
  const converted = await source.rotate().resize({
    width: 2400, height: 3200, fit: 'inside', withoutEnlargement: true,
  }).png().toBuffer({ resolveWithObject: true });
  return { bytes: converted.data, type: 'png', width: converted.info.width, height: converted.info.height };
}

export function reportImageSize(image: ReportImage, maxWidth: number, maxHeight: number) {
  const scale = Math.min(maxWidth / image.width, maxHeight / image.height, 1);
  return { width: Math.max(1, Math.round(image.width * scale)), height: Math.max(1, Math.round(image.height * scale)) };
}

function reportLink(href: string) {
  try {
    const url = new URL(href);
    if (url.protocol === 'http:' || url.protocol === 'https:' || url.protocol === 'mailto:') return url.href;
  } catch {
    // Relative paths and malformed URLs stay as text.
  }
}

export function parseReportDocument(markdown: string, images: ReadonlyMap<string, ReportImage>): ReportBlock[] {
  function inline(tokens: Token[], style: InlineStyle = {}): ReportRun[] {
    const output: ReportRun[] = [];
    const text = (value: string) => output.push({ kind: 'text', text: value, ...style });
    for (const raw of tokens) {
      if (raw.type === 'checkbox') continue;
      const token = raw as MarkedToken;
      switch (token.type) {
        case 'text':
          if (token.tokens?.length) output.push(...inline(token.tokens, style));
          else text(token.text);
          break;
        case 'br': text('\n'); break;
        case 'escape':
        case 'html': text(token.text); break;
        case 'codespan': output.push({ ...style, kind: 'text', text: token.text, code: true }); break;
        case 'strong': output.push(...inline(token.tokens, { ...style, bold: true })); break;
        case 'em': output.push(...inline(token.tokens, { ...style, italic: true })); break;
        case 'del': output.push(...inline(token.tokens, { ...style, strike: true })); break;
        case 'link': output.push(...inline(token.tokens, { ...style, link: reportLink(token.href) })); break;
        case 'image': {
          // Image references are resolved only against the authenticated export's saved attachments.
          const image = images.get(token.href);
          if (image) output.push({ kind: 'image', image, alt: token.text });
          else if (token.text) text(token.text);
          break;
        }
        default: text(token.raw);
      }
    }
    return output;
  }

  function blocks(tokens: Token[]): ReportBlock[] {
    const result: ReportBlock[] = [];
    for (const raw of tokens) {
      if (raw.type === 'checkbox') continue;
      const token = raw as MarkedToken;
      switch (token.type) {
        case 'space':
        case 'def': break;
        case 'heading': result.push({ kind: 'heading', level: token.depth, runs: inline(token.tokens) }); break;
        case 'hr': result.push({ kind: 'rule' }); break;
        case 'code': result.push({ kind: 'code', text: token.text, language: token.lang?.trim().split(/\s+/,1)[0]?.toLowerCase() }); break;
        case 'blockquote': {
          const content = blocks(token.tokens);
          const [label] = content;
          const run = label?.kind === 'paragraph' && label.runs.length === 1 ? label.runs[0] : undefined;
          const isConclusion = run?.kind === 'text' && run.bold && run.text.trim() === '结论';
          result.push(isConclusion ? { kind: 'conclusion', blocks: content.slice(1) } : { kind: 'quote', blocks: content });
          break;
        }
        case 'list':
          result.push({
            kind: 'list', ordered: token.ordered, start: token.start || 1,
            items: token.items.map(item => ({ checked: item.checked, blocks: blocks(item.tokens) })),
          });
          break;
        case 'table':
          result.push({
            kind: 'table', align: token.align,
            rows: [token.header, ...token.rows].map(row => row.map(cell => inline(cell.tokens))),
          });
          break;
        case 'paragraph':
        case 'text':
          result.push({ kind: 'paragraph', runs: token.tokens?.length ? inline(token.tokens) : inline([token]) });
          break;
        default: result.push({ kind: 'paragraph', runs: inline([token]) });
      }
    }
    return result;
  }

  const printable = markdown.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '\ufffd');
  return blocks(marked.lexer(printable, { gfm: true }));
}
