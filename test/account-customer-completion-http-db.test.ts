import 'reflect-metadata';
import {PublicProfileController} from '../src/modules/catalog/public-profile.controller.js';
import {PublicProfileRepository} from '../src/modules/catalog/public-profile.repository.js';
import {AccountCustomerReviewController} from '../src/modules/identity/account-customer-review.controller.js';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {BadRequestException,Module,UnauthorizedException} from '@nestjs/common';
import {NestFactory} from '@nestjs/core';
import {Client} from 'pg';
import {AccountCustomerCompletionController} from
 '../src/modules/identity/account-customer-completion.controller.js';
import {AccountBearerSessionService} from
 '../src/modules/identity/account-bearer-session.service.js';
import {issueSessionToken} from '../src/modules/identity/session-proof.js';

test('completion HTTP boundary denies invalid bearer, weak version and nonempty payload',async()=>{
 let mutations=0;
 const mock={completeOwnRequest:async(token:string,id:string,version:number)=>{
  mutations++;
  assert.equal(token,'a'.repeat(43));
  assert.equal(id,'11111111-1111-4111-8111-111111111111');
  assert.equal(version,1);
  return {id,state:'completed',version:2};
 }};
 const controller=new AccountCustomerCompletionController(mock as never);
 const id='11111111-1111-4111-8111-111111111111';
 for(const invalid of [undefined,'Basic abc','Bearer bad']){
  await assert.rejects(controller.complete(invalid,id,'"1"',{}),UnauthorizedException);
 }
 for(const invalid of [undefined,'1','W/"1"','"0"','*','"99999999999"']){
  await assert.rejects(controller.complete('Bearer '+'a'.repeat(43),id,invalid,{}),BadRequestException);
 }
 for(const invalid of [undefined,null,[],{note:'not allowed'},'{}']){
  await assert.rejects(controller.complete('Bearer '+'a'.repeat(43),id,'"1"',invalid),BadRequestException);
 }
 assert.equal(mutations,0,'denials must occur before entering transaction');
 assert.deepEqual(await controller.complete('Bearer '+'a'.repeat(43),id,'"1"',{}),
  {id,state:'completed',version:2});
 assert.equal(mutations,1);
});

test('real Nest HTTP and PostgreSQL complete only for active owning bearer',async()=>{
 if(!process.env.DATABASE_URL)throw Error('DATABASE_URL required');
 const db=new Client({connectionString:process.env.DATABASE_URL});
 await db.connect();await db.query('BEGIN');
 const previous=process.env.ACCOUNT_SESSION_HMAC_KEY;
 const reportFlag=process.env.SERVICES_ENABLE_REVIEW_REPORT_HTTP;
 const reviewFlag=process.env.SERVICES_ENABLE_CUSTOMER_REVIEW_HTTP;
 const eligibilityFlag=process.env.SERVICES_ENABLE_CUSTOMER_REVIEW_ELIGIBILITY_HTTP;
 const publicReviewFlag=process.env.SERVICES_ENABLE_PUBLIC_REVIEWS_HTTP;
 const pepper=randomBytes(32);
 process.env.ACCOUNT_SESSION_HMAC_KEY=pepper.toString('base64');
 const owner=issueSessionToken(pepper),foreign=issueSessionToken(pepper);
 const ownerUser=randomUUID(),foreignUser=randomUUID(),sellerUser=randomUUID();
 const ownerPerson=randomUUID(),foreignPerson=randomUUID(),sellerPerson=randomUUID();
 const org=randomUUID(),definition=randomUUID(),offer=randomUUID(),request=randomUUID();
 let app:Awaited<ReturnType<typeof NestFactory.create>>|undefined;
 try{
  await db.query('INSERT INTO users(id) VALUES($1),($2),($3)',
   [ownerUser,foreignUser,sellerUser]);
  await db.query('INSERT INTO persons(id,user_id) VALUES($1,$2),($3,$4),($5,$6)',
   [ownerPerson,ownerUser,foreignPerson,foreignUser,sellerPerson,sellerUser]);
  await db.query(`INSERT INTO sessions(id,user_id,token_hash,family_id,expires_at)
   VALUES($1,$2,$3,$4,now()+interval '1 day'),
         ($5,$6,$7,$8,now()+interval '1 day')`,
   [randomUUID(),ownerUser,owner.hash,randomUUID(),
    randomUUID(),foreignUser,foreign.hash,randomUUID()]);
  await db.query(`INSERT INTO organizations
   (id,owner_person_id,slug,name,status)
   VALUES($1,$2,$3,'Completion HTTP seller','ACTIVE')`,
   [org,sellerPerson,'completion-http-'+randomUUID()]);
  await db.query(`INSERT INTO service_definitions(id,code,name)
   VALUES($1,$2,'Completion HTTP service')`,
   [definition,'completion-http-'+randomUUID()]);
  await db.query(`INSERT INTO service_offers
   (id,definition_id,organization_id,title,status,delivery_mode,contacts)
   VALUES($1,$2,$3,'Completion HTTP offer','PUBLISHED','online','{}'::jsonb)`,
   [offer,definition,org]);
  await db.query(`INSERT INTO service_requests
   (id,offer_id,customer_person_id,source_context,seller_organization_id,
    status,accepted_at)
   VALUES($1,$2,$3,'ORGANIZATION',$4,'ACCEPTED',now())`,
   [request,offer,ownerPerson,org]);
  const service=new AccountBearerSessionService({
   transaction:async<T>(work:(client:Client)=>Promise<T>)=>work(db),
  } as never);
  const profiles=new PublicProfileRepository({
   transaction:async<T>(work:(client:Client)=>Promise<T>)=>work(db),
  } as never);
  @Module({controllers:[AccountCustomerCompletionController,AccountCustomerReviewController,PublicProfileController],
   providers:[{provide:AccountBearerSessionService,useValue:service},
    {provide:PublicProfileRepository,useValue:profiles}]})
  class IsolatedCompletionModule{}
  app=await NestFactory.create(IsolatedCompletionModule,{logger:false});
  app.setGlobalPrefix('v1');
  await app.listen(0,'127.0.0.1');
  const url=(await app.getUrl())+'/v1/account/requests/'+request+'/complete';
  const send=(token:string,match:string,body='{}')=>fetch(url,{
   method:'POST',headers:{Authorization:'Bearer '+token,
    'If-Match':match,'Content-Type':'application/json'},body,redirect:'manual',
  });

  const publicReviewUrl=(await app.getUrl())+'/v1/sellers/organization/'+org+'/reviews';
  delete process.env.SERVICES_ENABLE_PUBLIC_REVIEWS_HTTP;
  assert.equal((await fetch(publicReviewUrl)).status,404,'public reviews default off');
  process.env.SERVICES_ENABLE_PUBLIC_REVIEWS_HTTP='enabled';
  const initial=await fetch(publicReviewUrl);
  assert.equal(initial.status,200);
  assert.deepEqual(await initial.json(),{items:[]});
  const ratingFlag=process.env.SERVICES_ENABLE_PUBLIC_REVIEW_RATING_HTTP;
  process.env.SERVICES_ENABLE_PUBLIC_REVIEW_RATING_HTTP='enabled';
  try{assert.deepEqual(await (await fetch(publicReviewUrl)).json(),{items:[],rating:{count:0,average:null}});}
  finally{if(ratingFlag===undefined)delete process.env.SERVICES_ENABLE_PUBLIC_REVIEW_RATING_HTTP;else process.env.SERVICES_ENABLE_PUBLIC_REVIEW_RATING_HTTP=ratingFlag;}
  assert.match(initial.headers.get('cache-control')??'',/no-store/);
  assert.equal(initial.headers.get('x-content-type-options'),'nosniff');
  for(const invalid of ['invalid/'+org,'organization/invalid','professional/'+org,'organization/'+randomUUID()]){
   assert.equal((await fetch((await app.getUrl())+'/v1/sellers/'+invalid+'/reviews')).status,404);
  }

  const reviewUrl=(await app.getUrl())+'/v1/account/requests/'+request+'/reviews';
  const review=(token:string,body:unknown={target:'organization',rating:5})=>fetch(reviewUrl,{
   method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
   body:JSON.stringify(body),redirect:'manual',
  });
  const eligibilityUrl=(await app.getUrl())+'/v1/account/requests/'+request+'/review-eligibility';
  const eligibility=(token:string,id=request)=>fetch(eligibilityUrl.replace(request,id),{headers:{Authorization:'Bearer '+token},redirect:'manual'});
  delete process.env.SERVICES_ENABLE_CUSTOMER_REVIEW_HTTP;
  assert.equal((await eligibility(owner.token)).status,404);
  assert.equal((await review(owner.token)).status,404,'review route is default off');
  process.env.SERVICES_ENABLE_CUSTOMER_REVIEW_HTTP='enabled';
  delete process.env.SERVICES_ENABLE_CUSTOMER_REVIEW_ELIGIBILITY_HTTP;
  assert.equal((await eligibility(owner.token)).status,404);
  process.env.SERVICES_ENABLE_CUSTOMER_REVIEW_ELIGIBILITY_HTTP='enabled';
  assert.equal((await eligibility('bad')).status,401);
  assert.equal((await eligibility(foreign.token)).status,404);
  assert.equal((await eligibility(owner.token,randomUUID())).status,404);
  const beforeEligibility=await eligibility(owner.token);
  assert.equal(beforeEligibility.status,200);
  assert.match(beforeEligibility.headers.get('cache-control')??'',/private.*no-store/);
  assert.match(beforeEligibility.headers.get('vary')??'',/Authorization/i);
  assert.deepEqual(await beforeEligibility.json(),{target:null,state:'unavailable'});
  assert.equal((await review('bad')).status,401);
  assert.equal((await review(owner.token)).status,404,'no confirmed experience before completion');
  const stranger=await send(foreign.token,'"1"');
  assert.equal(stranger.status,404,'do not reveal other customer request');
  const invalid=await send(owner.token,'W/"1"');
  assert.equal(invalid.status,400);
  const malformed=await send(owner.token,'"1"','{"note":"malicious"}');
  assert.equal(malformed.status,400);
  assert.equal((await db.query<{status:string}>(`
   SELECT status::text FROM service_requests WHERE id=$1`,[request])).rows[0]?.status,'ACCEPTED');

  const completed=await send(owner.token,'"1"');
  assert.equal(completed.status,200);
  assert.deepEqual(await (await eligibility(owner.token)).json(),{target:'organization',state:'eligible'});
  assert.deepEqual(await completed.json(),{id:request,state:'completed',version:2});
  assert.match(completed.headers.get('cache-control')??'',/no-store/);
  assert.equal((await db.query<{status:string;version:number}>(`
   SELECT status::text,version FROM service_requests WHERE id=$1`,[request])).rows[0]?.status,'COMPLETED');
  assert.equal((await db.query<{n:string}>(`
   SELECT count(*)::text n FROM service_experiences WHERE request_id=$1`,[request])).rows[0]?.n,'1');
  const replay=await send(owner.token,'"1"');
  assert.equal(replay.status,409);
  assert.equal((await db.query<{n:string}>(`
   SELECT count(*)::text n FROM domain_outbox_events
   WHERE subject_id=$1 AND topic='service_request.completed'`,[request])).rows[0]?.n,'1');

  assert.equal((await review(foreign.token)).status,404,'foreign request remains hidden');
  assert.equal((await review(owner.token,{target:'organization',rating:6})).status,400);
  assert.equal((await review(owner.token,{target:'professional',rating:5})).status,409);
  const submitted=await review(owner.token);
  assert.equal(submitted.status,201);
  assert.match(submitted.headers.get('cache-control')??'',/no-store/);
  assert.match(submitted.headers.get('x-robots-tag')??'',/noindex/);
  const receipt=await submitted.json() as {id:string;target:string;status:string};
  assert.deepEqual(receipt,{id:receipt.id,target:'organization',status:'submitted'});
  const saved=await db.query('SELECT author_person_id,organization_id,rating,status::text FROM reviews WHERE id=$1',[receipt.id]);
  assert.deepEqual(saved.rows,[{author_person_id:ownerPerson,organization_id:org,rating:5,status:'SUBMITTED'}]);
  assert.equal((await review(owner.token)).status,409,'duplicate review denied');
  assert.deepEqual(await (await eligibility(owner.token)).json(),{target:'organization',state:'submitted'});
  assert.deepEqual(await (await fetch(publicReviewUrl)).json(),{items:[]},'submitted is not public');
  const reportUrl=(await app.getUrl())+'/v1/account/reviews/'+receipt.id+'/reports';
  const report=(token:string,body:unknown={reason_code:'SPAM'},id=receipt.id)=>fetch(reportUrl.replace(receipt.id,id),{
   method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),redirect:'manual',
  });
  delete process.env.SERVICES_ENABLE_REVIEW_REPORT_HTTP;
  assert.equal((await report(foreign.token)).status,404);
  process.env.SERVICES_ENABLE_REVIEW_REPORT_HTTP='enabled';
  assert.equal((await report('bad')).status,401);
  assert.equal((await report(foreign.token)).status,404);
  // Fixture-only publication; this is not an implementation of moderation.
  await db.query("UPDATE reviews SET status='PUBLISHED' WHERE id=$1",[receipt.id]);
  const published=await fetch(publicReviewUrl);
  assert.equal(published.status,200);
  const payload=await published.json() as {items:Array<{id:string;rating:number;comment:string|null;created_at:string}>};
  assert.equal(payload.items.length,1);
  assert.ok(Number.isFinite(Date.parse(payload.items[0]!.created_at)));
  assert.deepEqual(payload,{items:[{id:receipt.id,rating:5,comment:null,created_at:payload.items[0]!.created_at}]});
  assert.equal((await report(foreign.token,{reason_code:'POLICY_COMPLIANT'})).status,400);
  assert.equal((await report(foreign.token,{reason_code:'SPAM',reporter_person_id:ownerPerson})).status,400);
  assert.equal((await report(foreign.token,{reason_code:'SPAM'},randomUUID())).status,404);
  const reported=await report(foreign.token);
  assert.equal(reported.status,201);
  assert.match(reported.headers.get('cache-control')??'',/private.*no-store/);
  const reportReceipt=await reported.json() as {id:string;status:string};
  assert.deepEqual(reportReceipt,{id:reportReceipt.id,status:'submitted'});
  assert.deepEqual((await db.query('SELECT reporter_person_id::text,reason_code FROM review_reports WHERE id=$1',[reportReceipt.id])).rows,[{reporter_person_id:foreignPerson,reason_code:'SPAM'}]);
  assert.equal((await report(foreign.token)).status,409);
  assert.deepEqual(await (await fetch(publicReviewUrl)).json(),payload);
  process.env.SERVICES_ENABLE_PUBLIC_REVIEW_RATING_HTTP='enabled';
  try{
   assert.deepEqual(await (await fetch(publicReviewUrl)).json(),{...payload,rating:{count:1,average:5}});
   await db.query("UPDATE reviews SET status='HIDDEN' WHERE id=$1",[receipt.id]);
   assert.deepEqual(await (await fetch(publicReviewUrl)).json(),{items:[],rating:{count:0,average:null}});
  }finally{if(ratingFlag===undefined)delete process.env.SERVICES_ENABLE_PUBLIC_REVIEW_RATING_HTTP;else process.env.SERVICES_ENABLE_PUBLIC_REVIEW_RATING_HTTP=ratingFlag;}
  assert.deepEqual(await (await fetch(publicReviewUrl)).json(),{items:[]},'hidden review is no longer public');
  await db.query('UPDATE sessions SET revoked_at=now() WHERE token_hash=$1',[owner.hash]);
  assert.equal((await review(owner.token)).status,401,'revoked bearer cannot review');
  assert.equal((await eligibility(owner.token)).status,401,'revoked bearer cannot read eligibility');
  assert.equal((await report(owner.token)).status,401);
  assert.equal((await report(foreign.token)).status,404);
  const revoked=await send(owner.token,'"2"');
  assert.equal(revoked.status,401,'revoked bearer denied before request lookup');
 }finally{
  await app?.close();
  if(reportFlag===undefined)delete process.env.SERVICES_ENABLE_REVIEW_REPORT_HTTP;
  else process.env.SERVICES_ENABLE_REVIEW_REPORT_HTTP=reportFlag;
  if(publicReviewFlag===undefined)delete process.env.SERVICES_ENABLE_PUBLIC_REVIEWS_HTTP;
  else process.env.SERVICES_ENABLE_PUBLIC_REVIEWS_HTTP=publicReviewFlag;
  if(eligibilityFlag===undefined)delete process.env.SERVICES_ENABLE_CUSTOMER_REVIEW_ELIGIBILITY_HTTP;
  else process.env.SERVICES_ENABLE_CUSTOMER_REVIEW_ELIGIBILITY_HTTP=eligibilityFlag;
  if(reviewFlag===undefined)delete process.env.SERVICES_ENABLE_CUSTOMER_REVIEW_HTTP;
  else process.env.SERVICES_ENABLE_CUSTOMER_REVIEW_HTTP=reviewFlag;
  if(previous===undefined)delete process.env.ACCOUNT_SESSION_HMAC_KEY;
  else process.env.ACCOUNT_SESSION_HMAC_KEY=previous;
  await db.query('ROLLBACK').catch(()=>{});
  await db.end();
 }
});
