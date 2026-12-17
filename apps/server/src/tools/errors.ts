/** A specific operation was refused before execution, including a redirect. */
export class GateBlockedError extends Error {}

/** Explicit, sanitized diagnostics that a domain tool may expose to its caller. */
export class ToolResultError extends Error {
  constructor(message: string, readonly details: Record<string, unknown>, options?: ErrorOptions) {
    super(message, options);
  }
}

export function batchWriteError(summary:string, receipt:Record<string,unknown>, failures:readonly {error?:string;error_code?:string}[]) {
  const first=failures[0];
  if(first?.error_code==='GRAPH_WRITE_DENIED' && failures.every(f=>f.error_code===first.error_code && f.error===first.error))
    return new ToolResultError(summary+'。'+first.error,{...receipt,error_code:first.error_code});
  return new ToolResultError(summary+'。请查看各项错误详情。',receipt);
}
