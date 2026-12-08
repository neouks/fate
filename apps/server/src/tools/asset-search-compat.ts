import {assertToolBinding} from '../agent/tool-registry.js';
import {assetSearchTool,listAssetsTool} from './assets.js';
import type {ToolRunContext} from './context.js';
/** One canonical entry, retaining legacy offsets and live switches for list/untested sub-capabilities. */
export function mergedAssetSearchTool(ctx:ToolRunContext){
 const search=assetSearchTool(ctx),list=listAssetsTool(ctx);
 return {...search,description:'按 dsl 检索资产摘要；空 dsl 优先列出当前资产，无当前资产时分页发现资产。asset_id 可选，按指定资产筛选；scope=task 查询任务范围，scope=current_assets 与其他筛选取交集。untested=true 或 DSL tested==false 查询覆盖范围内缺少明确测试记录的资产。使用 next_offset 续读，详情用 asset_get。来源任务只读；空结果不证明不存在。',
  async execute(...args:Parameters<typeof search.execute>){
   const input=args[1] as {dsl?:string;untested?:boolean;limit?:number;offset?:number};
   try{
    await assertToolBinding(ctx.db,ctx.role,'asset_search');
    if(!input.untested&&!input.dsl?.trim()){
     await assertToolBinding(ctx.db,ctx.role,'list_assets');
     return list.execute(...args);
    }
    return search.execute(...args);
   }catch(e){return {content:[{type:'text' as const,text:JSON.stringify({error:e instanceof Error?e.message:String(e)})}],isError:true,details:undefined};}
  }};
}
