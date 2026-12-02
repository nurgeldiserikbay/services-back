import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {BadRequestException,ConflictException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import {parseDraftOfferEdit,updateOwnProfessionalOfferDraft} from '../src/modules/identity/update-professional-offer.js';
import {issueSessionToken} from '../src/modules/identity/session-proof.js';
const profile=randomUUID(),offer=randomUUID(),person=randomUUID(),definition=randomUUID();
const pepper=Buffer.alloc(32,8),{token}=issueSessionToken(pepper);
const body={title:' Updated lesson ',price_label:null};
type Step={sql:RegExp;rows:unknown[];check?:(args:unknown[])=>void};
function fixture(steps:Step[]){
 const queue=[...steps];
 const db={query:async(sql:string,args:unknown[])=>{
  const step=queue.shift();assert.ok(step,'unexpected SQL');assert.match(sql,step.sql);step.check?.(args);return {rows:step.rows};
 }} as unknown as Pick<PoolClient,'query'>;
 return {db,done:()=>assert.equal(queue.length,0)};
}
const identity=():Step[]=>[
 {sql:/FROM sessions session/,rows:[{session_id:randomUUID(),user_id:randomUUID()}]},
 {sql:/FROM persons/,rows:[{person_id:person}]},
];
const owned=(status='DRAFT'):Step=>({sql:/FROM professional_profiles.*FOR UPDATE/,rows:[{status}],check:args=>assert.deepEqual(args,[profile,person])});
const locked=(status='DRAFT',revision=1):Step=>({sql:/FROM service_offers.*organization_id IS NULL.*FOR UPDATE/,rows:[{status,revision}],check:args=>assert.deepEqual(args,[offer,profile])});
const activity=(blocked=false):Step=>({sql:/platform_moderation_cases[\s\S]*service_requests[\s\S]*service_assignments/,rows:[{blocked}],check:args=>assert.deepEqual(args,[offer])});
const edit=(db:Pick<PoolClient,'query'>,proof=token)=>updateOwnProfessionalOfferDraft(db,proof,pepper,profile,offer,'"1"',body);
test('draft edit normalizes title and supports explicit null price',()=>{
 assert.deepEqual(parseDraftOfferEdit(profile,offer,'"1"',body),{profileId:profile,offerId:offer,revision:1,title:'Updated lesson',priceLabel:null});
 assert.deepEqual(parseDraftOfferEdit(profile,offer,'"2"',{price_label:' 5000 KZT '}),{profileId:profile,offerId:offer,revision:2,priceLabel:'5000 KZT'});
});
test('draft edit rejects invalid revision, ownership fields and malformed input',()=>{
 for(const match of [undefined,'1','W/"1"','"0"','"2147483647"','"01"'])assert.throws(()=>parseDraftOfferEdit(profile,offer,match,body),BadRequestException);
 for(const invalid of [null,[],{}, {...body,status:'PUBLISHED'}, {...body,professional_id:person}, {title:'ab'},{title:'bad\nname'},{title:'x'.repeat(201)},{price_label:''},{price_label:100},{price_label:'x'.repeat(161)},{delivery_mode:'online'},{currency:'KZT'}])
  assert.throws(()=>parseDraftOfferEdit(profile,offer,'"1"',invalid),BadRequestException);
 assert.throws(()=>parseDraftOfferEdit('bad',offer,'"1"',body),BadRequestException);
 assert.throws(()=>parseDraftOfferEdit(profile,'bad','"1"',body),BadRequestException);
});
test('invalid bearer cannot reach database',async()=>{
 const f=fixture([]);await assert.rejects(edit(f.db,'bad'),UnauthorizedException);f.done();
});
test('foreign profile or offer is concealed before update',async()=>{
 for(const steps of [[...identity(),{...owned(),rows:[]}],[...identity(),owned(),{...locked(),rows:[]}]]){
  const f=fixture(steps);await assert.rejects(edit(f.db),NotFoundException);f.done();
 }
});
test('paused and archived profiles reject edits',async()=>{
 for(const status of ['PAUSED','ARCHIVED']){
  const f=fixture([...identity(),owned(status)]);await assert.rejects(edit(f.db),ConflictException);f.done();
 }
});
test('stale revision and public or archived offers reject edits',async()=>{
 for(const row of [locked('DRAFT',2),locked('PUBLISHED'),locked('ARCHIVED')]){
  const f=fixture([...identity(),owned(),row]);await assert.rejects(edit(f.db),ConflictException);f.done();
 }
});
test('draft update binds owner profile, revision and explicit price removal',async()=>{
 const row={id:offer,definition_id:definition,title:'Updated lesson',status:'draft',revision:2,delivery_mode:'online',price_label:null};
 const f=fixture([...identity(),owned(),locked(),activity(),{sql:/UPDATE service_offers.*revision=revision\+1.*status::text=\$8/,rows:[row],check:args=>assert.deepEqual(args,[offer,profile,1,true,'Updated lesson',true,null,'DRAFT'])}]);
 assert.deepEqual(await edit(f.db),row);f.done();
});
test('failed guarded update produces conflict',async()=>{
 const f=fixture([...identity(),owned(),locked(),activity(),{sql:/UPDATE service_offers/,rows:[]}]);
 await assert.rejects(edit(f.db),ConflictException);f.done();
});

test('draft and paused edits reject active moderation or obligations',async()=>{
 for(const status of ['DRAFT','PAUSED']){
  const f=fixture([...identity(),owned(),locked(status),activity(true)]);
  await assert.rejects(edit(f.db),ConflictException);f.done();
 }
});
test('paused edit preserves status and increments revision',async()=>{
 const row={id:offer,definition_id:definition,title:'Updated lesson',status:'paused',revision:2,delivery_mode:'online',price_label:null};
 const f=fixture([...identity(),owned(),locked('PAUSED'),activity(),{sql:/UPDATE service_offers.*status::text=\$8/,rows:[row],check:args=>assert.deepEqual(args,[offer,profile,1,true,'Updated lesson',true,null,'PAUSED'])}]);
 assert.deepEqual(await edit(f.db),row);f.done();
});
