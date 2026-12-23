// Stable local program interface. Execution and authorization stay in shared tools.
export const PROJECT_API = Object.freeze({version:1,basePath:'/api/v1',authentication:'bearer'});
export function projectError(code,error){
  return {apiVersion:1,isError:true,content:[{type:'text',text:JSON.stringify({code,error})}]};
}
export async function projectRequest({method,pathname,body,tools,canManage,invoke}){
  if(method==='GET'&&pathname==='/api/v1/tools')return {status:200,body:{apiVersion:1,tools:tools.listTools(),canManage:canManage()}};
  if(method!=='POST'||pathname!=='/api/v1/call')return {status:404,body:projectError('API_NOT_FOUND','Unknown project API route')};
  let input;
  try{input=JSON.parse(body);}catch{return {status:400,body:projectError('INVALID_REQUEST','Expected a JSON object')};}
  if(!input||typeof input!=='object'||Array.isArray(input)||Object.keys(input).some(k=>!['name','arguments'].includes(k))||
    typeof input.name!=='string'||!input.arguments||typeof input.arguments!=='object'||Array.isArray(input.arguments))
    return {status:400,body:projectError('INVALID_REQUEST','Expected {name, arguments:object}')};
  if(!tools.listTools().some(t=>t.name===input.name))return {status:400,body:projectError('UNKNOWN_TOOL','Tool is not in the shared catalog')};
  try{return {status:200,body:{apiVersion:1,...await invoke(input.name,input.arguments)}};}
  catch(error){return {status:error.code==='JOB_BUSY'?409:500,body:projectError(error.code||'INTERNAL',error.code==='JOB_BUSY'?error.message:'Project call failed; reconcile before retrying')};}
}
