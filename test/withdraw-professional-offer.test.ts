import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {BadRequestException,ConflictException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import {parseOfferWithdrawal,withdrawOwnProfessionalOffer} from '../src/modules/identity/withdraw-professional-offer.js';
import {issueSessionToken} from '../src/modules/identity/session-proof.js';
const profile=randomUUID(),offer=randomUUID(),person=randomUUID();
const pepper=Buffer.alloc(32,8),{token}=issueSessionToken(pepper);
type Step={sql:RegExp;rows:unknown[];args?:unknown[]};
function fixture(steps:Step[]){
 const queue=[...steps];
 const db={query:async(sql:string,args:unknown[])=>{
  const step=queue.shift();assert.ok(step,'unexpected SQL');assert.match(sql,step.sql);
  if(step.args)assert.deepEqual(args,step.args);
  return {rows:step.rows};
 }} as unknown as Pick<PoolClient,'query'>;
 return {db,done:()=>assert.equal(queue.length,0)};
}
const identity=():Step[]=>[
 {sql:/FROM sessions session/,rows:[{session_id:randomUUID(),user_id:randomUUID()}]},
 {sql:/FROM persons/,rows:[{person_id:person}]},
];
const owned:Step={sql:/FROM professional_profiles.*FOR UPDATE/,rows:[{id:profile}],args:[profile,person]};
const locked=(status:string,revision=1):Step=>({sql:/FROM service_offers.*organization_id IS NULL.*FOR UPDATE/,rows:[{status,revision}],args:[offer,profile]});
const activity=(blocked:boolean,action='pause'):Step=>({sql:/platform_moderation_cases[\s\S]*service_requests[\s\S]*'PENDING','ACCEPTED'[\s\S]*service_assignments[\s\S]*'PROPOSED','ACCEPTED'/,rows:[{blocked}],args:[offer,action]});
const run=(db:Pick<PoolClient,'query'>,action:unknown='pause',proof=token)=>withdrawOwnProfessionalOffer(db,proof,pepper,profile,offer,'"1"',{},action);
test('withdrawal command only accepts empty body, exact revision and allowed action',()=>{
 assert.deepEqual(parseOfferWithdrawal(profile,offer,'"1"',{},'pause'),{profileId:profile,offerId:offer,revision:1,action:'pause'});
 for(const match of [undefined,'1','W/"1"','"0"','"2147483647"','"01"'])assert.throws(()=>parseOfferWithdrawal(profile,offer,match,{},'pause'),BadRequestException);
 for(const body of [null,[],{status:'ARCHIVED'},{revision:1}])assert.throws(()=>parseOfferWithdrawal(profile,offer,'"1"',body,'pause'),BadRequestException);
 for(const action of ['publish','resume','delete',null])assert.throws(()=>parseOfferWithdrawal(profile,offer,'"1"',{},action),BadRequestException);
});
test('invalid bearer and foreign targets cannot mutate offers',async()=>{
 const invalid=fixture([]);await assert.rejects(run(invalid.db,'pause','bad'),UnauthorizedException);invalid.done();
 for(const steps of [[...identity(),{...owned,rows:[]}],[...identity(),owned,{...locked('PUBLISHED'),rows:[]}]]){
  const f=fixture(steps);await assert.rejects(run(f.db),NotFoundException);f.done();
 }
});
test('invalid transitions and stale revisions reject before checking obligations',async()=>{
 for(const [action,status,revision] of [['pause','DRAFT',1],['pause','PAUSED',1],['archive','PUBLISHED',1],['archive','ARCHIVED',1],['pause','PUBLISHED',2]] as const){
  const f=fixture([...identity(),owned,locked(status,revision)]);await assert.rejects(run(f.db,action),ConflictException);f.done();
 }
});
test('active obligations or missing obligation evidence block withdrawal',async()=>{
 for(const row of [activity(true),{...activity(false),rows:[]}]){
  const f=fixture([...identity(),owned,locked('PUBLISHED'),row]);await assert.rejects(run(f.db),ConflictException);f.done();
 }
});
test('permitted transitions increment revision with guarded owner and status predicates',async()=>{
 for(const [action,from,to] of [['pause','PUBLISHED','PAUSED'],['archive','DRAFT','ARCHIVED'],['archive','PAUSED','ARCHIVED']] as const){
  const row={id:offer,status:to.toLowerCase(),revision:2};
  const f=fixture([...identity(),owned,locked(from),activity(false,action),{sql:/UPDATE service_offers.*revision=revision\+1.*organization_id IS NULL.*revision=\$3.*status::text=\$4/,rows:[row],args:[offer,profile,1,from,to]}]);
  assert.deepEqual(await run(f.db,action),row);f.done();
 }
});
test('guarded update with no result is conflict',async()=>{
 const f=fixture([...identity(),owned,locked('PUBLISHED'),activity(false),{sql:/UPDATE service_offers/,rows:[]}]);
 await assert.rejects(run(f.db),ConflictException);f.done();
});

test('active moderation blocks archive of draft and paused offers',async()=>{
 for(const status of ['DRAFT','PAUSED']){
  const f=fixture([...identity(),owned,locked(status),activity(true,'archive')]);
  await assert.rejects(run(f.db,'archive'),ConflictException);f.done();
 }
});
