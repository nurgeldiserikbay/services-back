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
  assert.deepEqual(saved.rows,[{status:'DRAFT',delivery_mode:'online',contacts:{},organization_id:null}]);
  await assert.rejects(tx(db,auth.token,{...body,title:'Changed title'},key),ConflictException);
  await assert.rejects(tx(db,other.token,body,key),NotFoundException);
  await assert.rejects(tx(db,auth.token,{...body,definition_id:unrelated},badKey),ConflictException);
  const ledger=await db.query('SELECT state,response_status,response_body FROM idempotency_records WHERE actor_scope=$1',[scope]);
  assert.deepEqual(ledger.rows,[{state:'COMPLETED',response_status:201,response_body:first}]);
  assert.equal((await db.query('SELECT count(*)::int AS n FROM service_offers WHERE professional_id=$1',[profile])).rows[0].n,1);
 }finally{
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
