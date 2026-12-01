import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {Client} from 'pg';
import {BadRequestException,ConflictException,UnauthorizedException} from '@nestjs/common';
import {issueAdminSessionToken} from '../src/modules/admin/admin-session-token.js';
import {parseOfferDecision,decideOfferModerationCase} from '../src/modules/admin/admin-offer-decision.js';

test('offer moderation requires live scoped MFA and records exact revision without publishing',{timeout:30000},async()=>{
 const db=new Client({connectionString:process.env.DATABASE_URL});
 const pepper=randomBytes(32),token=issueAdminSessionToken(pepper);
 const user=randomUUID(),person=randomUUID(),staff=randomUUID(),session=randomUUID(),profession=randomUUID(),definition=randomUUID(),profile=randomUUID(),offer=randomUUID(),caseId=randomUUID(),grant=randomUUID();
 const body={offer_id:offer,offer_revision:1,decision:'APPROVE'};
 await db.connect();
 try{
  await db.query('BEGIN');
  await db.query("SET LOCAL statement_timeout='10s'");
  await db.query('INSERT INTO users(id) VALUES($1)',[user]);
  await db.query('INSERT INTO persons(id,user_id) VALUES($1,$2)',[person,user]);
  await db.query('INSERT INTO professions(id,code,name) VALUES($1,$2,$2)',[profession,profession]);
  await db.query('INSERT INTO service_definitions(id,code,name) VALUES($1,$2,$2)',[definition,definition]);
  await db.query('INSERT INTO profession_services(profession_id,service_id) VALUES($1,$2)',[profession,definition]);
  await db.query("INSERT INTO professional_profiles(id,person_id,profession_id,slug,status) VALUES($1,$2,$3,$4,'DRAFT')",[profile,person,profession,profile]);
  await db.query("INSERT INTO service_offers(id,definition_id,professional_id,title,status,delivery_mode,contacts) VALUES($1,$2,$3,'Test offer','DRAFT','online','{}'::jsonb)",[offer,definition,profile]);
  await db.query("INSERT INTO platform_admin_staff(id,user_id,role) VALUES($1,$2,'operator')",[staff,user]);
  await db.query('INSERT INTO platform_admin_grants(id,staff_id,scope) VALUES($1,$2,$3)',[grant,staff,'offer:'+offer]);
  await db.query("INSERT INTO platform_admin_sessions(id,staff_id,token_hash,mfa_verified_at,expires_at) VALUES($1,$2,$3,now()-interval '1 minute',now()+interval '1 hour')",[session,staff,token.tokenHash]);
  await db.query("INSERT INTO platform_admin_totp_factors(staff_id,encrypted_secret,key_version,created_at,activated_at) VALUES($1,'integration-test-placeholder-encrypted-envelope','test-v1',now()-interval '4 minutes',now()-interval '3 minutes')",[staff]);
  await db.query("INSERT INTO platform_moderation_cases(id,resource_scope,subject_kind,state) VALUES($1,$2,'offer','decision')",[caseId,'offer:'+offer]);
  const decide=(value:unknown=body,id=caseId)=>decideOfferModerationCase(db,token.token,pepper,id,value);
  assert.deepEqual(parseOfferDecision(caseId,body),{caseId,offerId:offer,offerRevision:1,decision:'APPROVE'});
  for(const invalid of [null,{},[],{...body,secret:true},{...body,decision:'ALLOW'},{...body,offer_revision:0},{...body,offer_revision:'1'}])
   assert.throws(()=>parseOfferDecision(caseId,invalid),BadRequestException);
  await assert.rejects(decide({...body,offer_revision:2}),ConflictException);
  await db.query("UPDATE platform_admin_staff SET role='auditor' WHERE id=$1",[staff]);
  await assert.rejects(decide(),UnauthorizedException);
  await db.query("UPDATE platform_admin_staff SET role='operator' WHERE id=$1",[staff]);
  await db.query('UPDATE platform_admin_grants SET scope=$2 WHERE id=$1',[grant,'professional:'+profile]);
  await assert.rejects(decide(),UnauthorizedException);
  await db.query('UPDATE platform_admin_grants SET scope=$2 WHERE id=$1',[grant,'offer:'+offer]);
  await db.query("UPDATE platform_admin_sessions SET mfa_verified_at=now()-interval '16 minutes' WHERE id=$1",[session]);
  await assert.rejects(decide(),UnauthorizedException);
  await db.query("UPDATE platform_admin_sessions SET mfa_verified_at=now()-interval '1 minute' WHERE id=$1",[session]);
  const wrongCase=randomUUID();
  await db.query("INSERT INTO platform_moderation_cases(id,resource_scope,subject_kind,state) VALUES($1,$2,'offer','decision')",[wrongCase,'offer:'+randomUUID()]);
  await assert.rejects(decide(body,wrongCase),ConflictException);
  assert.equal((await db.query('SELECT state FROM platform_moderation_cases WHERE id=$1',[caseId])).rows[0].state,'decision');
  assert.equal((await db.query('SELECT count(*)::int AS total FROM professional_offer_moderation_decisions WHERE offer_id=$1',[offer])).rows[0].total,0);
  const receipt=await decide();
  assert.deepEqual(receipt,{case_id:caseId,offer_id:offer,offer_revision:1,decision:'APPROVE'});
  assert.deepEqual(await decide(),receipt);
  await assert.rejects(decide({...body,decision:'REJECT'}),ConflictException);
  assert.deepEqual((await db.query('SELECT decision,offer_revision,actor_staff_id::text AS actor FROM professional_offer_moderation_decisions WHERE case_id=$1',[caseId])).rows,[{decision:'APPROVE',offer_revision:1,actor:staff}]);
  assert.equal((await db.query('SELECT state FROM platform_moderation_cases WHERE id=$1',[caseId])).rows[0].state,'closed');
  assert.deepEqual((await db.query('SELECT status::text,revision FROM service_offers WHERE id=$1',[offer])).rows,[{status:'DRAFT',revision:1}]);
  await db.query('UPDATE platform_admin_sessions SET revoked_at=now() WHERE id=$1',[session]);
  await assert.rejects(decide(),UnauthorizedException);
 }finally{try{await db.query('ROLLBACK');}finally{await db.end();}}
});
