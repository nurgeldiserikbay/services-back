import {isActivatableDelivery,ALLOWED_CONTACTS_SQL} from './offer-delivery-scope.js';
import {BadRequestException,ConflictException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {readAccountMe} from './account-me.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Action='publish'|'resume';
export type OfferActivationReceipt={id:string;status:'published';revision:number};
export function parseOfferActivation(profileId:unknown,offerId:unknown,match:unknown,body:unknown,action:unknown){
 if(typeof profileId!=='string'||!UUID.test(profileId)||typeof offerId!=='string'||!UUID.test(offerId)||
 typeof match!=='string'||!/^"[1-9][0-9]{0,9}"$/.test(match)||Number(match.slice(1,-1))>=2147483647||
 !body||typeof body!=='object'||Object.getPrototypeOf(body)!==Object.prototype||Reflect.ownKeys(body).length!==0||
 (action!=='publish'&&action!=='resume'))throw new BadRequestException('Invalid offer activation');
 return {profileId:profileId.toLowerCase(),offerId:offerId.toLowerCase(),revision:Number(match.slice(1,-1)),action:action as Action};
}
// Shared validation acquires exclusive profile and offer locks in that order.
async function lockAndValidateOfferActivation(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,profileId:unknown,offerId:unknown,match:unknown,body:unknown,action:unknown){
 const cmd=parseOfferActivation(profileId,offerId,match,body,action);
 const actor=await readAccountMe(db,token,pepper);
 if(!actor)throw new UnauthorizedException('Authentication required');
 const profile=await db.query<{status:string;profession_id:string}>(
  'SELECT status::text,profession_id::text FROM professional_profiles WHERE id=$1::uuid AND person_id=$2::uuid FOR UPDATE',[cmd.profileId,actor.person_id]);
 if(profile.rows.length!==1)throw new NotFoundException('Offer unavailable');
 if(!['DRAFT','PUBLISHED'].includes(profile.rows[0].status))throw new ConflictException('Profile unavailable');
 const offer=await db.query<{status:string;revision:number;title:string;delivery_mode:string;definition_id:string;location_id:string|null;city_id:string|null;contacts_allowed:boolean}>(
  "SELECT status::text,revision,title,delivery_mode,definition_id::text,location_id::text,city_id::text,"+ALLOWED_CONTACTS_SQL+" AS contacts_allowed FROM service_offers WHERE id=$1::uuid AND professional_id=$2::uuid AND organization_id IS NULL FOR UPDATE",[cmd.offerId,cmd.profileId]);
 if(offer.rows.length!==1)throw new NotFoundException('Offer unavailable');
 const row=offer.rows[0];
 if(row.status!==(cmd.action==='publish'?'DRAFT':'PAUSED')||row.revision!==cmd.revision)throw new ConflictException('Offer state or revision conflict');
 if(row.title.trim().length<3||!isActivatableDelivery(row))
  throw new ConflictException('Offer content outside supported activation scope');
 const evidence=await db.query<{taxonomy_valid:boolean;moderation_blocked:boolean;active_obligations:boolean}>(`
 SELECT EXISTS(SELECT 1 FROM profession_services WHERE profession_id=$1::uuid AND service_id=$2::uuid) AS taxonomy_valid,
 EXISTS(SELECT 1 FROM platform_moderation_cases WHERE resource_scope IN ($3,$4) AND state<>'closed') AS moderation_blocked,
 (EXISTS(SELECT 1 FROM service_requests WHERE offer_id=$5::uuid AND status IN ('PENDING','ACCEPTED'))
 OR EXISTS(SELECT 1 FROM service_assignments WHERE offer_id=$5::uuid AND status IN ('PROPOSED','ACCEPTED'))) AS active_obligations
 `,[profile.rows[0].profession_id,row.definition_id,'professional:'+cmd.profileId,'offer:'+cmd.offerId,cmd.offerId]);
 const facts=evidence.rows[0];
 if(evidence.rows.length!==1||facts.taxonomy_valid!==true||facts.moderation_blocked!==false||facts.active_obligations!==false)
  throw new ConflictException('Offer activation prerequisites not met');
 const approval=await db.query<{approved:boolean;rejected:boolean}>(`
 SELECT EXISTS(SELECT 1 FROM professional_offer_moderation_decisions d
 JOIN platform_moderation_cases c ON c.id=d.case_id
 WHERE d.offer_id=$1::uuid AND d.offer_revision=$2 AND d.decision='APPROVE'
 AND c.subject_kind='offer' AND c.resource_scope=$3 AND c.state='closed') AS approved,
 EXISTS(SELECT 1 FROM professional_offer_moderation_decisions d
 WHERE d.offer_id=$1::uuid AND d.offer_revision=$2 AND d.decision='REJECT') AS rejected
 `,[cmd.offerId,cmd.revision,'offer:'+cmd.offerId]);
 if(approval.rows.length!==1||approval.rows[0]?.approved!==true||approval.rows[0]?.rejected!==false)
  throw new ConflictException('Offer requires explicit current moderation approval');
 return cmd;
}

/** Preflight only; caller owns transaction. */
export async function checkOwnOfferActivationReadiness(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,profileId:unknown,offerId:unknown,match:unknown,body:unknown,action:unknown){
 const cmd=await lockAndValidateOfferActivation(db,token,pepper,profileId,offerId,match,body,action);
 return {id:cmd.offerId,revision:cmd.revision,ready:false as const,reason:'lock_review_required' as const};
}

/** Internal activation primitive; caller must own a transaction and roll back on failure.
 * Lock profile before offer. First offer may be activated under DRAFT profile,
 * but public discovery and request creation require a published profile snapshot.
 * Do not expose until concurrency, moderation intake and publication gates pass. */
export async function activateOwnProfessionalOffer(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,profileId:unknown,offerId:unknown,match:unknown,body:unknown,action:unknown):Promise<OfferActivationReceipt>{
 const cmd=await lockAndValidateOfferActivation(db,token,pepper,profileId,offerId,match,body,action);
 const expected=cmd.action==='publish'?'DRAFT':'PAUSED';
 const updated=await db.query<OfferActivationReceipt>(
  "UPDATE service_offers SET status='PUBLISHED',revision=revision+1 WHERE id=$1::uuid AND professional_id=$2::uuid AND organization_id IS NULL AND revision=$3 AND status::text=$4 RETURNING id::text,lower(status::text) AS status,revision",
  [cmd.offerId,cmd.profileId,cmd.revision,expected]);
 if(updated.rows.length!==1||updated.rows[0]?.id!==cmd.offerId||updated.rows[0]?.status!=='published'||updated.rows[0]?.revision!==cmd.revision+1)
  throw new ConflictException('Offer state or revision conflict');
 return updated.rows[0];
}
