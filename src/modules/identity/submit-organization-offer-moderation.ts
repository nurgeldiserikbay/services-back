import {ACTIVATABLE_DELIVERY_SQL} from './offer-delivery-scope.js';
import {ConflictException,NotFoundException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {lockOrganizationOfferAuthority} from './account-organization-offers.js';
import {parseOfferActivation} from './offer-activation-readiness.js';
export type CorporateOfferSubmissionReceipt={case_id:string;offer_id:string;offer_revision:number;state:'triage'|'in_review'|'decision'};
/** Transaction only: lock organization, membership, offer and case in order. */
export async function submitOwnOrganizationOfferModeration(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,organizationId:unknown,offerId:unknown,match:unknown,body:unknown):Promise<CorporateOfferSubmissionReceipt>{
 const cmd=parseOfferActivation(organizationId,offerId,match,body,'publish');
 await lockOrganizationOfferAuthority(db,organizationId,token,pepper,true);
 const offer=await db.query<{status:string;revision:number;definition_id:string;eligible:boolean}>(`
 SELECT status::text,revision,definition_id::text,
 (length(trim(title))>=3 AND ${ACTIVATABLE_DELIVERY_SQL}) AS eligible
 FROM service_offers WHERE id=$1::uuid AND organization_id=$2::uuid AND professional_id IS NULL FOR UPDATE
 `,[cmd.offerId,cmd.profileId]);
 if(offer.rows.length!==1)throw new NotFoundException('Offer unavailable');
 const row=offer.rows[0];
 if(!['DRAFT','PAUSED'].includes(row.status)||row.revision!==cmd.revision||row.eligible!==true)throw new ConflictException('Offer state or revision conflict');
 const taxonomy=await db.query('SELECT 1 FROM service_definitions WHERE id=$1::uuid FOR SHARE',[row.definition_id]);
 if(taxonomy.rows.length!==1)throw new ConflictException('Offer taxonomy unavailable');
 const scope='offer:'+cmd.offerId;
 const prior=await db.query<{id:string;state:string;offer_revision:number|null}>(`
 SELECT c.id::text,c.state,s.offer_revision FROM platform_moderation_cases c
 LEFT JOIN professional_offer_moderation_submissions s ON s.case_id=c.id
 WHERE c.resource_scope=$1 AND c.subject_kind='offer' AND c.state<>'closed' FOR UPDATE OF c
 `,[scope]);
 if(prior.rows.length){
  const existing=prior.rows[0];
  if(prior.rows.length===1&&existing.offer_revision===cmd.revision&&(existing.state==='triage'||existing.state==='in_review'||existing.state==='decision'))
   return {case_id:existing.id,offer_id:cmd.offerId,offer_revision:cmd.revision,state:existing.state};
  throw new ConflictException('Existing moderation case must be resolved');
 }
 const decided=await db.query('SELECT 1 FROM professional_offer_moderation_decisions WHERE offer_id=$1::uuid AND offer_revision=$2 LIMIT 1',[cmd.offerId,cmd.revision]);
 if(decided.rows.length)throw new ConflictException('Offer revision already decided');
 const submitted=await db.query('SELECT 1 FROM professional_offer_moderation_submissions WHERE offer_id=$1::uuid AND offer_revision=$2',[cmd.offerId,cmd.revision]);
 if(submitted.rows.length)throw new ConflictException('Offer revision already submitted');
 const id=randomUUID();
 await db.query("INSERT INTO platform_moderation_cases(id,resource_scope,subject_kind,state) VALUES($1::uuid,$2,'offer','triage')",[id,scope]);
 await db.query('INSERT INTO professional_offer_moderation_submissions(case_id,offer_id,offer_revision) VALUES($1::uuid,$2::uuid,$3)',[id,cmd.offerId,cmd.revision]);
 return {case_id:id,offer_id:cmd.offerId,offer_revision:cmd.revision,state:'triage'};
}
