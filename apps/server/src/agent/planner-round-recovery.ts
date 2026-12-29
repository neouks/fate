import type {Database} from '../db/index.js';
import {plannerHostValues} from '../db/planner-host-state.js';
import {syncPlannerHistory} from '../db/planner-history.js';
import type {PlannerRoundSettlement} from '../db/planner-rounds.js';
import {acquireNativeWriter} from './native-run-session.js';
import {recoverPlannerActiveSession} from './planner-active-session.js';
import {lockPlannerSession,plannerSessionFile} from './planner-memory.js';

/** Consult the native journal even for a round with an empty inbox. A failed
 * read is retryable. Only a successful read can establish an interrupted round. */
export async function recoverPlannerRoundSettlement(db:Database,input:{taskID:number;expID:number;dataDir:string;roundID:string}){
  const {taskID,expID,dataDir,roundID}=input;
  const unlock=await lockPlannerSession(db,expID);
  const file=plannerSessionFile(dataDir,expID);
  let releaseWriter:(()=>Promise<void>)|undefined;
  try{
    releaseWriter=await acquireNativeWriter(db,file,unlock.signal,{recovery:true});
    await recoverPlannerActiveSession(file);
    const history=await syncPlannerHistory(db,taskID,expID,file,unlock.signal);
    if(history)return (await plannerHostValues<PlannerRoundSettlement>(db,history,'round_settlement',[roundID])).get(roundID);
  }finally{
    try{await releaseWriter?.();}finally{await unlock();}
  }
}
