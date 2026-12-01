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
/** Readiness check only; no writes and no HTTP activation.
 * Existing moderation decisions bind profile versions, NOT offer revisions.
 * They must never be treated as an approval of an offer's content.
 * Caller owns transaction. The first offer may belong to a DRAFT profile:
 * requiring PUBLISHED here would deadlock first profile publication. */
export async function checkOwnOfferActivationReadiness(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,profileId:unknown,offerId:unknown,match:unknown,body:unknown,action:unknown){
 const cmd=parseOfferActivation(profileId,offerId,match,body,action);
 const actor=await readAccountMe(db,token,pepper);
 if(!actor)throw new UnauthorizedException('Authentication required');
 const profile=await db.query<{status:string;profession_id:string}>(
  'SELECT status::text,profession_id::text FROM professional_profiles WHERE id=$1::uuid AND person_id=$2::uuid FOR SHARE',[cmd.profileId,actor.person_id]);
 if(profile.rows.length!==1)throw new NotFoundException('Offer unavailable');
 if(!['DRAFT','PUBLISHED'].includes(profile.rows[0].status))throw new ConflictException('Profile unavailable');
 const offer=await db.query<{status:string;revision:number;title:string;delivery_mode:string;definition_id:string;location_id:string|null;city_id:string|null;contacts_empty:boolean}>(
  "SELECT status::text,revision,title,delivery_mode,definition_id::text,location_id::text,city_id::text,contacts='{}'::jsonb AS contacts_empty FROM service_offers WHERE id=$1::uuid AND professional_id=$2::uuid AND organization_id IS NULL FOR SHARE",[cmd.offerId,cmd.profileId]);
 if(offer.rows.length!==1)throw new NotFoundException('Offer unavailable');
 const row=offer.rows[0];
 if(row.status!==(cmd.action==='publish'?'DRAFT':'PAUSED')||row.revision!==cmd.revision)throw new ConflictException('Offer state or revision conflict');
 if(row.title.trim().length<3||row.delivery_mode!=='online'||row.location_id!==null||row.city_id!==null||row.contacts_empty!==true)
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
 // No activation yet: cross-command lock ordering remains a release gate.
 return {id:cmd.offerId,revision:cmd.revision,ready:false as const,reason:'lock_review_required' as const};
}
