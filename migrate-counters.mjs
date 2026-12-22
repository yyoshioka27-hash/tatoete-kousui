// Offline: reads a complete, frozen KV export with [{key,value}].
// Produces SQL for an EMPTY staging D1; never connects to Cloudflare or auto-enables it.
import fs from 'node:fs';
const [input,output] = process.argv.slice(2);
if(!input||!output) { console.error('node migrate-counters.mjs kv-export.json counters-import.sql');process.exit(1); }
const raw=JSON.parse(fs.readFileSync(input,'utf8'));
if(!Array.isArray(raw)||!raw.length)throw new Error('Expected a nonempty complete export array');
const mode=v=>v==='fun'||v==='comedy'?'fun':v==='trivia'?'trivia':'';
const bucket=v=>v===null||v===undefined||String(v).trim()===''||!Number.isFinite(Number(v))?null:Math.max(0,Math.min(100,Math.round(Number(v)/10)*10));
const canonicalText=t=>String(t||'').normalize('NFKC').replace(/\r\n/g,'\n').replace(/\r/g,'\n').replace(/[ \t\u3000]+/g,' ').replace(/\n+/g,'\n').replace(/\s*[%％]\s*/g,'%').replace(/\s*[:：]\s*/g,'：').replace(/[‐-‒–—―ー]+/g,'ー').replace(/[!！?？。．、,，;；]+$/g,'').trim().toLowerCase();
const canonical=(m,b,t)=>`m:${mode(m)||'trivia'}|b:${bucket(b)??0}|t:${canonicalText(t)}`;
const parts=k=>/^m:(trivia|fun)\|b:(\d{1,3})\|t:([\s\S]+)$/.exec(k);
const n=v=>Number.isSafeInteger(Number(v))&&Number(v)>=0?Number(v):0;
function strictN(v,k) {if(!/^\d+$/.test(String(v))||!Number.isSafeInteger(Number(v)))throw new Error('Invalid counter '+k);return n(v)}
const val=x=>typeof x==='string'?(()=>{try{return JSON.parse(x)}catch{return x}})():x;
const keyOf=x=>String(x.key??x.name??'');
const quote=v=>v===null?'NULL':typeof v==='number'?String(v):"'"+String(v).replaceAll("'","''")+"'";
const t=new Map(),daily=new Map(),events=new Map(),seen=new Map(),metrics=new Map(),keySet=new Set(),issues=[];
function ensure(k) {
  if(!t.has(k)) {const a=parts(k);if(!a||bucket(a[2])!==Number(a[2]))throw Error('Bad canonical key '+k);t.set(k,{key:k,id:k,mode:a[1],bucket:Number(a[2]),text:a[3],source:'unknown',pen:null,publicTotal:0,canonTotal:null});}
  return t.get(k);
}
function addItem(v) {
  if(!v||typeof v!=='object'||!v.text||!mode(v.mode)||bucket(v.bucket)===null)return;
  const r=ensure(canonical(v.mode,v.bucket,v.text));
  const count=Math.max(n(v.likes),n(v.totalLikes),n(v.canonicalTotal),n(v.totalLikeCount));
  r.publicTotal=Math.max(r.publicTotal,count);
  if(r.source==='unknown'||r.id===r.key||v.penName) {
    r.id=String(v.id||v.key||r.id);r.text=String(v.text);r.source=['base','json','public'].includes(v.source)?v.source:'public';r.pen=v.penName?String(v.penName):null;
  }
}
const pair=(a,b)=>JSON.stringify([a,b]);
for(const entry of raw) {
  const k=keyOf(entry);if(!k||keySet.has(k))throw Error('Duplicate/missing export key '+k);keySet.add(k);
  const v=val(entry.value);
  if(k.startsWith('public:'))addItem(v);
  if(k==='idx:public'||k.startsWith('idx:public:')||k.startsWith('idx:public_latest:')) {if(Array.isArray(v))v.forEach(addItem);else issues.push({key:k,reason:'index_not_array'});}
  if(k.startsWith('likes_total_canon:')) {const r=ensure(k.slice('likes_total_canon:'.length));r.canonTotal=strictN(v,k);}
  const d=/^likes:(\d{4}-\d{2}-\d{2}):canon:([\s\S]+)$/.exec(k);if(d){ensure(d[2]);daily.set(pair(d[1],d[2]),strictN(v,k));}
  const e=/^like:(\d{4}-\d{2}-\d{2}):(.+?):(m:(?:trivia|fun)\|b:\d{1,3}\|t:[\s\S]+)$/.exec(k);if(e){ensure(e[3]);events.set(JSON.stringify([e[1],e[2],e[3]]),true);} else if(k.startsWith('like:'))issues.push({key:k,reason:'unparsed_dedupe'});
  const u=/^usage:seen:(\d{4}-\d{2}-\d{2}):(.+)$/.exec(k);if(u)seen.set(pair(u[1],u[2]),true);
  const c=/^usage:count:(\d{4}-\d{2}-\d{2})$/.exec(k);if(c)metrics.set(pair(c[1],'users'),strictN(v,k));
  const m=/^usage:metric:(\d{4}-\d{2}-\d{2}):([\w_]+)$/.exec(k);if(m)metrics.set(pair(m[1],m[2]),strictN(v,k));
}
if(!keySet.has('idx:public'))issues.push({reason:'missing_main_index'});
const dailyEventCount=new Map(), seenCount=new Map();
for(const k of events.keys()){const [d,client,canon]=JSON.parse(k);const p=pair(d,canon);dailyEventCount.set(p,(dailyEventCount.get(p)||0)+1);}
for(const [k,count] of dailyEventCount) {const old=daily.get(k)||0;if(old<count)issues.push({key:k,reason:'daily_counter_under_dedupe',old,count});daily.set(k,Math.max(old,count));}
for(const k of seen.keys()){const [d]=JSON.parse(k);const p=pair(d,'users');seenCount.set(p,(seenCount.get(p)||0)+1);}
for(const [k,count] of seenCount){const old=metrics.get(k)||0;if(old<count)issues.push({key:k,reason:'user_counter_under_seen',old,count});metrics.set(k,Math.max(old,count));}
const maxDaily=new Map();for(const [k,v] of daily){const [,id]=JSON.parse(k);maxDaily.set(id,Math.max(maxDaily.get(id)||0,v));}
const sql=[],add=(table,cols,values)=>sql.push(`INSERT INTO ${table}(${cols}) VALUES(${values.map(quote).join(',')});`);
for(const r of t.values()){
  if(r.canonTotal!==null&&r.publicTotal!==r.canonTotal)issues.push({key:r.key,reason:'legacy_total_disagreement',canonical:r.canonTotal,public:r.publicTotal});
  if(r.source==='unknown')issues.push({key:r.key,reason:'missing_catalog_metadata'});
  // A like day is a lower bound on total, not an additional source to sum.
  let total=Math.max(r.publicTotal,r.canonTotal||0);
  total=Math.max(total,maxDaily.get(r.key)||0);
  add('like_totals','canonical_id,item_id,mode,bucket,text,source,pen_name,total',[r.key,r.id,r.mode,r.bucket,r.text,r.source,r.pen,total]);
}
for(const [k,v] of daily)add('like_daily','day,canonical_id,total',[...JSON.parse(k),v]);
for(const k of events.keys())add('like_events','day,client_id,canonical_id,live',[...JSON.parse(k),0]);
for(const k of seen.keys())add('usage_seen','day,device_id,live',[...JSON.parse(k),0]);
for(const [k,v] of metrics)add('usage_metrics','day,metric,total',[...JSON.parse(k),v]);
const report={keys:keySet.size,items:t.size,daily:daily.size,dedupe:events.size,users:seen.size,metrics:metrics.size,issues,
  warning:'Complete export and reconciliation approval required. Do not enable until validated. No migration_ready flag emitted.'};
fs.writeFileSync(output,sql.join('\n')+'\n',{flag:'wx'});
fs.writeFileSync(output+'.report.json',JSON.stringify(report,null,2),{flag:'wx'});
console.log(JSON.stringify({...report,issues:issues.length}));
