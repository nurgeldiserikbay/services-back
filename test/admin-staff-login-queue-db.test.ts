import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {Client} from 'pg';
import {NestFactory} from '@nestjs/core';
import type {INestApplication} from '@nestjs/common';
import {issueSessionToken} from '../src/modules/identity/session-proof.js';
import {base32} from '../scripts/admin-staff.js';

const run=promisify(execFile);

function decodeBase32(text:string):Buffer{
 const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
 let bits=0,value=0;const out:number[]=[];
 for(const char of text){
  value=(value<<5)|alphabet.indexOf(char);bits+=5;
  if(bits>=8){out.push((value>>>(bits-8))&255);bits-=8;}
 }
 return Buffer.from(out);
}
function totp(secret:Buffer,at:number):string{
 const input=Buffer.alloc(8);input.writeBigUInt64BE(BigInt(Math.floor(at/30_000)));
 const digest=createHmac('sha1',secret).update(input).digest();
 const offset=digest[digest.length-1]&15;
 return String((digest.readUInt32BE(offset)&0x7fffffff)%1_000_000).padStart(6,'0');
}

test('base32 matches RFC 4648 vectors',()=>{
 assert.equal(base32(Buffer.from('foobar')),'MZXW6YTBOI');
 assert.equal(decodeBase32('MZXW6YTBOI').toString(),'foobar');
});

/**
 * Whole pilot path against real PostgreSQL: provision staff with the CLI,
 * activate the authenticator, exchange a fresh account session + TOTP for
 * an admin session over HTTP, then see the queue and take a case.
 */
test('staff CLI, admin TOTP sign-in and moderation queue claim work end to end',async()=>{
 const env={
  ...process.env,
  ADMIN_TOTP_KEYS:'t1:'+randomBytes(32).toString('base64')+',t2:'+randomBytes(32).toString('base64'),
 };
 const keys={
  account:randomBytes(32),admin:randomBytes(32),bff:randomBytes(32),
 };
 const saved={...process.env};
 const db=new Client({connectionString:process.env.DATABASE_URL});
 await db.connect();
 const userId=randomUUID(),otherUserId=randomUUID();
 const email=`moderator-${userId.slice(0,8)}@example.test`;
 const caseId=randomUUID(),takenCaseId=randomUUID();
 const scope='professional:'+randomUUID(),takenScope='organization:'+randomUUID();
 let app:INestApplication|undefined;
 const cli=(...args:string[])=>run('npx',['tsx','scripts/admin-staff.ts',...args],{env});
 try{
  await db.query('INSERT INTO users(id,email) VALUES($1,$2)',[userId,email]);
  await assert.rejects(cli('add','missing-'+email,'operator'),/sign in on the site once/);

  const added=await cli('add',email,'operator');
  const secretText=/secret \(shown once\): ([A-Z2-7]+)/.exec(added.stdout)?.[1];
  assert.ok(secretText,'CLI prints the authenticator secret');
  assert.match(added.stdout,/otpauth:\/\/totp\/Services%20Admin%3A/);
  const secret=decodeBase32(secretText);
  const stored=await db.query<{encrypted_secret:string;key_version:string}>(`
   SELECT f.encrypted_secret,f.key_version FROM platform_admin_totp_factors f
   JOIN platform_admin_staff s ON s.id=f.staff_id WHERE s.user_id=$1`,[userId]);
  assert.equal(stored.rows[0].key_version,'t2','newest key version seals new factors');
  assert.ok(!stored.rows[0].encrypted_secret.includes(secretText));

  await assert.rejects(cli('activate',email,'000000'===totp(secret,Date.now())?'111111':'000000'),/Code not accepted/);
  const activated=await cli('activate',email,totp(secret,Date.now()));
  assert.match(activated.stdout,/Authenticator active/);
  const listed=await cli('list');
  assert.match(listed.stdout,new RegExp(email.replace(/[.]/g,'\\.')+'\\s+operator\\s+active'));

  // Somebody else already holds the second case.
  await db.query('INSERT INTO users(id) VALUES($1)',[otherUserId]);
  await db.query(`INSERT INTO platform_admin_staff(id,user_id,role) VALUES(gen_random_uuid(),$1,'operator')`,[otherUserId]);
  await db.query(`INSERT INTO platform_admin_grants(id,staff_id,scope)
   SELECT gen_random_uuid(),id,$2 FROM platform_admin_staff WHERE user_id=$1`,[otherUserId,takenScope]);
  await db.query(`INSERT INTO platform_moderation_cases(id,resource_scope,subject_kind,state,created_at)
   VALUES($1,$2,'professional','triage',now()-interval '100 years'),($3,$4,'organization','triage',now()-interval '100 years')`,
  [caseId,scope,takenCaseId,takenScope]);

  Object.assign(process.env,{
   SERVICES_ENABLE_ADMIN_MFA_PRIVATE_HTTP:'enabled',
   SERVICES_ENABLE_PLATFORM_MODERATION_HTTP:'enabled',
   ADMIN_TOTP_KEYS:env.ADMIN_TOTP_KEYS,
   ACCOUNT_SESSION_HMAC_KEY:keys.account.toString('base64'),
   PLATFORM_ADMIN_SESSION_HMAC_KEY:keys.admin.toString('base64'),
   ADMIN_MFA_BFF_KEY:keys.bff.toString('base64'),
  });
  // The private MFA route is mounted from the environment at import time.
  const {AppModule}=await import('../src/modules/app.module.js');
  app=await NestFactory.create(AppModule,{logger:false});
  app.setGlobalPrefix('v1');
  await app.listen(0,'127.0.0.1');
  const address=app.getHttpServer().address();
  assert.ok(address&&typeof address!=='string');
  const base=`http://127.0.0.1:${address.port}/v1`;

  // A fresh account session, as the email-code sign-in would create.
  const account=issueSessionToken(keys.account);
  await db.query(`INSERT INTO sessions(id,user_id,token_hash,family_id,expires_at)
   VALUES(gen_random_uuid(),$1,$2,gen_random_uuid(),now()+interval '1 hour')`,[userId,account.hash]);
  const verify=(code:string,key=keys.bff)=>fetch(base+'/admin/private/mfa/verify',{
   method:'POST',
   headers:{'content-type':'application/json','x-services-admin-mfa-key':key.toString('base64')},
   body:JSON.stringify({account_session_token:account.token,totp_code:code}),
  });
  assert.equal((await verify(totp(secret,Date.now()+30_000),randomBytes(32))).status,404);
  const signedIn=await verify(totp(secret,Date.now()+30_000));
  assert.equal(signedIn.status,200);
  const session=await signedIn.json() as {session_token:string;expires_at:number};
  assert.match(session.session_token,/^[A-Za-z0-9_-]{43}$/);
  const auth={authorization:'Bearer '+session.session_token};

  const queue=async()=>{
   const response=await fetch(base+'/admin/moderation/queue',{headers:auth});
   assert.equal(response.status,200);
   return (await response.json() as {items:Array<{id:string;assignee:string}>}).items;
  };
  let items=await queue();
  assert.equal(items.find(item=>item.id===caseId)?.assignee,'none');
  assert.equal(items.find(item=>item.id===takenCaseId)?.assignee,'other');
  assert.equal((await fetch(base+'/admin/moderation/queue',{headers:{...auth,origin:'https://evil.example'}})).status,401);

  const claim=(id:string)=>fetch(base+`/admin/moderation/cases/${id}/claim`,{method:'POST',headers:auth});
  assert.equal((await claim(takenCaseId)).status,409);
  assert.equal((await claim(randomUUID())).status,404);
  const claimed=await claim(caseId);
  assert.equal(claimed.status,200);
  assert.deepEqual(await claimed.json(),{id:caseId,assignee:'me'});
  assert.equal((await claim(caseId)).status,200,'taking your own case again is a no-op');
  items=await queue();
  assert.equal(items.find(item=>item.id===caseId)?.assignee,'me');

  // The ordinary per-case list now includes the taken case.
  const cases=await fetch(base+'/admin/moderation/cases',{headers:auth});
  assert.equal(cases.status,200);
  const caseIds=(await cases.json() as {items:Array<{id:string}>}).items.map(item=>item.id);
  assert.ok(caseIds.includes(caseId));
  assert.ok(!caseIds.includes(takenCaseId));

  // Disabling staff kills the admin session immediately.
  await cli('disable',email);
  assert.equal((await fetch(base+'/admin/moderation/queue',{headers:auth})).status,401);
 }finally{
  await app?.close();
  for(const key of Object.keys(process.env))if(!(key in saved))delete process.env[key];
  Object.assign(process.env,saved);
  // Security events are append-only and keep their staff rows; everything
  // else this test created is removed. Leftover staff stay disabled.
  const staff=`(SELECT id FROM platform_admin_staff WHERE user_id IN ($1::uuid,$2::uuid))`;
  const ids=[userId,otherUserId];
  const cleanup=async(sql:string,values:unknown[])=>{try{await db.query(sql,values);}catch{/* append-only or referenced */}};
  await cleanup(`UPDATE platform_admin_staff SET disabled_at=now() WHERE user_id IN ($1::uuid,$2::uuid) AND disabled_at IS NULL`,ids);
  for(const table of ['platform_admin_sessions','platform_admin_grants','platform_admin_totp_factors',
   'platform_admin_totp_replay','platform_admin_mfa_attempts'])
   await cleanup(`DELETE FROM ${table} WHERE staff_id IN ${staff}`,ids);
  await cleanup('DELETE FROM platform_admin_staff WHERE user_id IN ($1::uuid,$2::uuid)',ids);
  await cleanup('DELETE FROM sessions WHERE user_id IN ($1::uuid,$2::uuid)',ids);
  await cleanup('DELETE FROM platform_moderation_cases WHERE id IN ($1::uuid,$2::uuid)',[caseId,takenCaseId]);
  await cleanup('DELETE FROM users WHERE id IN ($1::uuid,$2::uuid)',ids);
  await db.end();
 }
});
