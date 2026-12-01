import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID,randomBytes} from 'node:crypto';
import {Client} from 'pg';
import {BadRequestException,ConflictException,NotFoundException} from '@nestjs/common';
import {issueSessionToken} from '../src/modules/identity/session-proof.js';
import {activateOwnProfessionalOffer,parseOfferActivation} from '../src/modules/identity/offer-activation-readiness.js';
import {withdrawOwnProfessionalOffer} from '../src/modules/identity/withdraw-professional-offer.js';

test('activation accepts only exact revision and supported transitions',()=>{
 const p=randomUUID(),o=randomUUID();
 assert.deepEqual(parseOfferActivation(p,o,'"1"',{},'publish'),{profileId:p,offerId:o,revision:1,action:'publish'});
 for(const match of [undefined,'1','W/"1"','"0"','"01"','"2147483647"'])
  assert.throws(()=>parseOfferActivation(p,o,match,{},'publish'),BadRequestException);
 for(const body of [null,[],{status:'PUBLISHED'},{revision:1}])
  assert.throws(()=>parseOfferActivation(p,o,'"1"',body,'publish'),BadRequestException);
 assert.throws(()=>parseOfferActivation(p,o,'"1"',{},'archive'),BadRequestException);
});

test('PostgreSQL offer activation requires current approval and new approval after pause',{timeout:30000},async()=>{
 const db=new Client({connectionString:process.env.DATABASE_URL});
 const pepper=randomBytes(32),ownerAuth=issueSessionToken(pepper),otherAuth=issueSessionToken(pepper);
 const user=randomUUID(),person=randomUUID(),otherUser=randomUUID(),otherPerson=randomUUID();
 const profession=randomUUID(),definition=randomUUID(),profile=randomUUID(),offer=randomUUID(),staff=randomUUID();
 await db.connect();
 try{
  await db.query('BEGIN');
  await db.query("SET LOCAL statement_timeout='10s'");
  for(const [u,p,auth] of [[user,person,ownerAuth],[otherUser,otherPerson,otherAuth]] as const){
   await db.query('INSERT INTO users(id) VALUES($1)',[u]);
   await db.query('INSERT INTO persons(id,user_id) VALUES($1,$2)',[p,u]);
   await db.query("INSERT INTO sessions(id,user_id,token_hash,family_id,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 day')",[randomUUID(),u,auth.hash,randomUUID()]);
  }
  await db.query('INSERT INTO professions(id,code,name) VALUES($1,$2,$2)',[profession,profession]);
  await db.query('INSERT INTO service_definitions(id,code,name) VALUES($1,$2,$2)',[definition,definition]);
  await db.query('INSERT INTO profession_services(profession_id,service_id) VALUES($1,$2)',[profession,definition]);
  await db.query("INSERT INTO professional_profiles(id,person_id,profession_id,slug,status) VALUES($1,$2,$3,$4,'DRAFT')",[profile,person,profession,profile]);
  await db.query("INSERT INTO service_offers(id,definition_id,professional_id,title,status,delivery_mode,contacts) VALUES($1,$2,$3,'Activation test','DRAFT','online','{}'::jsonb)",[offer,definition,profile]);
  await db.query("INSERT INTO platform_admin_staff(id,user_id,role) VALUES($1,$2,'admin')",[staff,otherUser]);
  const activate=(action:'publish'|'resume',revision:number,token=ownerAuth.token)=>activateOwnProfessionalOffer(db,token,pepper,profile,offer,'"'+revision+'"',{},action);
  const state=async()=> (await db.query('SELECT status::text,revision FROM service_offers WHERE id=$1',[offer])).rows[0];
  const decide=async(revision:number,decision:'APPROVE'|'REJECT')=>{
   const id=randomUUID();
   await db.query("INSERT INTO platform_moderation_cases(id,resource_scope,subject_kind,state) VALUES($1,$2,'offer','closed')",[id,'offer:'+offer]);
   await db.query('INSERT INTO professional_offer_moderation_decisions(id,case_id,offer_id,offer_revision,actor_staff_id,decision) VALUES($1,$2,$3,$4,$5,$6)',[randomUUID(),id,offer,revision,staff,decision]);
  };
  await assert.rejects(activate('publish',1,otherAuth.token),NotFoundException);
  await assert.rejects(activate('publish',1),ConflictException);
  await assert.rejects(activate('resume',1),ConflictException);
  assert.deepEqual(await state(),{status:'DRAFT',revision:1});
  await decide(1,'APPROVE');
  await db.query('SAVEPOINT mixed_evidence');
  await decide(1,'REJECT');
  await assert.rejects(activate('publish',1),ConflictException);
  assert.deepEqual(await state(),{status:'DRAFT',revision:1});
  await db.query('ROLLBACK TO SAVEPOINT mixed_evidence');
  await db.query('RELEASE SAVEPOINT mixed_evidence');
  await db.query('SAVEPOINT open_case');
  await db.query("INSERT INTO platform_moderation_cases(id,resource_scope,subject_kind,state) VALUES($1,$2,'offer','triage')",[randomUUID(),'offer:'+offer]);
  await assert.rejects(activate('publish',1),ConflictException);
  await db.query('ROLLBACK TO SAVEPOINT open_case');
  await db.query('RELEASE SAVEPOINT open_case');
  assert.deepEqual(await activate('publish',1),{id:offer,status:'published',revision:2});
  assert.equal((await db.query('SELECT status::text FROM professional_profiles WHERE id=$1',[profile])).rows[0].status,'DRAFT');
  await assert.rejects(activate('publish',1),ConflictException);
  assert.deepEqual(await withdrawOwnProfessionalOffer(db,ownerAuth.token,pepper,profile,offer,'"2"',{},'pause'),{id:offer,status:'paused',revision:3});
  await assert.rejects(activate('resume',3),ConflictException);
  assert.deepEqual(await state(),{status:'PAUSED',revision:3});
  await decide(3,'APPROVE');
  assert.deepEqual(await activate('resume',3),{id:offer,status:'published',revision:4});
 }finally{try{await db.query('ROLLBACK');}finally{await db.end();}}
});
