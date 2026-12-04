export interface SourceQuoteMatch {
  quote: string;
  start: number;
  end: number;
}

function foldedSource(source: string) {
  let text = '';
  const starts: number[] = [];
  const ends: number[] = [];
  for (let index = 0; index < source.length;) {
    const point = source.codePointAt(index)!;
    const character = String.fromCodePoint(point);
    const next = index + character.length;
    if (/\s/u.test(character)) {
      const start = index;
      index = next;
      while (index < source.length) {
        const space = String.fromCodePoint(source.codePointAt(index)!);
        if (!/\s/u.test(space)) break;
        index += space.length;
      }
      text += ' ';
      starts.push(start);
      ends.push(index);
    } else {
      text += character;
      for (let offset = index; offset < next; offset++) {
        starts.push(index);
        ends.push(next);
      }
      index = next;
    }
  }
  return {text, starts, ends};
}

/** Locate a contiguous citation while tolerating whitespace and escaped line breaks. */
export function findSourceQuote(source: string, citation: string): SourceQuoteMatch | undefined {
  const wanted = citation.replace(/\\r\\n|\\n|\\r/gu, '\n').replace(/\s+/gu, ' ').trim();
  if (!wanted) return;
  const folded = foldedSource(source);
  const position = folded.text.indexOf(wanted);
  if (position < 0) return;
  const start = folded.starts[position]!;
  const end = folded.ends[position + wanted.length - 1]!;
  return {quote: source.slice(start, end), start, end};
}
