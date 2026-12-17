import {createHash} from 'node:crypto';

// Opaque query binding, not an authorization token. Keep both integer positions
// readable and bind them to the full query digest, without base64-encoding a
// second copy of a hex digest inside JSON. Readers still recheck permissions.
export function windowCursor(signature:string,upper:number,position:number){
  const prefix=`w2.${upper}.${position}.`;
  return prefix+createHash('sha256').update(prefix).update(signature).digest('base64url');
}

/** Only legacy cursors fall through to the caller's old format. */
export function readWindowCursor(cursor:string,signature:string){
  if(!cursor.startsWith('w2.'))return;
  const match=/^w2\.(\d{1,16})\.(\d{1,16})\.[\w-]{43}$/.exec(cursor);
  const upper=Number(match?.[1]),position=Number(match?.[2]);
  if(!Number.isSafeInteger(upper)||!Number.isSafeInteger(position)||position>upper||
    windowCursor(signature,upper,position)!==cursor)
    throw new Error('游标与查询不匹配或复制不完整。保持查询条件不变并原样使用 next_cursor；更改条件时省略 cursor。');
  return {upper,position};
}
