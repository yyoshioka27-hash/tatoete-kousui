import assert from 'node:assert/strict';
import worker from './worker.js';
const original=globalThis.fetch;
let calls=0;
globalThis.fetch=async(url,options)=>{
 calls++;
 const u=new URL(url);
 assert.equal(u.hostname,'api.open-meteo.com');
 assert.equal(u.searchParams.get('latitude'),'38.26');
 assert.equal(u.searchParams.get('longitude'),'140.87');
 assert.equal(u.searchParams.get('hourly'),'precipitation_probability');
 assert.equal(options.cf.cacheTtlByStatus['200-299'],300);
 return new Response(JSON.stringify({timezone:'Asia/Tokyo',hourly:{time:['2026-12-22T06:00'],precipitation_probability:[20]}}),{status:200});
};
try{
 let r=await worker.fetch(new Request('https://test.invalid/api/forecast?lat=&lon=140.87'),{},{});
 assert.equal(r.status,400);assert.equal(calls,0);
 r=await worker.fetch(new Request('https://test.invalid/api/forecast?lat=38.26&lon=140.87&evil=1'),{},{});
 assert.equal(r.status,200);assert.equal((await r.json()).hourly.precipitation_probability[0],20);assert.equal(calls,1);
 globalThis.fetch=async()=>new Response('',{status:429});
 r=await worker.fetch(new Request('https://test.invalid/api/forecast?lat=38.26&lon=140.87'),{},{});
 assert.equal(r.status,429);
 console.log('PASS: valid coordinates, fixed upstream URL, caching, invalid input, rate-limit passthrough');
}finally{globalThis.fetch=original;}
