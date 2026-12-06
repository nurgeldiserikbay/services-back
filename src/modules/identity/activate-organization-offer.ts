import {isActivatableDelivery,ALLOWED_CONTACTS_SQL} from './offer-delivery-scope.js';
import {ConflictException,NotFoundException} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {lockOrganizationOfferAuthority} from './account-organization-offers.js';
import {parseOfferActivation,type OfferActivationReceipt} from './offer-activation-readiness.js';
/** Corporate activation requires an active organization and completed exact-revision review. */
async function lockAndValidateCorporateActivation(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,organizationId:unknown,offerId:unknown,match:unknown,body:unknown,action:unknown){
 const cmd=parseOfferActivation(organizationId,offerId,match,body,action);
 const authority=await lockOrganizationOfferAuthority(db,organizationId,token,pepper,true);
 if(authority.status!=='ACTIVE')throw new ConflictException('Organization must be active');
 const offer=await db.query<{status:string;revision:number;title:string;delivery_mode:string;definition_id:string;location_id:string|null;city_id:string|null;contacts_allowed:boolean}>(
  "SELECT status::text,revision,title,delivery_mode,definition_id::text,location_id::text,city_id::text,"+ALLOWED_CONTACTS_SQL+" AS contacts_allowed FROM service_offers WHERE id=$1::uuid AND organization_id=$2::uuid AND professional_id IS NULL FOR UPDATE",[cmd.offerId,cmd.profileId]);
 if(offer.rows.length!==1)throw new NotFoundException('Offer unavailable');
 const row=offer.rows[0];
 if(row.status!==(cmd.action==='publish'?'DRAFT':'PAUSED')||row.revision!==cmd.revision)throw new ConflictException('Offer state or revision conflict');
 if(row.title.trim().length<3||!isActivatableDelivery(row))
  throw new ConflictException('Offer content outside supported activation scope');
 const evidence=await db.query<{taxonomy_valid:boolean;moderation_blocked:boolean;active_obligations:boolean}>(`
 SELECT EXISTS(SELECT 1 FROM service_definitions WHERE id=$1::uuid) AS taxonomy_valid,
 EXISTS(SELECT 1 FROM platform_moderation_cases WHERE resource_scope IN ($2,$3) AND state<>'closed') AS moderation_blocked,
 (EXISTS(SELECT 1 FROM service_requests WHERE offer_id=$4::uuid AND status IN ('PENDING','ACCEPTED'))
 OR EXISTS(SELECT 1 FROM service_assignments WHERE offer_id=$4::uuid AND status IN ('PROPOSED','ACCEPTED'))) AS active_obligations
 `,[row.definition_id,'organization:'+cmd.profileId,'offer:'+cmd.offerId,cmd.offerId]);
 const facts=evidence.rows[0];
 if(evidence.rows.length!==1||facts.taxonomy_valid!==true||facts.moderation_blocked!==false||facts.active_obligations!==false)
  throw new ConflictException('Offer activation prerequisites not met');
 const approval=await db.query<{approved:boolean;rejected:boolean}>(`
 SELECT EXISTS(SELECT 1 FROM professional_offer_moderation_decisions d
 JOIN platform_moderation_cases c ON c.id=d.case_id
 JOIN professional_offer_moderation_submissions s ON s.case_id=d.case_id AND s.offer_id=d.offer_id AND s.offer_revision=d.offer_revision
 JOIN professional_offer_review_transitions t ON t.case_id=d.case_id AND t.offer_id=d.offer_id AND t.offer_revision=d.offer_revision AND t.to_state='decision'
 WHERE d.offer_id=$1::uuid AND d.offer_revision=$2 AND d.decision='APPROVE'
 AND c.subject_kind='offer' AND c.resource_scope=$3 AND c.state='closed') AS approved,
 EXISTS(SELECT 1 FROM professional_offer_moderation_decisions d
 WHERE d.offer_id=$1::uuid AND d.offer_revision=$2 AND d.decision='REJECT') AS rejected
 `,[cmd.offerId,cmd.revision,'offer:'+cmd.offerId]);
 if(approval.rows.length!==1||approval.rows[0]?.approved!==true||approval.rows[0]?.rejected!==false)
  throw new ConflictException('Offer requires explicit current moderation approval');
 return cmd;
}


export async function activateOwnOrganizationOffer(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,organizationId:unknown,offerId:unknown,match:unknown,body:unknown,action:unknown):Promise<OfferActivationReceipt>{
 const cmd=await lockAndValidateCorporateActivation(db,token,pepper,organizationId,offerId,match,body,action);
 const expected=cmd.action==='publish'?'DRAFT':'PAUSED';
 const updated=await db.query<OfferActivationReceipt>(
  "UPDATE service_offers SET status='PUBLISHED',revision=revision+1 WHERE id=$1::uuid AND organization_id=$2::uuid AND professional_id IS NULL AND revision=$3 AND status::text=$4 RETURNING id::text,lower(status::text) AS status,revision",
  [cmd.offerId,cmd.profileId,cmd.revision,expected]);
 if(updated.rows.length!==1||updated.rows[0]?.id!==cmd.offerId||updated.rows[0]?.status!=='published'||updated.rows[0]?.revision!==cmd.revision+1)
  throw new ConflictException('Offer state or revision conflict');
 return updated.rows[0];
}
