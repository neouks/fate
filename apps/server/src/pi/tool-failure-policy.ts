/** Planner add_intent failure guard. Worker failures use a consecutive streak in the runner. */
export function toolFailureLimit(name:string,args:unknown,error:string):number {
  if(name!=='http_request')return 2;
  const method=String((args as {method?:unknown})?.method??'GET').toUpperCase();
  if(!['GET','HEAD','OPTIONS'].includes(method))return 2;
  try {
    const result=JSON.parse(error) as {error_code?:string};
    return ['ECONNRESET','ECONNREFUSED','ETIMEDOUT','EAI_AGAIN','UND_ERR_CONNECT_TIMEOUT','UND_ERR_SOCKET'].includes(result.error_code??'')?3:2;
  } catch {return 2;}
}
