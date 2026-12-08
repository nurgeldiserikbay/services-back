import 'reflect-metadata';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {Client} from 'pg';
import {Module} from '@nestjs/common';
import {NestFactory} from '@nestjs/core';
import {AccountProfessionalProfilesController} from '../src/modules/identity/account-professional-profiles.controller.js';
import {AccountBearerSessionService} from '../src/modules/identity/account-bearer-session.service.js';
import {issueSessionToken} from '../src/modules/identity/session-proof.js';
import {DatabasePool} from '../src/platform/database/database.pool.js';
import {issueAdminSessionToken} from '../src/modules/admin/admin-session-token.js';
import {decideProfessionalModerationCase} from '../src/modules/admin/admin-professional-decision.js';

test('owner submits a new profile for moderation; approval of that version unlocks publication',async()=>{
 const db=new Client({connectionString:process.env.DATABASE_URL});
 const pepper=randomBytes(32),adminPepper=randomBytes(32);
 const owner=randomUUID(),person=randomUUID(),outsider=randomUUID(),outsiderPerson=randomUUID();
 const profession=randomUUID(),service=randomUUID(),id=randomUUID(),offer=randomUUID();
 const own=issueSessionToken(pepper),foreign=issueSessionToken(pepper),admin=issueAdminSessionToken(adminPepper);
 const staff=randomUUID();
 const oldKey=process.env.ACCOUNT_SESSION_HMAC_KEY,oldFlag=process.env.SERVICES_ENABLE_PROFILE_PUBLISH;
 let app:Awaited<ReturnType<typeof NestFactory.create>>|undefined;
 process.env.ACCOUNT_SESSION_HMAC_KEY=pepper.toString('base64');
 try{
  await db.connect();await db.query('BEGIN');
  await db.query('INSERT INTO users(id) VALUES($1),($2)',[owner,outsider]);
  await db.query('INSERT INTO persons(id,user_id) VALUES($1,$2),($3,$4)',[person,owner,outsiderPerson,outsider]);
  await db.query('INSERT INTO professions(id,code,name) VALUES($1,$2,$2)',[profession,profession]);
  await db.query('INSERT INTO service_definitions(id,code,name) VALUES($1,$2,$2)',[service,service]);
  await db.query("INSERT INTO professional_profiles(id,person_id,profession_id,slug,status,title,about) VALUES($1,$2,$3,$4,'DRAFT','Barber','Classic and modern haircuts in Astana')",[id,person,profession,id]);
  await db.query("INSERT INTO service_offers(id,definition_id,professional_id,title,status,delivery_mode,contacts) VALUES($1,$2,$3,'Haircut','PUBLISHED','online','{}'::jsonb)",[offer,service,id]);
  await db.query("INSERT INTO sessions(id,user_id,token_hash,family_id,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 day'),($5,$6,$7,$8,now()+interval '1 day')",
   [randomUUID(),owner,own.hash,randomUUID(),randomUUID(),outsider,foreign.hash,randomUUID()]);
  const pool={transaction:async<T>(work:(client:Client)=>Promise<T>)=>work(db)};
  @Module({controllers:[AccountProfessionalProfilesController],providers:[AccountBearerSessionService,{provide:DatabasePool,useValue:pool}]})
  class FixtureModule{}
  app=await NestFactory.create(FixtureModule,{logger:false,abortOnError:false});
  app.setGlobalPrefix('v1');await app.listen(0,'127.0.0.1');
  const base=(await app.getUrl())+'/v1/me/professional-profiles/'+id;
  const post=(path:string,token:string,match:string,body:unknown={})=>fetch(base+path,{method:'POST',headers:{Authorization:'Bearer '+token,'If-Match':match,'Content-Type':'application/json'},body:JSON.stringify(body)});
  assert.equal((await post('/submit-moderation',own.token,'"1"')).status,404,'closed with the publication flag');
  process.env.SERVICES_ENABLE_PROFILE_PUBLISH='enabled';
  assert.equal((await post('/submit-moderation','invalid','"1"')).status,401);
  assert.equal((await post('/submit-moderation',foreign.token,'"1"')).status,404,'foreign profile is indistinguishable from missing');
  assert.equal((await post('/submit-moderation',own.token,'"1"',{force:true})).status,400);
  assert.equal((await post('/submit-moderation',own.token,'"2"')).status,409,'stale version');
  assert.equal((await post('/publish',own.token,'"1"')).status,409,'no approval yet');
  const first=await post('/submit-moderation',own.token,'"1"');
  assert.equal(first.status,201);
  const receipt=await first.json() as {case_id:string;state:string;profile_version:number};
  assert.equal(receipt.state,'decision');
  assert.equal(receipt.profile_version,1);
  const again=await post('/submit-moderation',own.token,'"1"');
  assert.equal(again.status,201);
  assert.equal((await again.json() as {case_id:string}).case_id,receipt.case_id,'idempotent resubmission');
  assert.equal((await db.query("SELECT count(*)::int AS n FROM platform_moderation_cases WHERE resource_scope=$1",['professional:'+id])).rows[0].n,1);
  assert.equal((await post('/publish',own.token,'"1"')).status,409,'open case blocks publication');
  // Moderator approves the submitted version through the real decision path.
  await db.query("INSERT INTO platform_admin_staff(id,user_id,role) VALUES($1,$2,'operator')",[staff,outsider]);
  await db.query('INSERT INTO platform_admin_grants(id,staff_id,scope) VALUES($1,$2,$3)',[randomUUID(),staff,'professional:'+id]);
  await db.query("INSERT INTO platform_admin_sessions(id,staff_id,token_hash,mfa_verified_at,expires_at) VALUES($1,$2,$3,now()-interval '1 minute',now()+interval '1 hour')",[randomUUID(),staff,admin.tokenHash]);
  await db.query("INSERT INTO platform_admin_totp_factors(staff_id,encrypted_secret,key_version,created_at,activated_at) VALUES($1,'integration-test-placeholder-encrypted-envelope','test-v1',now()-interval '4 minutes',now()-interval '3 minutes')",[staff]);
  await decideProfessionalModerationCase(db as never,admin.token,adminPepper,receipt.case_id,{profile_id:id,profile_version:1,decision:'APPROVE'});
  assert.equal((await post('/submit-moderation',own.token,'"1"')).status,409,'decided version cannot be resubmitted');
  const published=await post('/publish',own.token,'"1"');
  assert.equal(published.status,201);
  assert.equal((await db.query('SELECT status FROM professional_profiles WHERE id=$1',[id])).rows[0].status,'PUBLISHED');
  assert.equal((await post('/submit-moderation',own.token,'"2"')).status,409,'nothing unpublished to submit');
 }finally{
  await app?.close();
  await db.query('ROLLBACK').catch(()=>{});await db.end();
  if(oldKey===undefined)delete process.env.ACCOUNT_SESSION_HMAC_KEY;else process.env.ACCOUNT_SESSION_HMAC_KEY=oldKey;
  if(oldFlag===undefined)delete process.env.SERVICES_ENABLE_PROFILE_PUBLISH;else process.env.SERVICES_ENABLE_PROFILE_PUBLISH=oldFlag;
 }
});
