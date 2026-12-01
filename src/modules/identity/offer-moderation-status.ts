import {BadRequestException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {readAccountMe} from './account-me.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type OfferModerationStatus={offer_id:string;offer_revision:number;state:'not_submitted'|'pending'|'approved'|'rejected'|'closed_without_decision'|'stale_pending'};

/** Owner-only current revision projection. No staff identity or internal evidence. */
export async function readOwnOfferModerationStatus(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,profileId:unknown,offerId:unknown):Promise<OfferModerationStatus>{
 if(typeof profileId!=='string'||!UUID.test(profileId)||typeof offerId!=='string'||!UUID.test(offerId))throw new BadRequestException('Invalid offer');
 const actor=await readAccountMe(db,token,pepper);
 if(!actor)throw new UnauthorizedException('Authentication required');
 const result=await db.query<OfferModerationStatus>(`
 SELECT o.id::text AS offer_id,o.revision AS offer_revision,
 CASE
 WHEN EXISTS(SELECT 1 FROM professional_offer_moderation_decisions d WHERE d.offer_id=o.id AND d.offer_revision=o.revision AND d.decision='REJECT') THEN 'rejected'
 WHEN EXISTS(SELECT 1 FROM platform_moderation_cases c WHERE c.resource_scope='offer:'||o.id::text AND c.subject_kind='offer' AND c.state<>'closed' AND NOT EXISTS(SELECT 1 FROM professional_offer_moderation_submissions s WHERE s.case_id=c.id AND s.offer_id=o.id AND s.offer_revision=o.revision)) THEN 'stale_pending'
 WHEN EXISTS(SELECT 1 FROM professional_offer_moderation_submissions s JOIN platform_moderation_cases c ON c.id=s.case_id WHERE s.offer_id=o.id AND s.offer_revision=o.revision AND c.subject_kind='offer' AND c.resource_scope='offer:'||o.id::text AND c.state<>'closed') THEN 'pending'
 WHEN EXISTS(SELECT 1 FROM professional_offer_moderation_decisions d JOIN platform_moderation_cases c ON c.id=d.case_id WHERE d.offer_id=o.id AND d.offer_revision=o.revision AND d.decision='APPROVE' AND c.subject_kind='offer' AND c.resource_scope='offer:'||o.id::text AND c.state='closed') THEN 'approved'
 WHEN EXISTS(SELECT 1 FROM professional_offer_moderation_submissions s WHERE s.offer_id=o.id AND s.offer_revision=o.revision) THEN 'closed_without_decision'
 ELSE 'not_submitted' END AS state
 FROM service_offers o JOIN professional_profiles p ON p.id=o.professional_id
 WHERE p.id=$1::uuid AND p.person_id=$2::uuid AND o.id=$3::uuid AND o.organization_id IS NULL
 `,[profileId.toLowerCase(),actor.person_id,offerId.toLowerCase()]);
 if(result.rows.length!==1)throw new NotFoundException('Offer unavailable');
 return result.rows[0];
}
