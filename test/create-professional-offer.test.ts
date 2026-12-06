import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHash} from 'node:crypto';
import type {PoolClient} from 'pg';
import {BadRequestException,ConflictException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import {createProfessionalOfferDraft,parseDraftOffer} from '../src/modules/identity/create-professional-offer.js';
import {issueSessionToken} from '../src/modules/identity/session-proof.js';

const profile='10000000-0000-4000-8000-000000000001';
const definition='10000000-0000-4000-8000-000000000002';
const person='10000000-0000-4000-8000-000000000003';
const profession='10000000-0000-4000-8000-000000000004';
const offer='10000000-0000-4000-8000-000000000005';
const key='draft-offer-key';
const body={definition_id:definition,title:'Demo lesson'};
const pepper=Buffer.alloc(32,7);
const {token}=issueSessionToken(pepper);
const receipt={id:offer,definition_id:definition,professional_id:profile,title:body.title,status:'draft',revision:1};
const hash=createHash('sha256').update(JSON.stringify([profile,definition,body.title])).digest('hex');

type Step={sql:RegExp;rows:unknown[];check?:(args:unknown[])=>void};
function mock(steps:Step[]){
 const pending=[...steps];
 const db={query:async(sql:string,args:unknown[])=>{
  const step=pending.shift();assert.ok(step,'unexpected SQL');assert.match(sql,step.sql);step.check?.(args);return {rows:step.rows};
 }} as unknown as Pick<PoolClient,'query'>;
 return {db,done:()=>assert.equal(pending.length,0)};
}
function owner():Step[]{return [
 {sql:/FROM sessions session/,rows:[{session_id:offer,user_id:person}]},
 {sql:/FROM persons/,rows:[{person_id:person}]},
 {sql:/FROM professional_profiles.*FOR UPDATE/,rows:[{profession_id:profession,status:'DRAFT'}],check:args=>assert.deepEqual(args,[profile,person])},
];}
const ledger={sql:/INSERT INTO idempotency_records/,rows:[{id:offer}]};
const replay={sql:/INSERT INTO idempotency_records/,rows:[]};
const prior={sql:/SELECT request_hash/,rows:[{request_hash:hash,state:'COMPLETED',response_status:201,response_body:receipt,live:true}]};

test('draft input rejects extra ownership/status fields and invalid keys',()=>{
 assert.deepEqual(parseDraftOffer(profile,{...body,title:'  Demo lesson  '},key),{profileId:profile,definitionId:definition,title:body.title,key,deliveryMode:'online',cityId:null});
 for(const bad of [null,[],{...body,status:'PUBLISHED'},{...body,professional_id:person},{...body,title:'ab'},{...body,title:'bad\nname'},{...body,definition_id:'bad'}])
  assert.throws(()=>parseDraftOffer(profile,bad,key),BadRequestException);
 for(const bad of [null,'short','contains space'])assert.throws(()=>parseDraftOffer(profile,body,bad),BadRequestException);
});
test('invalid bearer does not touch database',async()=>{
 const m=mock([]);await assert.rejects(createProfessionalOfferDraft(m.db,'bad',pepper,profile,body,key),UnauthorizedException);m.done();
});
test('foreign profile is concealed before ledger mutation',async()=>{
 const steps=owner();steps[2]={...steps[2],rows:[]};const m=mock(steps);
 await assert.rejects(createProfessionalOfferDraft(m.db,token,pepper,profile,body,key),NotFoundException);m.done();
});
test('draft creation binds taxonomy and completes ledger',async()=>{
 const m=mock([...owner(),ledger,{sql:/INSERT INTO service_offers.*'DRAFT'.*profession_services/,rows:[receipt],check:args=>assert.deepEqual(args.slice(1),[profile,body.title,profession,definition,'online',null])},{sql:/UPDATE idempotency_records/,rows:[{id:offer}],check:args=>assert.deepEqual(JSON.parse(String(args[1])),receipt)}]);
 assert.deepEqual(await createProfessionalOfferDraft(m.db,token,pepper,profile,body,key),receipt);m.done();
});
test('unrelated service definition fails without completing ledger',async()=>{
 const m=mock([...owner(),ledger,{sql:/INSERT INTO service_offers/,rows:[]}]);
 await assert.rejects(createProfessionalOfferDraft(m.db,token,pepper,profile,body,key),ConflictException);m.done();
});
test('same request replays live draft without inserting another offer',async()=>{
 const m=mock([...owner(),replay,prior,{sql:/FROM service_offers.*FOR SHARE/,rows:[receipt]}]);
 assert.deepEqual(await createProfessionalOfferDraft(m.db,token,pepper,profile,body,key),receipt);m.done();
});
test('changed payload or expired ledger conflicts',async()=>{
 for(const patch of [{request_hash:'different'},{live:false}]){
  const m=mock([...owner(),replay,{...prior,rows:[{...prior.rows[0],...patch}]}]);
  await assert.rejects(createProfessionalOfferDraft(m.db,token,pepper,profile,body,key),ConflictException);m.done();
 }
});
test('replay cannot return edited or published offer',async()=>{
 const m=mock([...owner(),replay,prior,{sql:/FROM service_offers.*FOR SHARE/,rows:[]}]);
 await assert.rejects(createProfessionalOfferDraft(m.db,token,pepper,profile,body,key),ConflictException);m.done();
});

test('in-person draft requires a city; online draft forbids one',()=>{
 const city='10000000-0000-4000-8000-0000000000c1';
 assert.deepEqual(parseDraftOffer(profile,{...body,delivery_mode:'at_location',city_id:city},key),
  {profileId:profile,definitionId:definition,title:body.title,key,deliveryMode:'at_location',cityId:city});
 for(const bad of [{...body,delivery_mode:'at_location'},{...body,delivery_mode:'teleport',city_id:city},
  {...body,delivery_mode:'online',city_id:city},{...body,city_id:city},{...body,delivery_mode:'at_customer',city_id:'nope'}])
  assert.throws(()=>parseDraftOffer(profile,bad,key),BadRequestException);
});
