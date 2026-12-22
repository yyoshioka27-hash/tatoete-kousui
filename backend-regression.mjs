import assert from 'node:assert/strict';
import fs from 'node:fs';
import {DatabaseSync} from 'node:sqlite';
import worker from './worker.js';
// D1 binding adapter around the actual SQLite engine, with transactional batch semantics.
const raw=new DatabaseSync(':memory:');raw.exec(fs.readFileSync(new URL('./counters-schema.sql',import.meta.url),'utf8'));
let writes=0,queries=0;
function prep(sql,args=[]){
  return {bind:(...more)=>prep(sql,more),all:async()=>exec(sql,args),run:async()=>exec(sql,args),first:async()=>exec(sql,args).results[0]||null,execute:()=>exec(sql,args)};
}
function exec(sql,args){queries++; const st=raw.prepare(sql);if(/^SELECT|RETURNING/i.test(sql)||/\bRETURNING\b/i.test(sql)){const results=st.all(...args);if(!/^SELECT/i.test(sql))writes+=results.length;return {success:true,results};}const meta=st.run(...args);writes+=Number(meta.changes);return{success:true,results:[],meta};}
const d1={prepare:prep,batch:async(stmts)=>{raw.exec('BEGIN');try{const results=stmts.map(s=>s.execute());raw.exec('COMMIT');return results;}catch(e){raw.exec('ROLLBACK');throw e;}}};
const catalog=[{id:'a1',mode:'trivia',bucket:10,text:'Test A',likes:7,totalLikes:7,likesToday:999,createdAt:100},{id:'duplicate',mode:'trivia',bucket:10,text:'Test A',likes:7,totalLikes:7,createdAt:100},{id:'b',mode:'fun',bucket:20,text:'Test B',likes:6,createdAt:100}];
let kvWrites=0,kvGets=0;
const map=new Map([['idx:public',JSON.stringify(catalog)],['idx:public:trivia:10',JSON.stringify(catalog.slice(0,2))],['idx:public:fun:20',JSON.stringify(catalog.slice(2))],['idx:public_latest:trivia',JSON.stringify(catalog.slice(0,2))]]);
const kv={get:async(k,type)=>{kvGets++;const v=map.get(k);return type==='json'?JSON.parse(v??'null'):v??null;},put:async(k,v)=>{kvWrites++;map.set(k,v);},list:async()=>({keys:[],list_complete:true})};
const env={COUNTERS_D1_ENABLED:'true',COUNTERS_D1:d1,PUBLIC_KV:kv,ADMIN_KEY:'test-admin'};
const req=(path,body,headers={})=>worker.fetch(new Request('https://test.invalid'+path,body?{method:'POST',body:JSON.stringify(body),headers:{'content-type':'application/json',...headers}}:{headers}),env,{waitUntil(){}});
const get=async(path,body,headers)=>(await req(path,body,headers)).json();
const day=new Date(Date.now()+9*3600000).toISOString().slice(0,10);
const like=(client,over={})=>get('/api/like',{id:'a1',mode:'trivia',bucket:10,text:'Test A',source:'public',clientId:client,...over});
const cid='m:trivia|b:10|t:test a';
const silent=console.log;console.log=()=>{};
try{
 assert.equal((await req('/api/public')).status,503);
 raw.exec("INSERT INTO counter_meta VALUES('migration_ready','1')");
 raw.prepare('INSERT INTO like_totals VALUES(?,?,?,?,?,?,?,?)').run(cid,'a1','trivia',10,'Test A','public',null,7);
 raw.prepare('INSERT INTO like_daily VALUES(?,?,?)').run(day,cid,2);
 raw.prepare('INSERT INTO like_events VALUES(?,?,?,0)').run(day,'old',cid);
 // Import does not increment prior counts; no regression or double counting.
 assert.equal((await like('old')).canonicalTotal,7);
 const first=await like('new');assert.equal(first.canonicalTotal,8);assert.equal(first.likesToday,3);
 assert.equal((await like('new')).canonicalTotal,8);
 let p=await get('/api/public?mode=trivia&bucket=10');
 assert.equal(p.items[0].totalLikes,8);assert.equal(p.items[0].likesToday,3);
 assert.equal(p.items[1].totalLikes,8);
 let r=await get('/api/ranking/total?mode=trivia');
 assert.equal(r.items.length,1);assert.equal(r.items[0].totalLikes,8);
 let today=await get('/api/ranking/today_all?mode=trivia');
 assert.equal(today.items[0].likes,3);
 let prior=await get('/api/ranking/today_all?mode=trivia&day=2025-01-01');assert.equal(prior.items.length,0);
 p=await get('/api/public_latest?mode=trivia');assert.equal(p.items[0].totalLikes,8);
 // One device, 10 distinct likes maximum; duplicate remains no-op even at the cap.
 for(let i=0;i<10;i++){const a=await like('limited',{id:'base'+i,text:'Seed '+i,source:'base'});assert.equal(a.liked,true);}
 const exceed=await req('/api/like',{clientId:'limited',id:'11',mode:'trivia',bucket:10,text:'Seed 11',source:'base'});assert.equal(exceed.status,429);
 assert.equal((await like('limited',{id:'base0',text:'Seed 0',source:'base'})).liked,false);
 p=await get('/api/public?mode=trivia&bucket=10');assert(p.items.some(x=>x.text==='Seed 0'&&x.totalLikes===1));
 // 1000 simulated distinct users, concurrent submissions in a batch and daily usage dedupe.
 const users=Array.from({length:1000},(_,i)=>'stress-'+i);
 const before=await get('/api/admin/usage',null,{'x-admin-key':'test-admin'});
 for(let i=0;i<users.length;i+=100){
   const batch=users.slice(i,i+100);
   const out=await Promise.all(batch.map(c=>like(c)));assert(out.every(x=>x.ok&&x.liked));
   const pings=await Promise.all(batch.map(deviceId=>get('/api/usage/ping',{deviceId,reason:'dau_ping'})));assert(pings.every(x=>x.ok&&x.unique));
 }
 const count=raw.prepare('SELECT total FROM like_totals WHERE canonical_id=?').get(cid).total;
 assert.equal(count,1008);
 assert.equal((await like(users[0])).canonicalTotal,1008);
 const verify=await get('/api/public?mode=trivia&bucket=10');assert.equal(verify.items.find(x=>x.id==='a1').totalLikes,1008);
 assert.equal((await get('/api/ranking/total?mode=trivia')).items[0].totalLikes,1008);
 assert.equal((await get('/api/hof?mode=trivia')).items[0].totalLikes,1008);
 const after=await get('/api/admin/usage',null,{'x-admin-key':'test-admin'});
 assert.equal(after.users,before.users+1000);assert.equal(after.likes,before.likes+1000);
 assert.equal((await get('/api/usage/ping',{deviceId:users[0],reason:'dau_ping'})).unique,false);
 assert.equal((await req('/api/admin/usage')).status,403);
 assert.equal(kvWrites,0);
 // Snapshot is intentionally daily and remains a legacy KV artifact.
 const hof=await get('/api/hof_daily');assert(hof.items.some(x=>x.totalLikes===1008));assert.equal(kvWrites,0); assert.equal((await get("/api/hof_daily")).generatedAt,hof.generatedAt);
 silent('PASS: duplicate, 10/day cap, historic day, list/rank/hof parity, 1000 distinct clients, usage counts, zero KV hot writes. D1 adapter queries='+queries+', KV reads='+kvGets);
}finally{console.log=silent;}
