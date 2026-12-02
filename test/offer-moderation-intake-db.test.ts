import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID,randomBytes} from 'node:crypto';
import {Client} from 'pg';
import {BadRequestException,ConflictException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import {issueSessionToken} from '../src/modules/identity/session-proof.js';
import {submitOwnOfferModeration} from '../src/modules/identity/submit-professional-offer-moderation.js';

test('offer moderation intake is owner scoped, revision bound and replay safe',{timeout:30000},async()=>{
 const db=new Client({connectionString:process.env.DATABASE_URL});
 const id=()=>randomUUID();
 const pepper=randomBytes(32),auth=issueSessionToken(pepper),otherAuth=issueSessionToken(pepper);
 const user=id(),person=id(),otherUser=id(),otherPerson=id(),profession=id(),definition=id(),profile=id(),offer=id();
 await db.connect();
 try{
  await db.query('BEGIN');
  await db.query("SET LOCAL statement_timeout='10s'");
  for(const [u,p,session] of [[user,person,auth],[otherUser,otherPerson,otherAuth]] as const){
   await db.query('INSERT INTO users(id) VALUES($1)',[u]);
   await db.query('INSERT INTO persons(id,user_id) VALUES($1,$2)',[p,u]);
   await db.query("INSERT INTO sessions(id,user_id,token_hash,family_id,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 day')",[id(),u,session.hash,id()]);
  }
  await db.query('INSERT INTO professions(id,code,name) VALUES($1,$2,$2)',[profession,profession]);
  await db.query('INSERT INTO service_definitions(id,code,name) VALUES($1,$2,$2)',[definition,definition]);
  await db.query("INSERT INTO professional_profiles(id,person_id,profession_id,slug,status) VALUES($1,$2,$3,$4,'DRAFT')",[profile,person,profession,profile]);
  await db.query("INSERT INTO service_offers(id,definition_id,professional_id,title,status,delivery_mode,contacts) VALUES($1,$2,$3,'Moderation test','DRAFT','online','{}'::jsonb)",[offer,definition,profile]);
  const submit=(token=auth.token,match='"1"',body:unknown={})=>submitOwnOfferModeration(db,token,pepper,profile,offer,match,body);
  await assert.rejects(submit('bad'),UnauthorizedException);
  await assert.rejects(submit(otherAuth.token),NotFoundException);
  await assert.rejects(submit(auth.token,'"2"'),ConflictException);
  await assert.rejects(submit(auth.token,'"1"',{state:'decision'}),BadRequestException);
  await assert.rejects(submit(),ConflictException,'taxonomy must be linked');
  await db.query('INSERT INTO profession_services(profession_id,service_id) VALUES($1,$2)',[profession,definition]);
  const receipt=await submit();
  assert.deepEqual(receipt,{case_id:receipt.case_id,offer_id:offer,offer_revision:1,state:'triage'});
  assert.deepEqual(await submit(),receipt);
  assert.deepEqual((await db.query('SELECT case_id::text,offer_revision FROM professional_offer_moderation_submissions WHERE offer_id=$1',[offer])).rows,[{case_id:receipt.case_id,offer_revision:1}]);
  assert.deepEqual((await db.query('SELECT status::text,revision FROM service_offers WHERE id=$1',[offer])).rows,[{status:'DRAFT',revision:1}]);
  await db.query("UPDATE platform_moderation_cases SET state='in_review' WHERE id=$1",[receipt.case_id]);
  assert.deepEqual(await submit(),{...receipt,state:'in_review'});
  await db.query("UPDATE platform_moderation_cases SET state='decision' WHERE id=$1",[receipt.case_id]);
  assert.deepEqual(await submit(),{...receipt,state:'decision'});
  await db.query('SAVEPOINT edited');
  await db.query('UPDATE service_offers SET revision=2 WHERE id=$1',[offer]);
  await assert.rejects(submit(auth.token,'"2"'),ConflictException);
  await db.query('ROLLBACK TO SAVEPOINT edited');
  await db.query('RELEASE SAVEPOINT edited');
  for(const sql of ['UPDATE professional_offer_moderation_submissions SET offer_revision=2 WHERE case_id=$1','DELETE FROM professional_offer_moderation_submissions WHERE case_id=$1']){
   await db.query('SAVEPOINT immutable');
   await assert.rejects(db.query(sql,[receipt.case_id]),(e:unknown)=>(e as {code?:string}).code==='23514');
   await db.query('ROLLBACK TO SAVEPOINT immutable');
   await db.query('RELEASE SAVEPOINT immutable');
  }
  await db.query("UPDATE platform_moderation_cases SET state='closed' WHERE id=$1",[receipt.case_id]);
  await assert.rejects(submit(),ConflictException,'closed submission without decision requires a new revision');
  assert.equal((await db.query('SELECT count(*)::int AS total FROM platform_moderation_cases WHERE resource_scope=$1',['offer:'+offer])).rows[0].total,1);
  await db.query('UPDATE service_offers SET revision=2 WHERE id=$1',[offer]);
  const next=await submit(auth.token,'"2"');
  assert.notEqual(next.case_id,receipt.case_id);
  assert.deepEqual(next,{case_id:next.case_id,offer_id:offer,offer_revision:2,state:'triage'});
 }finally{try{await db.query('ROLLBACK');}finally{await db.end();}}
});
