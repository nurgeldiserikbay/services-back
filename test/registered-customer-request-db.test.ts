import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {test} from 'node:test';
import {Client} from 'pg';
import {ConflictException,NotFoundException} from '@nestjs/common';
import {issueSessionToken} from '../src/modules/identity/session-proof.js';
import {withdrawOwnProfessionalOffer} from '../src/modules/identity/withdraw-professional-offer.js';
import {
 createRegisteredCustomerRequestInTransaction,RegisteredRequestRejected,
} from '../src/modules/requests/registered-customer-request.transaction.js';

const uuid=()=>randomUUID();
const pepper=randomBytes(32);
async function fixture(db:Client){
 const customerUser=uuid(),customerPerson=uuid(),sellerUser=uuid(),sellerPerson=uuid();
 const organization=uuid(),definition=uuid(),offer=uuid();
 for(const [user,person] of [[customerUser,customerPerson],[sellerUser,sellerPerson]]){
  await db.query('INSERT INTO users(id) VALUES($1)',[user]);
  await db.query('INSERT INTO persons(id,user_id) VALUES($1,$2)',[person,user]);
 }
 await db.query(`
  INSERT INTO organizations(id,owner_person_id,slug,name,status)
  VALUES($1,$2,$3,'Registered request seller','ACTIVE')
 `,[organization,sellerPerson,'registered-'+uuid()]);
 await db.query(`
  INSERT INTO service_definitions(id,code,name)
  VALUES($1,$2,'Registered request test service')
 `,[definition,'registered-'+uuid()]);
 await db.query(`
  INSERT INTO service_offers
   (id,definition_id,organization_id,title,status,delivery_mode,contacts)
  VALUES($1,$2,$3,'Registered offer','PUBLISHED','online','{}'::jsonb)
 `,[offer,definition,organization]);
 return {customerPerson,organization,offer};
}

test('registered request transaction creates one scoped request and replays safely',async()=>{
 if(!process.env.DATABASE_URL)throw Error('DATABASE_URL required for PostgreSQL E2E');
 const db=new Client({connectionString:process.env.DATABASE_URL});
 await db.connect();
 await db.query('BEGIN');
 try{
  const f=await fixture(db);
  const input={serviceOfferId:f.offer,note:'Registered test note',consentToContact:true as const};
  const key='registered_create_20261123_001';
  const first=await createRegisteredCustomerRequestInTransaction(
   db,f.customerPerson,input,key,pepper);
  assert.equal(first.state,'pending');
  assert.equal(first.version,1);
  const repeat=await createRegisteredCustomerRequestInTransaction(
   db,f.customerPerson,input,key,pepper);
  assert.deepEqual(repeat,first);
  const request=await db.query<{
   customer_person_id:string;guest_contact_id:string|null;
   seller_organization_id:string;status:string;
  }>(`
   SELECT customer_person_id::text,guest_contact_id::text,
    seller_organization_id::text,status
   FROM service_requests WHERE id=$1::uuid
  `,[first.id]);
  assert.equal(request.rows.length,1);
  assert.equal(request.rows[0]?.customer_person_id,f.customerPerson);
  assert.equal(request.rows[0]?.guest_contact_id,null);
  assert.equal(request.rows[0]?.seller_organization_id,f.organization);
  assert.equal(request.rows[0]?.status,'PENDING');
  const sideEffects=await db.query<{events:string;notifications:string;audits:string}>(`
   SELECT
    (SELECT count(*)::text FROM domain_outbox_events
     WHERE subject_id=$1::uuid AND topic='service_request.created') AS events,
    (SELECT count(*)::text FROM notification_intents
     WHERE dedupe_key=$2) AS notifications,
    (SELECT count(*)::text FROM service_request_events
     WHERE request_id=$1::uuid AND kind='CREATED') AS audits
  `,[first.id,'request-created:seller:'+first.id]);
  assert.deepEqual(sideEffects.rows[0],{events:'1',notifications:'1',audits:'1'});
  const ledger=await db.query<{actor_scope:string;response_body:unknown}>(`
   SELECT actor_scope,response_body FROM idempotency_records
   WHERE key=$1 AND route='/account/requests'
  `,[key]);
  assert.equal(ledger.rows[0]?.actor_scope,'account:'+f.customerPerson);
  assert.ok(!JSON.stringify(ledger.rows[0]?.response_body).includes(input.note!));
  await assert.rejects(
   createRegisteredCustomerRequestInTransaction(
    db,f.customerPerson,{...input,note:'Changed'},key,pepper),
   (e:unknown)=>e instanceof RegisteredRequestRejected&&e.reason==='idempotency_conflict');
  const other=uuid();
  await assert.rejects(
   createRegisteredCustomerRequestInTransaction(db,other,input,
    'registered_create_20261123_002',pepper),
   (e:unknown)=>e instanceof RegisteredRequestRejected&&e.reason==='invalid_actor');
  // Simulate an organization suspension after offer eligibility is read.
  // The actual database handles customer, offer and transactional writes;
  // the final ACTIVE organization preflight is deliberately denied.
  const captured:string[]=[];
  const suspendedSellerQuery={
   query:async(sql:string,values?:unknown[])=>{
    captured.push(sql);
    if(/FROM organizations\s+WHERE id=\$1::uuid AND status='ACTIVE' FOR SHARE/.test(sql))
     return {rows:[],rowCount:0};
    return db.query(sql,values);
   },
  };
  await assert.rejects(
   createRegisteredCustomerRequestInTransaction(
    suspendedSellerQuery as never,f.customerPerson,input,
    'registered_create_20261123_org_denied',pepper),
   (e:unknown)=>e instanceof RegisteredRequestRejected&&e.reason==='unavailable_offer');
  assert.ok(captured.some(sql=>
   /FROM organizations\s+WHERE id=\$1::uuid AND status='ACTIVE' FOR SHARE/.test(sql)),
   'the active organization row must be explicitly locked');
  const denied=await db.query<{n:string}>(`
   SELECT count(*)::text AS n FROM service_requests
   WHERE offer_id=$1::uuid
  `,[f.offer]);
  assert.equal(denied.rows[0]?.n,'1',
   'ineligible seller must create no extra request');
  // Check offer eligibility below the budget before populating limit fixtures.
  await db.query("UPDATE service_offers SET status='PAUSED' WHERE id=$1",[f.offer]);
  await assert.rejects(
   createRegisteredCustomerRequestInTransaction(db,f.customerPerson,input,
    'registered_create_20261123_003',pepper),
   (e:unknown)=>e instanceof RegisteredRequestRejected&&e.reason==='unavailable_offer');
  await db.query("UPDATE service_offers SET status='PUBLISHED' WHERE id=$1",[f.offer]);
  // Seed four more committed-looking rows within this same transaction;
  // the previous successful creation plus these rows reaches five per minute.
  // These are disposable CI fixtures and are rolled back at test exit.
  for(let i=0;i<4;i++){
   await db.query(`
    INSERT INTO service_requests
     (id,offer_id,customer_person_id,source_context,
      seller_organization_id,status,note)
    VALUES($1::uuid,$2::uuid,$3::uuid,'ORGANIZATION',
     $4::uuid,'PENDING',NULL)
   `,[uuid(),f.offer,f.customerPerson,f.organization]);
  }
  const preLimit=await db.query<{n:string}>(`
   SELECT count(*)::text AS n FROM service_requests
   WHERE customer_person_id=$1::uuid
    AND created_at>now()-interval '1 minute'
  `,[f.customerPerson]);
  assert.equal(preLimit.rows[0]?.n,'5');
  await assert.rejects(
   createRegisteredCustomerRequestInTransaction(
    db,f.customerPerson,input,'registered_create_20261123_budget_block',pepper),
   (e:unknown)=>e instanceof RegisteredRequestRejected&&e.reason==='rate_limited');
  // Idempotent retries must be allowed even after the caller hits the limit.
  const replayAtLimit=await createRegisteredCustomerRequestInTransaction(
   db,f.customerPerson,input,key,pepper);
  assert.deepEqual(replayAtLimit,first);
  const afterLimit=await db.query<{n:string}>(`
   SELECT count(*)::text AS n FROM service_requests
   WHERE customer_person_id=$1::uuid
  `,[f.customerPerson]);
  assert.equal(afterLimit.rows[0]?.n,'5','budget denial adds no request');
  const blockedLedger=await db.query<{n:string}>(`
   SELECT count(*)::text AS n FROM idempotency_records
   WHERE actor_scope=$1 AND key=$2
  `,['account:'+f.customerPerson,'registered_create_20261123_budget_block']);
  assert.equal(blockedLedger.rows[0]?.n,'0','denial cannot create an idempotent success');

 }finally{
  await db.query('ROLLBACK').catch(()=>{});
  await db.end();
 }
});

test('registered personal request waits on profile before offer and rejects concurrent pause',{skip:process.env.CI!=='true',timeout:30000},async()=>{
 const a=new Client({connectionString:process.env.DATABASE_URL});
 const b=new Client({connectionString:process.env.DATABASE_URL});
 const customerUser=uuid(),customerPerson=uuid(),sellerUser=uuid(),sellerPerson=uuid();
 const profession=uuid(),definition=uuid(),profile=uuid(),offer=uuid(),key='registered_pause_'+uuid();
 let seeded=false;
 try{
  await a.connect();await b.connect();
  assert.equal((await a.query('SELECT current_database() AS name')).rows[0].name,'services_test');
  await a.query('BEGIN');
  for(const [user,person] of [[customerUser,customerPerson],[sellerUser,sellerPerson]]){
   await a.query('INSERT INTO users(id) VALUES($1)',[user]);
   await a.query('INSERT INTO persons(id,user_id) VALUES($1,$2)',[person,user]);
  }
  await a.query('INSERT INTO professions(id,code,name) VALUES($1,$2,$2)',[profession,profession]);
  await a.query('INSERT INTO service_definitions(id,code,name) VALUES($1,$2,$2)',[definition,definition]);
  await a.query("INSERT INTO professional_profiles(id,person_id,profession_id,slug,status) VALUES($1,$2,$3,$4,'PUBLISHED')",[profile,sellerPerson,profession,profile]);
  assert.notEqual((await a.query('SELECT published_version FROM professional_profiles WHERE id=$1',[profile])).rows[0].published_version,null);
  await a.query("INSERT INTO service_offers(id,definition_id,professional_id,title,status,delivery_mode,contacts) VALUES($1,$2,$3,'Registered race offer','PUBLISHED','online','{}'::jsonb)",[offer,definition,profile]);
  await a.query('COMMIT');seeded=true;
  await a.query('BEGIN');
  await a.query('SELECT id FROM professional_profiles WHERE id=$1 FOR UPDATE',[profile]);
  await a.query("UPDATE service_offers SET status='PAUSED',revision=revision+1 WHERE id=$1",[offer]);
  await b.query('BEGIN');
  await b.query("SET LOCAL lock_timeout='8s'");
  await b.query("SET LOCAL statement_timeout='12s'");
  const order:string[]=[];
  let reached!:()=>void;
  const barrier=new Promise<void>(resolve=>{reached=resolve;});
  const wrapped={query:async(sql:string,params?:unknown[])=>{
   if(sql.includes('FROM professional_profiles')&&sql.includes('FOR SHARE')&&!sql.includes('FOR SHARE OF o')){order.push('profile');reached();}
   if(sql.includes('FOR SHARE OF o'))order.push('offer');
   return b.query(sql,params);
  }} as unknown as Parameters<typeof createRegisteredCustomerRequestInTransaction>[0];
  const attempt=createRegisteredCustomerRequestInTransaction(wrapped,customerPerson,{serviceOfferId:offer,note:null,consentToContact:true},key,pepper);
  const observed=attempt.then(value=>({value,error:null}),error=>({value:null,error}));
  let timer:ReturnType<typeof setTimeout>|undefined;
  try{
   await Promise.race([barrier,observed.then(()=>{throw Error('Request finished before profile lock');}),new Promise<never>((_,reject)=>{timer=setTimeout(()=>reject(Error('Profile lock not reached')),10000);})]);
   assert.deepEqual(order,['profile']);
   await a.query('COMMIT');
   const result=await observed;
   assert.ok(result.error instanceof RegisteredRequestRejected);
   assert.equal(result.error.reason,'unavailable_offer');
   assert.deepEqual(order,['profile','offer']);
  }finally{if(timer)clearTimeout(timer);}
  await b.query('ROLLBACK');
  assert.equal((await a.query('SELECT count(*)::int AS n FROM service_requests WHERE offer_id=$1',[offer])).rows[0].n,0);
  assert.equal((await a.query('SELECT count(*)::int AS n FROM idempotency_records WHERE actor_scope=$1 AND key=$2',['account:'+customerPerson,key])).rows[0].n,0);
 }finally{
  await a.query('ROLLBACK').catch(()=>{});
  await b.query('ROLLBACK').catch(()=>{});
  try{
   if(seeded){
    await a.query('BEGIN');
    await a.query('DELETE FROM service_offers WHERE id=$1',[offer]);
    await a.query("UPDATE professional_profiles SET status='ARCHIVED' WHERE id=$1",[profile]);
    await a.query('DELETE FROM persons WHERE id=$1',[customerPerson]);
    await a.query('DELETE FROM users WHERE id=$1',[customerUser]);
    await a.query('COMMIT');
   }
  }finally{await Promise.all([a.end(),b.end()]);}
 }
});

test('personal offer withdrawal preserves active customer requests and exact revision',{timeout:30000},async()=>{
 const db=new Client({connectionString:process.env.DATABASE_URL});
 const ownerUser=uuid(),owner=uuid(),customerUser=uuid(),customer=uuid();
 const profession=uuid(),definition=uuid(),profile=uuid(),offer=uuid();
 const ownerAuth=issueSessionToken(pepper),customerAuth=issueSessionToken(pepper);
 await db.connect();
 try{
  await db.query('BEGIN');
  await db.query("SET LOCAL statement_timeout='10s'");
  for(const [user,person,auth] of [[ownerUser,owner,ownerAuth],[customerUser,customer,customerAuth]] as const){
   await db.query('INSERT INTO users(id) VALUES($1)',[user]);
   await db.query('INSERT INTO persons(id,user_id) VALUES($1,$2)',[person,user]);
   await db.query("INSERT INTO sessions(id,user_id,token_hash,family_id,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 day')",[uuid(),user,auth.hash,uuid()]);
  }
  await db.query('INSERT INTO professions(id,code,name) VALUES($1,$2,$2)',[profession,profession]);
  await db.query('INSERT INTO service_definitions(id,code,name) VALUES($1,$2,$2)',[definition,definition]);
  await db.query('INSERT INTO profession_services(profession_id,service_id) VALUES($1,$2)',[profession,definition]);
  await db.query("INSERT INTO professional_profiles(id,person_id,profession_id,slug,status) VALUES($1,$2,$3,$4,'PUBLISHED')",[profile,owner,profession,profile]);
  await db.query("INSERT INTO service_offers(id,definition_id,professional_id,title,status,delivery_mode,contacts) VALUES($1,$2,$3,'Withdrawal test offer','PUBLISHED','online','{}'::jsonb)",[offer,definition,profile]);
  const withdraw=(action:'pause'|'archive',revision=1,token=ownerAuth.token)=>
   withdrawOwnProfessionalOffer(db,token,pepper,profile,offer,'"'+revision+'"',{},action);
  const state=async()=> (await db.query('SELECT status::text,revision FROM service_offers WHERE id=$1',[offer])).rows[0];
  await assert.rejects(withdraw('pause',1,customerAuth.token),NotFoundException);
  await db.query('SAVEPOINT before_request');
  const receipt=await createRegisteredCustomerRequestInTransaction(db,customer,{serviceOfferId:offer,note:null,consentToContact:true},'withdrawal_'+uuid(),pepper);
  await assert.rejects(withdraw('pause'),ConflictException);
  assert.deepEqual(await state(),{status:'PUBLISHED',revision:1});
  assert.deepEqual((await db.query('SELECT status::text FROM service_requests WHERE id=$1',[receipt.id])).rows,[{status:'PENDING'}]);
  await db.query('ROLLBACK TO SAVEPOINT before_request');
  await db.query('RELEASE SAVEPOINT before_request');
  assert.equal((await db.query('SELECT count(*)::int AS n FROM service_requests WHERE id=$1',[receipt.id])).rows[0].n,0);
  assert.deepEqual(await withdraw('pause'),{id:offer,status:'paused',revision:2});
  await assert.rejects(withdraw('archive',1),ConflictException);
  assert.deepEqual(await state(),{status:'PAUSED',revision:2});
  assert.deepEqual(await withdraw('archive',2),{id:offer,status:'archived',revision:3});
  assert.deepEqual(await state(),{status:'ARCHIVED',revision:3});
 }finally{try{await db.query('ROLLBACK');}finally{await db.end();}}
});
