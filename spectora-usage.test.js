'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {agentCache,payrollPage,label,count}=require('./ops/spectora-usage');
const {createHttpsUpstream}=require('./server');
const {Readable}=require('node:stream');
const {EventEmitter}=require('node:events');
test('agent isolation, concurrent loads, expiry, eviction and failed loads',async()=>{
 let calls=0,now=0,hits=0;
 const cache=agentCache(()=>now,async()=>{hits++});
 const load=async()=>++calls;
 assert.deepEqual(await Promise.all([cache.read('A',load),cache.read('A',load)]),[1,1]);
 assert.equal(await cache.read('B',load),2);
 assert.equal(await cache.read('A',load),1);
 now=120001;assert.equal(await cache.read('A',load),3);
 cache.invalidate('A');assert.equal(await cache.read('A',load),4);
 await assert.rejects(cache.read('C',async()=>{throw Error('limit')}));
 assert.equal(await cache.read('C',load),5);assert.equal(hits,2)
});
test('payroll retains attachment-only evidence and falls back on incomplete relationships',()=>{
 const ref={type:'inspection_attachment',id:'12'};
 const row=data=>({relationships:{inspection_attachments:{data}}});
 const a={...ref,attributes:{report:true,attachment_type:'water',name:'water report'}};
 const [empty,full,partial,absent]=payrollPage({data:[row([]),row([ref]),row([{...ref,id:'3'}]),{}],included:[a]});
 assert.deepEqual(empty.preloadedReports,[]);assert.deepEqual(full.preloadedReports,[a]);
 assert.equal(partial.preloadedReports,undefined);assert.equal(absent.preloadedReports,undefined);
});
test('mock upstream records only status, source, quota metadata, including rejections',async()=>{
 const old=global.fetch,token=process.env.INSPECTOLOGY_USAGE_TOKEN;
 const seen=[];
 process.env.INSPECTOLOGY_USAGE_TOKEN='fixture';
 global.fetch=async(url,options)=>{if(url.endsWith('/guard'))return {status:200,json:async()=>({allowed:true})};assert.equal(url,'https://www.inspectologymd.com/my-home/metrics');seen.push(JSON.parse(options.body));return {ok:true}};
 try{
 const get=createHttpsUpstream({apiKey:'fixture',upstreamTimeoutMs:5000,upstreamMaxBytes:500},{get(url,opts,cb){
 const res=Readable.from([Buffer.from('{}')]);res.statusCode=seen.length?429:200;res.headers={'spectora-quota-used':'325'};cb(res);return new EventEmitter();
 }});
 await get('/v2/connections/private-id','Connection lookup');
 await assert.rejects(get('/v2/inspections?customer=private-id','Vendor payables inspection lookup'));
 assert.deepEqual(seen.map(x=>[x.status,x.source,x.used]),[[200,'Agent dashboard','325'],[429,'IVY payroll','325']]);
 assert.equal(JSON.stringify(seen).includes('private-id'),false);
 }finally{global.fetch=old;if(token)process.env.INSPECTOLOGY_USAGE_TOKEN=token;else delete process.env.INSPECTOLOGY_USAGE_TOKEN}
});
test('guard fails closed, isolates actors, pauses after a provider 429 and leaves payroll available',async t=>{
 const guard=require('./ops/portal-guard');
 const token=process.env.INSPECTOLOGY_USAGE_TOKEN;
 t.after(()=>{if(token)process.env.INSPECTOLOGY_USAGE_TOKEN=token;else delete process.env.INSPECTOLOGY_USAGE_TOKEN});
 let calls=0,status=200,actors=[];
 t.mock.method(global,'fetch',async(url,opts)=>{
   if(url.endsWith('/metrics'))return {ok:true};
   assert.equal(url,'https://www.inspectologymd.com/my-home/guard');
   actors.push(opts.headers['X-Portal-Actor']);
   return {status,json:async()=>({allowed:status===200})};
 });
 const get=createHttpsUpstream({apiKey:'dummy',upstreamTimeoutMs:5000,upstreamMaxBytes:500},{get(url,opts,cb){
   calls++;const res=Readable.from([Buffer.from('{}')]);res.statusCode=calls===2?429:200;res.headers={};cb(res);return new EventEmitter();
 }});
 const run=id=>guard.context.run({id},()=>get('/v2/connections/'+id,'Connection lookup'));
 delete process.env.INSPECTOLOGY_USAGE_TOKEN;
 await assert.rejects(run('35'),{statusCode:503});
 process.env.INSPECTOLOGY_USAGE_TOKEN='dummy';
 status=503;await assert.rejects(run('35'),{statusCode:503});
 status=429;await assert.rejects(run('35'),{statusCode:429});
 status=200;await assert.rejects(run('35'),{statusCode:429});
 assert.equal(calls,0);
 await run('36');assert.equal(actors[0],actors[1]);assert.notEqual(actors[1],actors[2]);
 await assert.rejects(run('37'),{statusCode:429});
 await assert.rejects(run('38'),{statusCode:429});
 assert.equal(calls,2);
 await get('/v2/inspections','Vendor payables inspection lookup');assert.equal(calls,3);
});
test('stats throttling stops history; no repeated dashboard retries',async()=>{
 const env={PORTAL_MODE:'live',SPECTORA_API_KEY:'fake',SPECTORA_COMPANY_ID:'1',PORTAL_SIGNING_SECRET:'x'.repeat(40)};
 let calls=0;
 const portal=require('./server').createPortal({env,upstreamGet:async(path,stage)=>{
   calls++;
   if(stage==='Connection lookup')return {data:{id:'10',attributes:{company_id:'1'}}};
   throw Object.assign(Error('limited'),{statusCode:429});
 }});
 await assert.rejects(portal.getAgentPayload('10'),{statusCode:429});assert.equal(calls,2);
});
