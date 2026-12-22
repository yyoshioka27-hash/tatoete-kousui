import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {DatabaseSync} from 'node:sqlite';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'rain-migrate-'));
try {
 const day='2026-12-22',id='m:trivia|b:10|t:test a';
 const input=[
  {key:'idx:public',value:[{id:'a',mode:'trivia',bucket:10,text:'Test A',likes:8}]},
  {key:'public:a',value:JSON.stringify({id:'a',mode:'trivia',bucket:10,text:'Test A',likes:7})},
  {key:'likes_total_canon:'+id,value:'6'},
  {key:'likes:'+day+':canon:'+id,value:'1'},
  {key:'like:'+day+':old:'+id,value:'1'},
  {key:'like:'+day+':old2:'+id,value:'1'},
  {key:'usage:seen:'+day+':old',value:'1'},
  {key:'usage:count:'+day,value:'0'}
 ];
 const source=path.join(tmp,'export.json'),sql=path.join(tmp,'import.sql');
 fs.writeFileSync(source,JSON.stringify(input));execFileSync(process.execPath,[new URL('./migrate-counters.mjs',import.meta.url).pathname,source,sql]);
 const db=new DatabaseSync(':memory:');db.exec(fs.readFileSync(new URL('./counters-schema.sql',import.meta.url),'utf8'));db.exec(fs.readFileSync(sql,'utf8'));
 assert.equal(db.prepare('select total from like_totals where canonical_id=?').get(id).total,8);
 assert.equal(db.prepare('select total from like_daily where day=? and canonical_id=?').get(day,id).total,2);
 assert.equal(db.prepare('select total from usage_metrics where day=? and metric=?').get(day,'users').total,1);
 assert.equal(db.prepare('select count(*) as n from counter_meta').get().n,0);
 const report=JSON.parse(fs.readFileSync(sql+'.report.json','utf8'));assert(report.issues.some(x=>x.reason==='legacy_total_disagreement'));
 assert(report.issues.some(x=>x.reason==='daily_counter_under_dedupe'));
 console.log('PASS: offline migration, no double count, discrepancies reported, activation disabled');
}finally{fs.rmSync(tmp,{recursive:true,force:true});}
