'use strict';
// Send only fixed labels, status codes and quota headers to the owner's dashboard.
async function count(source,status,headers) {
  const token=process.env.INSPECTOLOGY_USAGE_TOKEN;
  if (!token) return;
  const read=name=>headers?.get?.('spectora-quota-'+name) ?? headers?.['spectora-quota-'+name] ?? null;
  try {
    const response=await fetch('https://www.inspectologymd.com/my-home/metrics',{
      method:'POST', redirect:'error',signal:AbortSignal.timeout(1800),
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify({source,status,used:read('used'),limit:read('limit'),reset:read('next-reset-date')})
    });
    if(!response.ok)console.warn('Usage counter rejected',source,response.status);
  } catch { console.warn('Usage counter unavailable',source); }
}
function label(stage=''){
  if(stage.startsWith('Vendor payables')) return stage.includes('attachment')?'IVY attachment checks':'IVY payroll';
  if(['Connection lookup','Connection stats lookup','Inspection history lookup'].includes(stage))return 'Agent dashboard';
  if(['Agent search','Inspection search'].includes(stage))return 'Agent search';
  return stage?'Agent actions':'Portal other';
}
async function meteredFetch(source,url,options) {
  let response;
  try { response=await fetch(url,{...options,redirect:'error',headers:{...options.headers,'User-Agent':'Inspectology/'+source.replaceAll(' ','-')}});
    if(response.status===429 && source==='Agent actions')require('./portal-guard').pause('*',900000); return response; }
  finally { await count(source,response?.status||0,response?.headers); }
}
function agentCache(now=Date.now,report=count) {
  const entries=new Map();
  async function read(id,load) {
    const prior=entries.get(id);
    if(prior && prior.until>now()){
      await report('Agent cache',-1);
      return prior.result;
    }
    const entry={until:now()+120000,result:Promise.resolve().then(load)};
    entries.set(id,entry);
    if(entries.size>100)entries.delete(entries.keys().next().value);
    try{
      const data=await entry.result;
      if(!data&&entries.get(id)===entry)entries.delete(id);
      return data;
    }catch(error){
      if(entries.get(id)===entry)entries.delete(id);
      throw error;
    }
  }
  return {read,invalidate:id=>entries.delete(id)};
}
// Preserve inspections whose only payroll evidence is an uploaded report.
// Missing relationships, partial resources and uncertain report flags fall back to the filtered lookup.
function payrollPage(response) {
  const included=new Map((response.included||[]).map(a=>[a.type+':'+a.id,a]));
  return response.data.map(item=>{
    const rel=item.relationships?.inspection_attachments;
    if(!Array.isArray(rel?.data)||rel.links?.next||rel.meta?.pagination?.next||Number(rel.meta?.count)>rel.data.length)return item;
    const resources=rel.data.map(ref=>included.get(ref.type+':'+ref.id));
    if(resources.some(a=>!a||typeof a.attributes?.report!=='boolean'||!a.attributes?.attachment_type||!a.attributes?.name))return item;
    return {...item,preloadedReports:resources.filter(a=>a.attributes.report)};
  });
}
module.exports={agentCache,label,count,meteredFetch,payrollPage};
