/** Report presentation only. Immutable traffic snapshots remain the download source. */
export function responseBodyExcerpt(body:string,excerpts:readonly string[]=[]){
 if(excerpts.length){
  const ranges=excerpts.map(text=>({start:body.indexOf(text),text})).sort((a,b)=>a.start-b.start);
  if(ranges.some(range=>range.start<0))throw new Error('响应关键片段必须逐字来自原始响应正文');
  let end=0;const pieces:string[]=[];
  for(const range of ranges){
   if(range.start+range.text.length<=end)continue;
   if(range.start>end)pieces.push('[…省略无关正文…]');
   const text=range.text.slice(Math.max(0,end-range.start));
   if(range.start<=end&&pieces.length)pieces[pieces.length-1]+=text;
   else pieces.push(text);
   end=range.start+range.text.length;
  }
  if(end<body.length)pieces.push('[…省略无关正文…]');
  return {body:pieces.join('\n'),excerpted:ranges[0]!.start>0||end<body.length||pieces.some(p=>p==='[…省略无关正文…]')};
 }
 const chars=Array.from(body);
 return chars.length<=1200?{body,excerpted:false}:{body:chars.slice(0,1200).join('')+'\n[…省略其余正文；完整内容请下载报文…]',excerpted:true};
}
