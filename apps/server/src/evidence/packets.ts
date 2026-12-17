export const MAX_CAPTURE_BYTES = 8 * 1024 * 1024;

export type PacketSide = 'request' | 'response';
export type PacketState = 'complete' | 'truncated' | 'unverified';
export type CaptureSource = 'proxy' | 'http_request';

export function recordedHead(start: string, rawHeaders: readonly string[]): string {
  const lines = [start];
  for (let index = 0; index + 1 < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!;
    if (!['proxy-authorization', 'proxy-authenticate', 'proxy-connection'].includes(name.toLowerCase())) {
      lines.push(`${name}: ${rawHeaders[index + 1]}`);
    }
  }
  return lines.join('\r\n');
}

export function packetHead(head: string): string {
  return head.replace(/(?:\r?\n)+$/, '') + '\r\n\r\n';
}

export function hasChunkedTransfer(head:string):boolean{
  return /^transfer-encoding:[^\r\n]*\bchunked\s*$/im.test(head);
}

export function validPacketHead(head: string, side: PacketSide): boolean {
  const [start, ...headers] = head.replace(/(?:\r?\n)+$/, '').split(/\r?\n/);
  if (!start || headers.some(line => !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+:/.test(line))) return false;
  if (side === 'response') return /^HTTP\/\d+(?:\.\d+)? [1-5]\d{2}(?: .*)?$/.test(start);
  return /^[!#$%&'*+.^_`|~0-9A-Za-z-]+ \S+ HTTP\/\d+(?:\.\d+)?$/.test(start) &&
    (start.endsWith(' HTTP/1.0') || headers.some(line => /^Host:\s*\S/i.test(line)));
}

export function packetMetadata(row: Record<string, unknown>) {
  const state = (value: unknown): PacketState => value === 'complete' || value === 'truncated' ? value : 'unverified';
  const request = state(row.request_state);
  const response = state(row.response_state);
  return {source: String(row.capture_source ?? 'legacy'), request, response,
    complete: request === 'complete' && response === 'complete',
    request_bytes: Number(row.req_len), response_bytes: Number(row.resp_len)};
}

export function captureBody() {
  let buffer=Buffer.alloc(0);
  let size = 0;
  let truncated = false;
  return {
    append(chunk: Buffer) {
      const remaining = MAX_CAPTURE_BYTES - size;
      if (chunk.length > remaining) truncated = true;
      if (remaining <= 0) return;
      const n=Math.min(chunk.length,remaining);
      if(size+n>buffer.length){
        const next=Buffer.allocUnsafe(Math.min(MAX_CAPTURE_BYTES,Math.max(size+n,buffer.length*2)));
        buffer.copy(next,0,0,size);
        buffer=next;
      }
      buffer.set(chunk.subarray(0,n),size);
      size+=n;
    },
    // A view of the captured prefix avoids retaining chunks plus a full copy.
    bytes: () => buffer.subarray(0,size),
    state: (finished: boolean): PacketState => truncated || !finished ? 'truncated' : 'complete',
  };
}
