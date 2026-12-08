import 'reflect-metadata';
import {Module} from '@nestjs/common';
import {NestFactory} from '@nestjs/core';
import {AccountProfessionalProfilesController} from '../src/modules/identity/account-professional-profiles.controller.js';
import {AccountBearerSessionService} from '../src/modules/identity/account-bearer-session.service.js';
import {DatabasePool} from '../src/platform/database/database.pool.js';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID,randomBytes} from 'node:crypto';
import {Client,type PoolClient} from 'pg';
import {ConflictException,NotFoundException} from '@nestjs/common';
import {createProfessionalOfferDraft} from '../src/modules/identity/create-professional-offer.js';
import {issueSessionToken} from '../src/modules/identity/session-proof.js';

test('PostgreSQL personal offer draft: concurrent replay, ownership and rollback',{timeout:60000},async()=>{
 const db=new Client({connectionString:process.env.DATABASE_URL});
 const peer=new Client({connectionString:process.env.DATABASE_URL});
 const user=randomUUID(),person=randomUUID(),otherUser=randomUUID(),otherPerson=randomUUID();
 const profession=randomUUID(),definition=randomUUID(),unrelated=randomUUID(),profile=randomUUID();
 const pepper=randomBytes(32),auth=issueSessionToken(pepper),other=issueSessionToken(pepper);
 const key=randomUUID(),badKey=randomUUID(),scope='offer-create:'+person;
 const body={definition_id:definition,title:'Concurrent draft'};
 await db.connect();
 let seeded=false,peerConnected=false;
 let app:Awaited<ReturnType<typeof NestFactory.create>>|undefined;
 const oldFlag=process.env.SERVICES_ENABLE_PROFESSIONAL_OFFER_CREATION;
 const oldPepper=process.env.ACCOUNT_SESSION_HMAC_KEY;
 const tx=async(client:Client,token:string,input:unknown,k:string)=>{
  await client.query('BEGIN');
  try{
   await client.query("SET LOCAL statement_timeout='10s'");
   await client.query("SET LOCAL lock_timeout='8s'");
   const result=await createProfessionalOfferDraft(client as unknown as PoolClient,token,pepper,profile,input,k);
   await client.query('COMMIT');return result;
  }catch(error){await client.query('ROLLBACK');throw error;}
 };
 try{
  await peer.connect();peerConnected=true;
  await db.query('BEGIN');
  await db.query('INSERT INTO users(id) VALUES($1),($2)',[user,otherUser]);
  await db.query('INSERT INTO persons(id,user_id) VALUES($1,$2),($3,$4)',[person,user,otherPerson,otherUser]);
  await db.query("INSERT INTO sessions(id,user_id,token_hash,family_id,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 day'),($5,$6,$7,$8,now()+interval '1 day')",[randomUUID(),user,auth.hash,randomUUID(),randomUUID(),otherUser,other.hash,randomUUID()]);
  await db.query('INSERT INTO professions(id,code,name) VALUES($1,$2,$3)',[profession,'offer-test-'+profession,'Test profession']);
  await db.query('INSERT INTO service_definitions(id,code,name) VALUES($1,$2,$3),($4,$5,$6)',[definition,'offer-test-'+definition,'Test service',unrelated,'offer-test-'+unrelated,'Unrelated service']);
  await db.query('INSERT INTO profession_services(profession_id,service_id) VALUES($1,$2)',[profession,definition]);
  await db.query("INSERT INTO professional_profiles(id,person_id,profession_id,slug,status) VALUES($1,$2,$3,$4,'DRAFT')",[profile,person,profession,'offer-test-'+profile]);
  await db.query('COMMIT');seeded=true;
  const results=await Promise.allSettled([tx(db,auth.token,body,key),tx(peer,auth.token,body,key)]);
  for(const result of results)if(result.status==='rejected')throw result.reason;
  const [first,second]=results.map(result=>{if(result.status!=='fulfilled')throw Error('transaction failed');return result.value;});
  assert.deepEqual(first,second);
  assert.equal(first.status,'draft');assert.equal(first.revision,1);
  const saved=await db.query("SELECT status::text,delivery_mode,contacts,organization_id FROM service_offers WHERE professional_id=$1",[profile]);
  assert.deepEqual(saved.rows,[{status:'DRAFT',delivery_mode:'online',contacts:{methods:['guest_request']},organization_id:null}]);
  await assert.rejects(tx(db,auth.token,{...body,title:'Changed title'},key),ConflictException);
  await assert.rejects(tx(db,other.token,body,key),NotFoundException);
  await assert.rejects(tx(db,auth.token,{...body,definition_id:unrelated},badKey),ConflictException);
  process.env.ACCOUNT_SESSION_HMAC_KEY=pepper.toString('base64');
  const pool=new DatabasePool();
  @Module({controllers:[AccountProfessionalProfilesController],providers:[{provide:DatabasePool,useValue:pool},AccountBearerSessionService]})
  class OfferHttpModule{}
  app=await NestFactory.create(OfferHttpModule,{logger:false});
  app.setGlobalPrefix('v1');
  await app.listen(0,'127.0.0.1');
  const url=(await app.getUrl())+'/v1/me/professional-profiles/'+profile+'/offers';
  const send=(bearer:string|undefined,k:string,input:unknown)=>fetch(url,{
   method:'POST',redirect:'error',signal:AbortSignal.timeout(12000),
   headers:{'Content-Type':'application/json','Idempotency-Key':k,...(bearer?{Authorization:'Bearer '+bearer}:{})},
   body:JSON.stringify(input),
  });
  delete process.env.SERVICES_ENABLE_PROFESSIONAL_OFFER_CREATION;
  assert.equal((await send(auth.token,key,body)).status,404,'default-off endpoint');
  process.env.SERVICES_ENABLE_PROFESSIONAL_OFFER_CREATION='enabled';
  assert.equal((await send(undefined,key,body)).status,401);
  assert.equal((await send(other.token,key,body)).status,404);
  assert.equal((await send(auth.token,'short',body)).status,400);
  assert.equal((await send(auth.token,key,{...body,status:'PUBLISHED'})).status,400);
  assert.equal((await send(auth.token,key,{...body,title:'Different title'})).status,409);
  assert.equal((await send(auth.token,badKey,{...body,definition_id:unrelated})).status,409);
  const httpReplay=await send(auth.token,key,body);
  assert.equal(httpReplay.status,201);
  assert.match(httpReplay.headers.get('cache-control')??'',/private.*no-store/);
  assert.match(httpReplay.headers.get('x-robots-tag')??'',/noindex/);
  assert.deepEqual(await httpReplay.json(),first);
  const httpKey=randomUUID();
  const created=await send(auth.token,httpKey,{...body,title:'HTTP draft'});
  assert.equal(created.status,201);
  const httpReceipt=await created.json() as {id:string;status:string;title:string};
  assert.equal(httpReceipt.status,'draft');
  assert.equal(httpReceipt.title,'HTTP draft');
  const repeated=await send(auth.token,httpKey,{...body,title:'HTTP draft'});
  assert.equal(repeated.status,201);
  assert.deepEqual(await repeated.json(),httpReceipt);
  assert.equal((await db.query("SELECT count(*)::int AS n FROM service_offers WHERE id=$1 AND professional_id=$2 AND status='DRAFT'",[httpReceipt.id,profile])).rows[0].n,1);
  const ledger=await db.query('SELECT state,response_status,response_body FROM idempotency_records WHERE actor_scope=$1',[scope]);
  assert.equal(ledger.rows.length,2);
  assert.ok(ledger.rows.every(row=>row.state==='COMPLETED'&&row.response_status===201));
  assert.ok(ledger.rows.some(row=>row.response_body.id===first.id));
  assert.ok(ledger.rows.some(row=>row.response_body.id===httpReceipt.id));
  assert.equal((await db.query('SELECT count(*)::int AS n FROM service_offers WHERE professional_id=$1',[profile])).rows[0].n,2);
 }finally{
  try{await app?.close();}finally{
   if(oldFlag===undefined)delete process.env.SERVICES_ENABLE_PROFESSIONAL_OFFER_CREATION;else process.env.SERVICES_ENABLE_PROFESSIONAL_OFFER_CREATION=oldFlag;
   if(oldPepper===undefined)delete process.env.ACCOUNT_SESSION_HMAC_KEY;else process.env.ACCOUNT_SESSION_HMAC_KEY=oldPepper;
  }
  if(peerConnected)await peer.end();
  try{
   await db.query('ROLLBACK');
   if(seeded){
    await db.query('BEGIN');
    await db.query('DELETE FROM idempotency_records WHERE actor_scope=$1',[scope]);
    await db.query('DELETE FROM service_offers WHERE professional_id=$1',[profile]);
    await db.query('DELETE FROM professional_profiles WHERE id=$1',[profile]);
    await db.query('DELETE FROM profession_services WHERE profession_id=$1',[profession]);
    await db.query('DELETE FROM service_definitions WHERE id IN ($1,$2)',[definition,unrelated]);
    await db.query('DELETE FROM professions WHERE id=$1',[profession]);
    await db.query('DELETE FROM sessions WHERE user_id IN ($1,$2)',[user,otherUser]);
    await db.query('DELETE FROM persons WHERE id IN ($1,$2)',[person,otherPerson]);
    await db.query('DELETE FROM users WHERE id IN ($1,$2)',[user,otherUser]);
    await db.query('COMMIT');
   }
  }finally{await db.end();}
 }
});
