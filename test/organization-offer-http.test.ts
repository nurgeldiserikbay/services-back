import 'reflect-metadata';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {Module} from '@nestjs/common';
import {NestFactory} from '@nestjs/core';
import type {AddressInfo} from 'node:net';
import {AccountOrganizationOffersController} from '../src/modules/identity/account-organization-offers.controller.js';
import {AccountBearerSessionService} from '../src/modules/identity/account-bearer-session.service.js';

test('corporate HTTP routes default deny and forward only bearer-authenticated commands',{timeout:20000},async()=>{
 const id='10000000-0000-4000-8000-000000000001',offer='10000000-0000-4000-8000-000000000002';
 const token='a'.repeat(43),key='10000000-0000-4000-8000-000000000003';
 const root='/v1/me/organizations',offers=root+'/'+id+'/offers',item=offers+'/'+offer;
 const routes=[
  ['GET',root,'INVENTORY','ownOrganizations',[token,undefined]],
  ['GET',offers,'OFFER_INVENTORY','ownOrganizationOffers',[token,id,undefined]],
  ['POST',offers,'OFFER_CREATION','createOrganizationDraftOffer',[token,id,{},key]],
  ['PATCH',item,'OFFER_EDITING','updateOrganizationDraftOffer',[token,id,offer,'"1"',{}]],
  ['GET',item+'/moderation-status','OFFER_MODERATION_STATUS','organizationOfferModerationStatus',[token,id,offer]],
  ['POST',item+'/submit-moderation','OFFER_MODERATION_INTAKE','submitOrganizationOfferModeration',[token,id,offer,'"1"',{}]],
  ['POST',item+'/publish','OFFER_ACTIVATION','activateOrganizationOffer',[token,id,offer,'"1"',{},'publish']],
  ['POST',item+'/resume','OFFER_ACTIVATION','activateOrganizationOffer',[token,id,offer,'"1"',{},'resume']],
  ['POST',item+'/pause','OFFER_WITHDRAWAL','withdrawOrganizationOffer',[token,id,offer,'"1"',{},'pause']],
  ['POST',item+'/archive','OFFER_WITHDRAWAL','withdrawOrganizationOffer',[token,id,offer,'"1"',{},'archive']],
 ] as const;
 const flags=[...new Set(routes.map(row=>'SERVICES_ENABLE_ORGANIZATION_'+row[2]))];
 const previous=new Map(flags.map(flag=>[flag,process.env[flag]]));
 const calls:Array<{method:string;args:unknown[]}>=[];
 const fake=Object.fromEntries(routes.map(row=>[row[3],(...args:unknown[])=>{calls.push({method:row[3],args});return {ok:true};}]));
 @Module({controllers:[AccountOrganizationOffersController],providers:[{provide:AccountBearerSessionService,useValue:fake}]})
 class TestModule{}
 const app=await NestFactory.create(TestModule,{logger:false});
 try{
  app.setGlobalPrefix('v1');
  await app.listen(0,'127.0.0.1');
  const base='http://127.0.0.1:'+(app.getHttpServer().address() as AddressInfo).port;
  for(const flag of flags)delete process.env[flag];
  for(const [method,path,suffix,service,args] of routes){
   const request=(authorization?:string)=>fetch(base+path,{method,headers:{...(authorization?{Authorization:authorization}:{}),'Content-Type':'application/json','If-Match':'"1"','Idempotency-Key':key},...(method==='GET'?{}:{body:'{}'}),signal:AbortSignal.timeout(2000)});
   const disabled=await request('Bearer '+token);assert.equal(disabled.status,404);await disabled.text();
   const flag='SERVICES_ENABLE_ORGANIZATION_'+suffix;
   process.env[flag]='enabled';
   for(const invalid of [undefined,'Bearer bad','Basic '+token]){
    const denied=await request(invalid);assert.equal(denied.status,401);await denied.text();
   }
   assert.equal(calls.length,0);
   const accepted=await request('Bearer '+token);
   assert.equal(accepted.status,method==='POST'?201:200);
   assert.match(accepted.headers.get('cache-control')??'',/private.*no-store/i);
   assert.match(accepted.headers.get('x-robots-tag')??'',/noindex/i);
   assert.deepEqual(await accepted.json(),{ok:true});
   assert.deepEqual(calls.splice(0),[{method:service,args:[...args]}]);
   delete process.env[flag];
  }
 }finally{
  for(const [flag,value] of previous){if(value===undefined)delete process.env[flag];else process.env[flag]=value;}
  await app.close();
 }
});
