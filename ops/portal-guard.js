'use strict';
const {AsyncLocalStorage}=require('node:async_hooks');
const {createHmac}=require('node:crypto');
const context=new AsyncLocalStorage();
const paused=new Map();
const limitError=()=>Object.assign(new Error('Agent lookup limit reached. Please try again later.'),{statusCode:429});
function pause(actor,ms){
 if(paused.size>=500)paused.delete(paused.keys().next().value);
 paused.set(actor,Date.now()+ms);
}
async function reserve(source){
 if(source.startsWith('IVY '))return;
 const token=process.env.INSPECTOLOGY_USAGE_TOKEN;
 const id=String(context.getStore()?.id||source).replace(/^0+(?=\d)/,'');
 if(paused.get('*')>Date.now()||paused.get(id)>Date.now())throw limitError();
 try{
  if(!token)throw Error();
  const actor=createHmac('sha256',token).update(id).digest('hex');
  const response=await fetch('https://www.inspectologymd.com/my-home/guard',{
   method:'POST',redirect:'error',signal:AbortSignal.timeout(3000),
   headers:{Authorization:'Bearer '+token,'X-Portal-Actor':actor}
  });
  if(response.status===429){pause(id,60000);throw limitError()}
  if(response.status!==200||(await response.json())?.allowed!==true)throw Error();
 }catch(e){
  if(e?.statusCode===429)throw e;
  throw Object.assign(new Error('Agent lookups temporarily unavailable. Please try again later.'),{statusCode:503});
 }
}
module.exports={context,reserve,pause,limitError};
