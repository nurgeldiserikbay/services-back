import 'reflect-metadata';
import {PlatformModerationReadController} from '../src/modules/admin/admin-moderation-read.controller.js';
import {PlatformModerationReadService} from '../src/modules/admin/admin-moderation-read.service.js';
import {test} from 'node:test';
import {Module} from '@nestjs/common';
import {NestFactory} from '@nestjs/core';
import {DatabasePool} from '../src/platform/database/database.pool.js';
import {PlatformProfessionalDecisionController} from '../src/modules/admin/admin-professional-decision.controller.js';
import {PlatformProfessionalDecisionService} from '../src/modules/admin/admin-professional-decision.service.js';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {Client} from 'pg';
import {confirmCustomerRequestCompletion,CustomerCompletionRejected} from
 '../src/modules/requests/customer-completion.transaction.js';

async function withFixture(
 callback:(db:Client,ids:{request:string;customer:string;seller:string})=>Promise<void>,
 options:{guest?:boolean;personal?:boolean;status?:'PENDING'|'ACCEPTED'|'DECLINED'}={},
){
 if(!process.env.DATABASE_URL)throw Error('DATABASE_URL required');
 const db=new Client({connectionString:process.env.DATABASE_URL});
 await db.connect();await db.query('BEGIN');
 try{
  const user=randomUUID(),person=randomUUID(),sellerUser=randomUUID();
  const sellerPerson=randomUUID(),seller=randomUUID(),definition=randomUUID();
  const offer=randomUUID(),request=randomUUID(),guestContact=randomUUID();
  await db.query('INSERT INTO users(id) VALUES($1),($2)',[user,sellerUser]);
  await db.query('INSERT INTO persons(id,user_id) VALUES($1,$2),($3,$4)',
   [person,user,sellerPerson,sellerUser]);
  if(options.personal){
   const profession=randomUUID();
   await db.query('INSERT INTO professions(id,code,name) VALUES($1,$2,$3)',[profession,'review-'+randomUUID(),'Review profession']);
   await db.query("INSERT INTO professional_profiles(id,person_id,profession_id,slug) VALUES($1,$2,$3,$4)",[seller,sellerPerson,profession,'review-'+randomUUID()]);
  }else await db.query(`INSERT INTO organizations
   (id,owner_person_id,slug,name,status)
   VALUES($1,$2,$3,'Completion fixture','ACTIVE')`,
   [seller,sellerPerson,'completion-'+randomUUID()]);
  await db.query(`INSERT INTO service_definitions(id,code,name)
   VALUES($1,$2,'Completion fixture')`,
   [definition,'completion-'+randomUUID()]);
  await db.query(`INSERT INTO service_offers
   (id,definition_id,${options.personal?'professional_id':'organization_id'},title,status,delivery_mode,contacts)
   VALUES($1,$2,$3,'Completion offer','PUBLISHED','online','{}'::jsonb)`,
   [offer,definition,seller]);
  if(options.guest){
   await db.query(`INSERT INTO guest_contacts
    (id,channel,encrypted_value,digest,verified_at,expires_at)
    VALUES($1,'email','test-encrypted',$2,now(),now()+interval '1 day')`,
    [guestContact,'completion-'+randomUUID()]);
  }
  await db.query(`INSERT INTO service_requests
   (id,offer_id,customer_person_id,guest_contact_id,source_context,
    ${options.personal?'seller_professional_id':'seller_organization_id'},status,accepted_at,note)
   VALUES($1,$2,$3,$4,'${options.personal?'PERSONAL':'ORGANIZATION'}',$5,$6::"RequestStatus",
    CASE WHEN $6='ACCEPTED' THEN now() ELSE NULL END,'Private fixture note')`,
   [request,offer,options.guest?null:person,
    options.guest?guestContact:null,seller,options.status??'ACCEPTED']);
  await callback(db,{request,customer:person,seller});
 }finally{
  await db.query('ROLLBACK').catch(()=>{});
  await db.end();
 }
}

test('registered customer confirms accepted request, producing verified experience and exactly one seller notice',async()=>{
 await withFixture(async(db,f)=>{
  const before=await db.query<{version:number;status:string}>(`
   SELECT version,status::text FROM service_requests WHERE id=$1`,[f.request]);
  assert.deepEqual(before.rows[0],{version:1,status:'ACCEPTED'});
  const done=await confirmCustomerRequestCompletion(db,f.request,f.customer,1);
  assert.deepEqual(done,{id:f.request,state:'completed',version:2});
  const row=await db.query<{status:string;version:number}>(`
   SELECT status::text,version FROM service_requests WHERE id=$1`,[f.request]);
  assert.deepEqual(row.rows[0],{status:'COMPLETED',version:2});

  const experience=await db.query<{status:string;customer_id:string;confirmed_at:Date|null}>(`
   SELECT status::text,customer_id::text,confirmed_at
   FROM service_experiences WHERE request_id=$1`,[f.request]);
  assert.equal(experience.rowCount,1);
  assert.equal(experience.rows[0]!.status,'CONFIRMED');
  assert.equal(experience.rows[0]!.customer_id,f.customer);
  assert.ok(experience.rows[0]!.confirmed_at instanceof Date);

  const event=await db.query<{kind:string;actor_id:string}>(`
   SELECT kind,actor_id::text FROM service_request_events
   WHERE request_id=$1`,[f.request]);
  assert.deepEqual(event.rows,[{kind:'COMPLETED',actor_id:f.customer}]);
  const outbox=await db.query<{topic:string;safe_payload:unknown}>(`
   SELECT topic,safe_payload FROM domain_outbox_events
   WHERE subject_id=$1`,[f.request]);
  assert.deepEqual(outbox.rows,[{topic:'service_request.completed',safe_payload:{}}]);
  const intents=await db.query<{channel:string;audience:string;recipient_org_id:string}>(`
   SELECT channel,audience,recipient_org_id::text
   FROM notification_intents WHERE dedupe_key=$1`,
   ['request-completed:seller:'+f.request]);
  assert.deepEqual(intents.rows,[{channel:'IN_APP',audience:'SELLER',
   recipient_org_id:f.seller}]);
  await assert.rejects(confirmCustomerRequestCompletion(db,f.request,f.customer,1),
   (e:unknown)=>e instanceof CustomerCompletionRejected&&e.reason==='conflict');
  assert.equal((await db.query('SELECT id FROM service_experiences WHERE request_id=$1',[f.request])).rowCount,1);
 });
});

test('unauthorized person, stale version and non-accepted request cannot complete',async()=>{
 await withFixture(async(db,f)=>{
  for(const [person,version,reason] of [
   [randomUUID(),1,'forbidden'],[f.customer,2,'conflict'],
  ] as const){
   await assert.rejects(confirmCustomerRequestCompletion(db,f.request,person,version),
    (e:unknown)=>e instanceof CustomerCompletionRejected&&e.reason===reason);
  }
  assert.equal((await db.query('SELECT id FROM service_experiences WHERE request_id=$1',[f.request])).rowCount,0);
 });
 for(const state of ['PENDING','DECLINED'] as const){
  await withFixture(async(db,f)=>{
   await assert.rejects(confirmCustomerRequestCompletion(db,f.request,f.customer,1),
    (e:unknown)=>e instanceof CustomerCompletionRejected&&e.reason==='conflict');
   assert.equal((await db.query('SELECT id FROM service_experiences WHERE request_id=$1',[f.request])).rowCount,0);
  },{status:state});
 }
});

test('guest request cannot use registered-customer completion without scoped guest authentication',async()=>{
 await withFixture(async(db,f)=>{
  await assert.rejects(confirmCustomerRequestCompletion(db,f.request,f.customer,1),
   (e:unknown)=>e instanceof CustomerCompletionRejected&&e.reason==='forbidden');
  const states=await db.query<{status:string}>(`
   SELECT status::text FROM service_requests WHERE id=$1`,[f.request]);
  assert.equal(states.rows[0]?.status,'ACCEPTED');
  assert.equal((await db.query('SELECT id FROM service_experiences WHERE request_id=$1',[f.request])).rowCount,0);
 },{guest:true});
});

test('confirmed customer can submit one verified organization review; other authors and targets are denied',async()=>{
 const {submitCustomerReview,CustomerReviewRejected}=await import('../src/modules/requests/submit-customer-review.js');
 await withFixture(async(db,f)=>{
  const body={target:'organization',rating:5,comment:' Verified service '};
  const denied=(reason:string)=>(e:unknown)=>e instanceof CustomerReviewRejected&&e.reason===reason;
  await assert.rejects(submitCustomerReview(db,f.customer,f.request,body),denied('not_found'));
  await confirmCustomerRequestCompletion(db,f.request,f.customer,1);
  await assert.rejects(submitCustomerReview(db,randomUUID(),f.request,body),denied('not_found'));
  await assert.rejects(submitCustomerReview(db,f.customer,f.request,{...body,target:'professional'}),denied('conflict'));
  for(const invalid of [{...body,rating:0},{...body,rating:6},{...body,rating:1.5},{...body,organizationId:randomUUID()},{...body,comment:'x'.repeat(3001)}]){
   await assert.rejects(submitCustomerReview(db,f.customer,f.request,invalid),denied('invalid_input'));
  }
  const receipt=await submitCustomerReview(db,f.customer,f.request,body);
  assert.equal(receipt.status,'submitted');
  assert.equal(receipt.target,'organization');
  const saved=await db.query(`SELECT author_person_id,organization_id,professional_id,rating,comment,
   verified_experience_snapshot,status::text FROM reviews WHERE id=$1`,[receipt.id]);
  assert.deepEqual(saved.rows,[{author_person_id:f.customer,organization_id:f.seller,professional_id:null,
   rating:5,comment:'Verified service',verified_experience_snapshot:true,status:'SUBMITTED'}]);
  await assert.rejects(submitCustomerReview(db,f.customer,f.request,{...body,rating:1}),denied('conflict'));
  assert.equal((await db.query('SELECT id FROM reviews WHERE experience_id=(SELECT id FROM service_experiences WHERE request_id=$1)',[f.request])).rowCount,1);
 });
});

test('verified personal service review targets only the contracting professional',async()=>{
 const {submitCustomerReview,CustomerReviewRejected}=await import('../src/modules/requests/submit-customer-review.js');
 await withFixture(async(db,f)=>{
  await confirmCustomerRequestCompletion(db,f.request,f.customer,1);
  const denied=(reason:string)=>(e:unknown)=>e instanceof CustomerReviewRejected&&e.reason===reason;
  await assert.rejects(submitCustomerReview(db,f.customer,f.request,{target:'organization',rating:5}),denied('conflict'));
  await assert.rejects(submitCustomerReview(db,randomUUID(),f.request,{target:'professional',rating:5}),denied('not_found'));
  const receipt=await submitCustomerReview(db,f.customer,f.request,{target:'professional',rating:4});
  assert.equal(receipt.target,'professional');
  const saved=await db.query('SELECT professional_id,organization_id,author_person_id,rating,comment,verified_experience_snapshot,status::text FROM reviews WHERE id=$1',[receipt.id]);
  assert.deepEqual(saved.rows,[{professional_id:f.seller,organization_id:null,author_person_id:f.customer,rating:4,comment:null,verified_experience_snapshot:true,status:'SUBMITTED'}]);
  await assert.rejects(submitCustomerReview(db,f.customer,f.request,{target:'professional',rating:1}),denied('conflict'));
 },{personal:true});
});

test('rating aggregates only published verified completed experiences and isolates seller kinds',async()=>{
 const {submitCustomerReview}=await import('../src/modules/requests/submit-customer-review.js');
 const {readVerifiedReviewRating}=await import('../src/modules/requests/review-rating.repository.js');
 for(const kind of ['organization','professional'] as const){
  await withFixture(async(db,f)=>{
   const other=kind==='organization'?'professional':'organization';
   const empty={count:0,average:null};
   assert.deepEqual(await readVerifiedReviewRating(db,kind,f.seller),empty);
   await confirmCustomerRequestCompletion(db,f.request,f.customer,1);
   const first=await submitCustomerReview(db,f.customer,f.request,{target:kind,rating:5});
   assert.deepEqual(await readVerifiedReviewRating(db,kind,f.seller),empty);
   // A separate genuine completed request for the same seller.
   const secondRequest=randomUUID();
   await db.query(`INSERT INTO service_requests(id,offer_id,customer_person_id,source_context,
    seller_professional_id,seller_organization_id,status,accepted_at)
    SELECT $1,offer_id,customer_person_id,source_context,seller_professional_id,
    seller_organization_id,'ACCEPTED',now() FROM service_requests WHERE id=$2`,
    [secondRequest,f.request]);
   await confirmCustomerRequestCompletion(db,secondRequest,f.customer,1);
   const second=await submitCustomerReview(db,f.customer,secondRequest,{target:kind,rating:2});
   await db.query("UPDATE reviews SET status='PUBLISHED' WHERE id=$1 OR id=$2",[first.id,second.id]);
   assert.deepEqual(await readVerifiedReviewRating(db,kind,f.seller),{count:2,average:3.5});
   assert.deepEqual(await readVerifiedReviewRating(db,other,f.seller),empty);
   assert.deepEqual(await readVerifiedReviewRating(db,kind,randomUUID()),empty);
   for(const status of ['UNDER_REVIEW','HIDDEN','REMOVED','SUBMITTED']){
    await db.query('UPDATE reviews SET status=$2::"ReviewStatus" WHERE id=$1',[second.id,status]);
    assert.deepEqual(await readVerifiedReviewRating(db,kind,f.seller),{count:1,average:5});
   }
   await db.query("UPDATE reviews SET status='PUBLISHED',verified_experience_snapshot=false WHERE id=$1",[second.id]);
   assert.deepEqual(await readVerifiedReviewRating(db,kind,f.seller),{count:1,average:5});
   await db.query("UPDATE service_experiences SET status='DISPUTED' WHERE request_id=$1",[f.request]);
   assert.deepEqual(await readVerifiedReviewRating(db,kind,f.seller),empty);
   await assert.rejects(readVerifiedReviewRating(db,'invalid',f.seller),/invalid_rating_target/);
   await assert.rejects(readVerifiedReviewRating(db,kind,'invalid'),/invalid_rating_target/);
  },{personal:kind==='professional'});
 }
});


test('public seller reviews expose only published verified reviews and hide inactive targets',async()=>{
 await withFixture(async(db,f)=>{
  const {submitCustomerReview}=await import('../src/modules/requests/submit-customer-review.js');
  const {readPublicSellerReviews}=await import('../src/modules/catalog/public-seller-reviews.repository.js');
  assert.deepEqual(await readPublicSellerReviews(db,'organization',f.seller),[]);
  await confirmCustomerRequestCompletion(db,f.request,f.customer,1);
  const review=await submitCustomerReview(db,f.customer,f.request,{target:'organization',rating:4,comment:'Public comment'});
  assert.deepEqual(await readPublicSellerReviews(db,'organization',f.seller),[]);
  await db.query("UPDATE reviews SET status='PUBLISHED' WHERE id=$1",[review.id]);
  const items=await readPublicSellerReviews(db,'organization',f.seller);
  assert.equal(items.length,1);
  assert.deepEqual(items[0],{id:review.id,rating:4,comment:'Public comment',created_at:items[0]!.created_at});
  await db.query("UPDATE reviews SET status='HIDDEN' WHERE id=$1",[review.id]);
  assert.deepEqual(await readPublicSellerReviews(db,'organization',f.seller),[]);
  await assert.rejects(readPublicSellerReviews(db,'professional',f.seller),/Public seller not found/);
  await assert.rejects(readPublicSellerReviews(db,'organization',randomUUID()),/Public seller not found/);
 });
});

test('review moderation enforces live scope, eligibility, stale state and immutable audit in PostgreSQL',async()=>{
 const {randomBytes}=await import('node:crypto');
 const {issueAdminSessionToken}=await import('../src/modules/admin/admin-session-token.js');
 const {moderateReview}=await import('../src/modules/admin/review-moderation.transaction.js');
 const {submitCustomerReview}=await import('../src/modules/requests/submit-customer-review.js');
 const {readVerifiedReviewRating}=await import('../src/modules/requests/review-rating.repository.js');
 await withFixture(async(db,f)=>{
  await confirmCustomerRequestCompletion(db,f.request,f.customer,1);
  const review=await submitCustomerReview(db,f.customer,f.request,{target:'organization',rating:4});
  const user=randomUUID(),staff=randomUUID(),grant=randomUUID();
  const pepper=randomBytes(32),token=issueAdminSessionToken(pepper);
  await db.query('INSERT INTO users(id) VALUES($1)',[user]);
  await db.query("INSERT INTO platform_admin_staff(id,user_id,role) VALUES($1,$2,'operator')",[staff,user]);
  await db.query(`INSERT INTO platform_admin_sessions(id,staff_id,token_hash,mfa_verified_at,expires_at)
    VALUES($1,$2,$3,now()-interval '1 minute',now()+interval '1 hour')`,[randomUUID(),staff,token.tokenHash]);
  await db.query(`INSERT INTO platform_admin_totp_factors(staff_id,encrypted_secret,key_version,created_at,activated_at)
    VALUES($1,'integration-test-placeholder-encrypted-envelope','test-v1',now()-interval '4 minutes',now()-interval '3 minutes')`,[staff]);
  const run=(action:string,expected_state:string)=>moderateReview(db,token.token,pepper,review.id,{action,expected_state});
  await assert.rejects(run('START_REVIEW','SUBMITTED'),/Authentication required/);
  await db.query('INSERT INTO platform_admin_grants(id,staff_id,scope) VALUES($1,$2,$3)',[grant,staff,'review:'+review.id]);
  await assert.rejects(run('PUBLISH','SUBMITTED'),/state conflict/);
  // A failed outer transaction must roll back state and evidence together.
  await db.query('SAVEPOINT moderation_atomicity');
  assert.deepEqual(await run('START_REVIEW','SUBMITTED'),{id:review.id,status:'UNDER_REVIEW'});
  assert.equal((await db.query('SELECT id FROM review_moderation_events WHERE review_id=$1',[review.id])).rowCount,1);
  await db.query('ROLLBACK TO SAVEPOINT moderation_atomicity');
  await db.query('RELEASE SAVEPOINT moderation_atomicity');
  assert.equal((await db.query('SELECT status::text FROM reviews WHERE id=$1',[review.id])).rows[0].status,'SUBMITTED');
  assert.equal((await db.query('SELECT id FROM review_moderation_events WHERE review_id=$1',[review.id])).rowCount,0);
  const priorSummaryFlag=process.env.SERVICES_ENABLE_PLATFORM_REVIEW_REPORT_SUMMARY;
  const priorReasonFlag=process.env.SERVICES_REQUIRE_REVIEW_MODERATION_REASON;
  const priorQueueFlag=process.env.SERVICES_ENABLE_PLATFORM_REVIEW_QUEUE_HTTP;
  const priorFlag=process.env.SERVICES_ENABLE_PLATFORM_REVIEW_MODERATION_HTTP;
  const priorKey=process.env.PLATFORM_ADMIN_SESSION_HMAC_KEY;
  @Module({controllers:[PlatformProfessionalDecisionController,PlatformModerationReadController],providers:[
   PlatformProfessionalDecisionService,PlatformModerationReadService,
   {provide:DatabasePool,useValue:{transaction:async<T>(work:(client:Client)=>Promise<T>)=>work(db)}},
  ]})
  class IsolatedReviewModerationModule{}
  const app=await NestFactory.create(IsolatedReviewModerationModule,{logger:false});
  try{
   app.setGlobalPrefix('v1');
   await app.listen(0,'127.0.0.1');
   const url=(await app.getUrl())+'/v1/admin/moderation/reviews/'+review.id+'/decision';
   const post=(action:string,expected_state:string,headers:Record<string,string>={},reason_code?:string)=>fetch(url,{
    method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+token.token,...headers},
    body:JSON.stringify({action,expected_state,...(reason_code===undefined?{}:{reason_code})}),redirect:'manual',
   });
   process.env.PLATFORM_ADMIN_SESSION_HMAC_KEY=pepper.toString('base64');
   const queueUrl=(await app.getUrl())+'/v1/admin/moderation/reviews';
   const getQueue=(headers:Record<string,string>={})=>fetch(queueUrl,{headers:{Authorization:'Bearer '+token.token,...headers},redirect:'manual'});
   delete process.env.SERVICES_ENABLE_PLATFORM_REVIEW_QUEUE_HTTP;
   assert.equal((await getQueue()).status,401);
   process.env.SERVICES_ENABLE_PLATFORM_REVIEW_QUEUE_HTTP='enabled';
   assert.equal((await getQueue({Origin:'https://untrusted.example'})).status,401);
   assert.equal((await getQueue({Authorization:'Bearer invalid'})).status,401);
   delete process.env.SERVICES_ENABLE_PLATFORM_REVIEW_REPORT_SUMMARY;
   const queue=await getQueue();
   assert.equal(queue.status,200);
   assert.match(queue.headers.get('cache-control')??'',/no-store/);
   const payload=await queue.json() as {items:Array<{createdAt:string;canModerate:boolean}>};
   assert.equal(payload.items.length,1);
   assert.deepEqual(payload.items[0],{id:review.id,status:'SUBMITTED',rating:4,comment:null,target:'organization',createdAt:payload.items[0].createdAt,canModerate:true});
   process.env.SERVICES_ENABLE_PLATFORM_REVIEW_REPORT_SUMMARY='enabled';
   const emptySummary=await getQueue();
   assert.equal(emptySummary.status,200);
   assert.deepEqual(await emptySummary.json(),{items:[{...payload.items[0],reportCounts:[]}]});
   await db.query("UPDATE platform_admin_staff SET role='auditor' WHERE id=$1",[staff]);
   const auditorQueue=await getQueue();
   assert.equal(auditorQueue.status,200);
   assert.equal((await auditorQueue.json() as {items:Array<{canModerate:boolean}>}).items[0].canModerate,false);
   await db.query("UPDATE platform_admin_staff SET role='operator' WHERE id=$1",[staff]);
   await db.query('DELETE FROM platform_admin_grants WHERE id=$1',[grant]);
   assert.equal((await getQueue()).status,401);
   await db.query('INSERT INTO platform_admin_grants(id,staff_id,scope) VALUES($1,$2,$3)',[grant,staff,'review:'+review.id]);
   delete process.env.SERVICES_ENABLE_PLATFORM_REVIEW_MODERATION_HTTP;
   assert.equal((await post('START_REVIEW','SUBMITTED')).status,401);
   process.env.SERVICES_ENABLE_PLATFORM_REVIEW_MODERATION_HTTP='enabled';
   assert.equal((await post('START_REVIEW','SUBMITTED',{Authorization:'Bearer invalid'})).status,401);
   assert.equal((await post('START_REVIEW','SUBMITTED',{Origin:'https://untrusted.example'})).status,401);
   assert.equal((await post('START_REVIEW','SUBMITTED',{'Sec-Fetch-Site':'cross-site'})).status,401);
   assert.equal((await post('START_REVIEW','SUBMITTED',{'Content-Type':'text/plain'})).status,401);
   assert.equal((await db.query('SELECT id FROM review_moderation_events WHERE review_id=$1',[review.id])).rowCount,0);
   const accepted=await post('START_REVIEW','SUBMITTED');
   assert.equal(accepted.status,200);
   assert.match(accepted.headers.get('cache-control')??'',/no-store/);
   assert.equal(accepted.headers.get('set-cookie'),null);
   assert.deepEqual(await accepted.json(),{id:review.id,status:'UNDER_REVIEW'});
   assert.equal((await post('START_REVIEW','SUBMITTED')).status,409);
   await db.query('UPDATE reviews SET verified_experience_snapshot=false WHERE id=$1',[review.id]);
   assert.equal((await post('PUBLISH','UNDER_REVIEW')).status,409);
   await db.query('UPDATE reviews SET verified_experience_snapshot=true WHERE id=$1',[review.id]);
   process.env.SERVICES_REQUIRE_REVIEW_MODERATION_REASON='enabled';
   assert.equal((await post('PUBLISH','UNDER_REVIEW')).status,400);
   assert.equal((await post('PUBLISH','UNDER_REVIEW',{},'SPAM')).status,400);
   assert.equal((await db.query('SELECT id FROM review_moderation_events WHERE review_id=$1',[review.id])).rowCount,1);
   const published=await post('PUBLISH','UNDER_REVIEW',{},'POLICY_COMPLIANT');
   assert.equal(published.status,200);
   assert.deepEqual(await published.json(),{id:review.id,status:'PUBLISHED'});
   assert.deepEqual(await readVerifiedReviewRating(db,'organization',f.seller),{count:1,average:4});
   const {submitReviewReport}=await import('../src/modules/requests/submit-review-report.js');
   const reporters=[randomUUID(),randomUUID(),randomUUID()];
   for(const person of reporters){
    const userId=randomUUID();
    await db.query('INSERT INTO users(id) VALUES($1)',[userId]);
    await db.query('INSERT INTO persons(id,user_id) VALUES($1,$2)',[person,userId]);
   }
   await submitReviewReport(db,reporters[0]!,review.id,{reason_code:'SPAM'});
   await submitReviewReport(db,reporters[1]!,review.id,{reason_code:'SPAM'});
   await submitReviewReport(db,reporters[2]!,review.id,{reason_code:'ABUSE'});
   const summary=await getQueue();
   assert.equal(summary.status,200);
   const summaryText=await summary.text();
   assert.deepEqual(JSON.parse(summaryText),{items:[{...payload.items[0],status:'PUBLISHED',reportCounts:[{reasonCode:'ABUSE',count:1},{reasonCode:'SPAM',count:2}]}]});
   for(const reporter of reporters)assert.ok(!summaryText.includes(reporter));
   assert.deepEqual(await readVerifiedReviewRating(db,'organization',f.seller),{count:1,average:4});
   delete process.env.SERVICES_ENABLE_PLATFORM_REVIEW_REPORT_SUMMARY;
   const legacy=await getQueue();
   assert.equal(legacy.status,200);
   assert.deepEqual(await legacy.json(),{items:[{...payload.items[0],status:'PUBLISHED'}]});
   process.env.SERVICES_ENABLE_PLATFORM_REVIEW_REPORT_SUMMARY='enabled';
   await db.query('DELETE FROM platform_admin_grants WHERE id=$1',[grant]);
   assert.equal((await post('HIDE','PUBLISHED',{},'SPAM')).status,401);
   await db.query('INSERT INTO platform_admin_grants(id,staff_id,scope) VALUES($1,$2,$3)',[grant,staff,'review:'+review.id]);
   assert.equal((await post('HIDE','PUBLISHED')).status,400);
   assert.equal((await post('HIDE','PUBLISHED',{},'POLICY_COMPLIANT')).status,400);
   const hidden=await post('HIDE','PUBLISHED',{},'SPAM');
   assert.equal(hidden.status,200);
   assert.deepEqual(await hidden.json(),{id:review.id,status:'HIDDEN'});
   assert.equal((await post('REMOVE','HIDDEN')).status,409);
   assert.equal((await post('HIDE','PUBLISHED',{},'SPAM')).status,409);
  }finally{
   await app.close();
   if(priorSummaryFlag===undefined)delete process.env.SERVICES_ENABLE_PLATFORM_REVIEW_REPORT_SUMMARY;
   else process.env.SERVICES_ENABLE_PLATFORM_REVIEW_REPORT_SUMMARY=priorSummaryFlag;
   if(priorReasonFlag===undefined)delete process.env.SERVICES_REQUIRE_REVIEW_MODERATION_REASON;
   else process.env.SERVICES_REQUIRE_REVIEW_MODERATION_REASON=priorReasonFlag;
   if(priorQueueFlag===undefined)delete process.env.SERVICES_ENABLE_PLATFORM_REVIEW_QUEUE_HTTP;
   else process.env.SERVICES_ENABLE_PLATFORM_REVIEW_QUEUE_HTTP=priorQueueFlag;
   if(priorFlag===undefined)delete process.env.SERVICES_ENABLE_PLATFORM_REVIEW_MODERATION_HTTP;
   else process.env.SERVICES_ENABLE_PLATFORM_REVIEW_MODERATION_HTTP=priorFlag;
   if(priorKey===undefined)delete process.env.PLATFORM_ADMIN_SESSION_HMAC_KEY;
   else process.env.PLATFORM_ADMIN_SESSION_HMAC_KEY=priorKey;
  }
  assert.deepEqual(await readVerifiedReviewRating(db,'organization',f.seller),{count:0,average:null});
  const evidence=await db.query('SELECT actor_staff_id,from_state::text,to_state::text,reason_code FROM review_moderation_events WHERE review_id=$1',[review.id]);
  assert.equal(evidence.rows.length,3);
  assert.equal(evidence.rows.find(row=>row.to_state==='UNDER_REVIEW')?.reason_code,null);
  assert.equal(evidence.rows.find(row=>row.to_state==='PUBLISHED')?.reason_code,'POLICY_COMPLIANT');
  assert.equal(evidence.rows.find(row=>row.to_state==='HIDDEN')?.reason_code,'SPAM');
  await db.query('SAVEPOINT invalid_reason');
  await assert.rejects(db.query(`INSERT INTO review_moderation_events(id,review_id,actor_staff_id,from_state,to_state,reason_code) VALUES($1,$2,$3,'PUBLISHED','HIDDEN','POLICY_COMPLIANT')`,[randomUUID(),review.id,staff]),/review_moderation_reason_code/);
  await db.query('ROLLBACK TO SAVEPOINT invalid_reason');
  await db.query('RELEASE SAVEPOINT invalid_reason');
  for(const [from_state,to_state] of [['SUBMITTED','UNDER_REVIEW'],['UNDER_REVIEW','PUBLISHED'],['PUBLISHED','HIDDEN']])
   assert.ok(evidence.rows.some(row=>row.actor_staff_id===staff&&row.from_state===from_state&&row.to_state===to_state));
  for(const sql of ['UPDATE review_moderation_events SET occurred_at=now() WHERE review_id=$1','DELETE FROM review_moderation_events WHERE review_id=$1']){
   await db.query('SAVEPOINT immutable_check');
   await assert.rejects(db.query(sql,[review.id]),/append-only/);
   await db.query('ROLLBACK TO SAVEPOINT immutable_check');
   await db.query('RELEASE SAVEPOINT immutable_check');
  }
  assert.equal((await db.query('SELECT id FROM review_moderation_events WHERE review_id=$1',[review.id])).rowCount,3);
 });
});


// Dedicated committed fixtures are required for independent PostgreSQL sessions.
// Run inside the disposable CI database only; immutable audit rows remain evidence.
test('concurrent review decisions serialize and write one audit event',async()=>{
 const {randomBytes}=await import('node:crypto');
 const {issueAdminSessionToken}=await import('../src/modules/admin/admin-session-token.js');
 const {moderateReview}=await import('../src/modules/admin/review-moderation.transaction.js');
 const {submitCustomerReview}=await import('../src/modules/requests/submit-customer-review.js');
 await withFixture(async(db,f)=>{
  await confirmCustomerRequestCompletion(db,f.request,f.customer,1);
  const review=await submitCustomerReview(db,f.customer,f.request,{target:'organization',rating:5});
  const user=randomUUID(),staff=randomUUID(),pepper=randomBytes(32),token=issueAdminSessionToken(pepper);
  await db.query('INSERT INTO users(id) VALUES($1)',[user]);
  await db.query("INSERT INTO platform_admin_staff(id,user_id,role) VALUES($1,$2,'operator')",[staff,user]);
  await db.query("INSERT INTO platform_admin_sessions(id,staff_id,token_hash,mfa_verified_at,expires_at) VALUES($1,$2,$3,now()-interval '1 minute',now()+interval '1 hour')",[randomUUID(),staff,token.tokenHash]);
  await db.query("INSERT INTO platform_admin_totp_factors(staff_id,encrypted_secret,key_version,created_at,activated_at) VALUES($1,'integration-test-placeholder-encrypted-envelope','test-v1',now()-interval '4 minutes',now()-interval '3 minutes')",[staff]);
  await db.query('INSERT INTO platform_admin_grants(id,staff_id,scope) VALUES($1,$2,$3)',[randomUUID(),staff,'review:'+review.id]);
  // Remove completion side effects before committing the concurrency fixture;
  // other integration tests consume the shared outbox globally.
  await db.query('DELETE FROM notification_intents WHERE domain_event_id IN (SELECT id FROM domain_outbox_events WHERE subject_id=$1)',[f.request]);
  await db.query('DELETE FROM domain_outbox_events WHERE subject_id=$1',[f.request]);
  await db.query('COMMIT');
  const clients=[new Client({connectionString:process.env.DATABASE_URL}),new Client({connectionString:process.env.DATABASE_URL})];
  try{
   await Promise.all(clients.map(c=>c.connect()));
   await Promise.all(clients.map(async c=>{await c.query('BEGIN');await c.query("SET LOCAL statement_timeout='10s'");}));
   const outcomes=await Promise.allSettled(clients.map(async c=>{
    try{
     const result=await moderateReview(c,token.token,pepper,review.id,{action:'START_REVIEW',expected_state:'SUBMITTED'});
     await c.query('COMMIT');return result;
    }catch(error){await c.query('ROLLBACK');throw error;}
   }));
   const winners=outcomes.filter(x=>x.status==='fulfilled');
   const losers=outcomes.filter(x=>x.status==='rejected');
   assert.equal(winners.length,1);assert.equal(losers.length,1);
   assert.match(String(losers[0]!.reason),/state conflict/);
   assert.deepEqual(winners[0]!.value,{id:review.id,status:'UNDER_REVIEW'});
   assert.deepEqual((await db.query('SELECT status::text FROM reviews WHERE id=$1',[review.id])).rows,[{status:'UNDER_REVIEW'}]);
   assert.deepEqual((await db.query('SELECT from_state::text,to_state::text FROM review_moderation_events WHERE review_id=$1',[review.id])).rows,[{from_state:'SUBMITTED',to_state:'UNDER_REVIEW'}]);
  }finally{await Promise.allSettled(clients.map(c=>c.end()));}
 });
});


test('public rating includes all eligible reviews beyond the bounded recent list',async()=>{
 const {submitCustomerReview}=await import('../src/modules/requests/submit-customer-review.js');
 const {readPublicSellerReviewSummary}=await import('../src/modules/catalog/public-seller-reviews.repository.js');
 const {readVerifiedReviewRating}=await import('../src/modules/requests/review-rating.repository.js');
 await withFixture(async(db,f)=>{
  const reviews:string[]=[];
  for(let i=0;i<21;i++){
   const request=i===0?f.request:randomUUID();
   if(i!==0)await db.query(`INSERT INTO service_requests(id,offer_id,customer_person_id,source_context,
    seller_professional_id,seller_organization_id,status,accepted_at)
    SELECT $1,offer_id,customer_person_id,source_context,seller_professional_id,
    seller_organization_id,'ACCEPTED',now() FROM service_requests WHERE id=$2`,[request,f.request]);
   await confirmCustomerRequestCompletion(db,request,f.customer,1);
   const review=await submitCustomerReview(db,f.customer,request,{target:'organization',rating:i===0?1:5});
   reviews.push(review.id);
   await db.query("UPDATE reviews SET status='PUBLISHED',created_at=now()+$2::int*interval '1 second' WHERE id=$1",[review.id,i]);
  }
  const summary=await readPublicSellerReviewSummary(db,'organization',f.seller);
  assert.equal(summary.items.length,20);
  assert.ok(summary.items.every(item=>item.rating===5));
  assert.ok(!summary.items.some(item=>item.id===reviews[0]));
  assert.deepEqual(summary.rating,{count:21,average:4.81});
  assert.deepEqual(summary.rating,await readVerifiedReviewRating(db,'organization',f.seller));
  await db.query("UPDATE reviews SET status='HIDDEN' WHERE id=$1",[reviews[0]]);
  const hidden=await readPublicSellerReviewSummary(db,'organization',f.seller);
  assert.deepEqual(hidden.rating,{count:20,average:5});
  assert.deepEqual(hidden.items,summary.items);
 });
});


test('review eligibility is owner-scoped and derives target and duplicate status',async()=>{
 const {readCustomerReviewEligibility}=await import('../src/modules/requests/customer-review-eligibility.js');
 const {submitCustomerReview,CustomerReviewRejected}=await import('../src/modules/requests/submit-customer-review.js');
 for(const target of ['professional','organization'] as const){
  await withFixture(async(db,f)=>{
   const denied=(e:unknown)=>e instanceof CustomerReviewRejected&&e.reason==='not_found';
   await assert.rejects(readCustomerReviewEligibility(db,randomUUID(),f.request),denied);
   await assert.rejects(readCustomerReviewEligibility(db,f.customer,randomUUID()),denied);
   assert.deepEqual(await readCustomerReviewEligibility(db,f.customer,f.request),{target:null,state:'unavailable'});
   await confirmCustomerRequestCompletion(db,f.request,f.customer,1);
   assert.deepEqual(await readCustomerReviewEligibility(db,f.customer,f.request),{target,state:'eligible'});
   const receipt=await submitCustomerReview(db,f.customer,f.request,{target,rating:4});
   assert.deepEqual(await readCustomerReviewEligibility(db,f.customer,f.request),{target,state:'submitted'});
   await db.query("UPDATE reviews SET status='HIDDEN' WHERE id=$1",[receipt.id]);
   assert.deepEqual(await readCustomerReviewEligibility(db,f.customer,f.request),{target,state:'submitted'});
   await db.query("UPDATE service_experiences SET status='DISPUTED' WHERE request_id=$1",[f.request]);
   assert.deepEqual(await readCustomerReviewEligibility(db,f.customer,f.request),{target:null,state:'unavailable'});
  },{personal:target==='professional'});
 }
});


test('concurrent customer review submissions commit exactly one review per experience and seller',async()=>{
 const {submitCustomerReview,CustomerReviewRejected}=await import('../src/modules/requests/submit-customer-review.js');
 const {readCustomerReviewEligibility}=await import('../src/modules/requests/customer-review-eligibility.js');
 for(const target of ['organization','professional'] as const){
  await withFixture(async(db,f)=>{
   await confirmCustomerRequestCompletion(db,f.request,f.customer,1);
   await db.query('DELETE FROM notification_intents WHERE domain_event_id IN (SELECT id FROM domain_outbox_events WHERE subject_id=$1)',[f.request]);
   await db.query('DELETE FROM domain_outbox_events WHERE subject_id=$1',[f.request]);
   await db.query('COMMIT');
   const clients=[new Client({connectionString:process.env.DATABASE_URL}),new Client({connectionString:process.env.DATABASE_URL})];
   try{
    await Promise.all(clients.map(c=>c.connect()));
    await Promise.all(clients.map(async c=>{await c.query('BEGIN');await c.query("SET LOCAL statement_timeout='10s'");}));
    const results=await Promise.allSettled(clients.map(async(c,i)=>{
     try{
      const receipt=await submitCustomerReview(c,f.customer,f.request,{target,rating:i===0?1:5});
      await c.query('COMMIT');return receipt;
     }catch(error){await c.query('ROLLBACK');throw error;}
    }));
    const winners=results.filter(x=>x.status==='fulfilled'),losers=results.filter(x=>x.status==='rejected');
    assert.equal(winners.length,1);assert.equal(losers.length,1);
    assert.ok(losers[0]!.reason instanceof CustomerReviewRejected);
    assert.equal(losers[0]!.reason.reason,'conflict');
    const rows=await db.query(`SELECT review.id::text,review.status::text,review.rating FROM reviews review
     JOIN service_experiences e ON e.id=review.experience_id WHERE e.request_id=$1`,[f.request]);
    assert.equal(rows.rowCount,1);
    assert.equal(rows.rows[0].id,winners[0]!.value.id);
    assert.equal(rows.rows[0].status,'SUBMITTED');
    assert.ok([1,5].includes(rows.rows[0].rating));
    assert.deepEqual(await readCustomerReviewEligibility(db,f.customer,f.request),{target,state:'submitted'});
   }finally{await Promise.allSettled(clients.map(c=>c.end()));}
  },{personal:target==='professional'});
 }
});

test('registered review report intake is bounded to visible reviews and never changes rating',async()=>{
 const {submitCustomerReview}=await import('../src/modules/requests/submit-customer-review.js');
 const {submitReviewReport,ReviewReportRejected}=await import('../src/modules/requests/submit-review-report.js');
 const {readPublicSellerReviewSummary}=await import('../src/modules/catalog/public-seller-reviews.repository.js');
 await withFixture(async(db,f)=>{
  const user=randomUUID(),reporter=randomUUID();
  await db.query('INSERT INTO users(id) VALUES($1)',[user]);
  await db.query('INSERT INTO persons(id,user_id) VALUES($1,$2)',[reporter,user]);
  await confirmCustomerRequestCompletion(db,f.request,f.customer,1);
  const review=await submitCustomerReview(db,f.customer,f.request,{target:'organization',rating:4});
  const reason={reason_code:'SPAM'};
  const denied=(e:unknown)=>e instanceof ReviewReportRejected&&e.reason==='not_found';
  await assert.rejects(submitReviewReport(db,reporter,review.id,reason),denied);
  await assert.rejects(submitReviewReport(db,reporter,randomUUID(),reason),denied);
  await db.query("UPDATE reviews SET status='PUBLISHED' WHERE id=$1",[review.id]);
  for(const invalid of [{reason_code:'POLICY_COMPLIANT'},{...reason,reporter_person_id:f.customer},{reason_code:'arbitrary'},null])
   await assert.rejects(submitReviewReport(db,reporter,review.id,invalid),(e:unknown)=>e instanceof ReviewReportRejected&&e.reason==='invalid_input');
  const before=await readPublicSellerReviewSummary(db,'organization',f.seller);
  const receipt=await submitReviewReport(db,reporter,review.id,reason);
  assert.equal(receipt.status,'submitted');
  assert.deepEqual((await db.query('SELECT reporter_person_id::text,reason_code FROM review_reports WHERE id=$1',[receipt.id])).rows,[{reporter_person_id:reporter,reason_code:'SPAM'}]);
  await assert.rejects(submitReviewReport(db,reporter,review.id,reason),(e:unknown)=>e instanceof ReviewReportRejected&&e.reason==='conflict');
  assert.deepEqual(await readPublicSellerReviewSummary(db,'organization',f.seller),before);
  await db.query("UPDATE reviews SET status='HIDDEN' WHERE id=$1",[review.id]);
  await assert.rejects(submitReviewReport(db,f.customer,review.id,reason),denied);
 });
});
