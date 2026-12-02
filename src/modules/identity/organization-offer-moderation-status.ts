import {BadRequestException,NotFoundException} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {lockOrganizationOfferAuthority} from './account-organization-offers.js';
import type {OfferModerationStatus} from './offer-moderation-status.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export async function readOwnOrganizationOfferModerationStatus(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,organizationId:unknown,offerId:unknown):Promise<OfferModerationStatus>{
 if(typeof organizationId!=='string'||!UUID.test(organizationId)||typeof offerId!=='string'||!UUID.test(offerId))throw new BadRequestException('Invalid offer');
 const authority=await lockOrganizationOfferAuthority(db,organizationId,token,pepper);
 const result=await db.query<OfferModerationStatus>(`
 SELECT o.id::text AS offer_id,o.revision AS offer_revision,
 CASE
 WHEN EXISTS(SELECT 1 FROM professional_offer_moderation_decisions d WHERE d.offer_id=o.id AND d.offer_revision=o.revision AND d.decision='REJECT') THEN 'rejected'
 WHEN EXISTS(SELECT 1 FROM platform_moderation_cases c WHERE c.resource_scope='offer:'||o.id::text AND c.subject_kind='offer' AND c.state<>'closed' AND NOT EXISTS(SELECT 1 FROM professional_offer_moderation_submissions s WHERE s.case_id=c.id AND s.offer_id=o.id AND s.offer_revision=o.revision)) THEN 'stale_pending'
 WHEN EXISTS(SELECT 1 FROM professional_offer_moderation_submissions s JOIN platform_moderation_cases c ON c.id=s.case_id WHERE s.offer_id=o.id AND s.offer_revision=o.revision AND c.subject_kind='offer' AND c.resource_scope='offer:'||o.id::text AND c.state<>'closed') THEN 'pending'
 WHEN EXISTS(SELECT 1 FROM professional_offer_moderation_decisions d JOIN platform_moderation_cases c ON c.id=d.case_id JOIN professional_offer_moderation_submissions s ON s.case_id=d.case_id AND s.offer_id=d.offer_id AND s.offer_revision=d.offer_revision JOIN professional_offer_review_transitions t ON t.case_id=d.case_id AND t.offer_id=d.offer_id AND t.offer_revision=d.offer_revision AND t.to_state='decision' WHERE d.offer_id=o.id AND d.offer_revision=o.revision AND d.decision='APPROVE' AND c.subject_kind='offer' AND c.resource_scope='offer:'||o.id::text AND c.state='closed') THEN 'approved'
 WHEN EXISTS(SELECT 1 FROM professional_offer_moderation_submissions s WHERE s.offer_id=o.id AND s.offer_revision=o.revision) THEN 'closed_without_decision'
 ELSE 'not_submitted' END AS state
 FROM service_offers o
 WHERE o.organization_id=$1::uuid AND o.id=$2::uuid AND o.professional_id IS NULL
 `,[authority.organizationId,offerId.toLowerCase()]);
 if(result.rows.length!==1)throw new NotFoundException('Offer unavailable');
 return result.rows[0];
}
