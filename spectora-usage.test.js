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
 global.fetch=async(url,options)=>{assert.equal(url,'https://www.inspectologymd.com/my-home/metrics');seen.push(JSON.parse(options.body));return {ok:true}};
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
