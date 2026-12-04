import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {REVIEW_HIDE_REASONS} from '../admin/review-moderation-policy.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export class ReviewReportRejected extends Error{
 constructor(readonly reason:'invalid_input'|'not_found'|'conflict'){super(reason);}
}
export type ReviewReportReceipt=Readonly<{id:string;status:'submitted'}>;

/** Caller must resolve a live account session and supply a transaction.
 * Reports do not mutate review status or rating. No free-text or reporter ID accepted. */
export async function submitReviewReport(db:Pick<PoolClient,'query'>,personId:string,reviewId:string,input:unknown):Promise<ReviewReportReceipt>{
 if(typeof personId!=='string'||!UUID.test(personId)||typeof reviewId!=='string'||!UUID.test(reviewId))
  throw new ReviewReportRejected('not_found');
 if(!input||typeof input!=='object'||Object.getPrototypeOf(input)!==Object.prototype||Reflect.ownKeys(input).length!==1)
  throw new ReviewReportRejected('invalid_input');
 const field=Object.getOwnPropertyDescriptor(input,'reason_code');
 if(!field?.enumerable||!Object.hasOwn(field,'value')||!REVIEW_HIDE_REASONS.some(code=>code===field.value))
  throw new ReviewReportRejected('invalid_input');
 const eligible=await db.query(`
  SELECT review.id FROM reviews review
  JOIN service_experiences e ON e.id=review.experience_id
  JOIN service_requests q ON q.id=e.request_id
  WHERE review.id=$1::uuid AND review.status='PUBLISHED'
   AND review.verified_experience_snapshot=true
   AND e.status='CONFIRMED' AND e.confirmed_at IS NOT NULL
   AND q.status='COMPLETED' AND q.customer_person_id=e.customer_id
   AND (review.author_person_id=e.customer_id OR
    (review.author_person_id IS NULL AND review.anonymized_at IS NOT NULL))
   AND ((review.professional_id=q.seller_professional_id AND EXISTS(
     SELECT 1 FROM professional_profiles p WHERE p.id=review.professional_id
      AND p.status='PUBLISHED' AND p.published_version IS NOT NULL))
    OR (review.organization_id=q.seller_organization_id AND EXISTS(
     SELECT 1 FROM organizations o WHERE o.id=review.organization_id AND o.status='ACTIVE')))
  FOR SHARE OF review,e,q
 `,[reviewId]);
 if(eligible.rows.length!==1)throw new ReviewReportRejected('not_found');
 const id=randomUUID();
 const result=await db.query<{id:string}>(`
  INSERT INTO review_reports(id,review_id,reporter_person_id,reason_code)
  VALUES($1::uuid,$2::uuid,$3::uuid,$4)
  ON CONFLICT (review_id,reporter_person_id) DO NOTHING RETURNING id::text
 `,[id,reviewId,personId,field.value]);
 if(result.rows.length!==1||result.rows[0]?.id!==id)throw new ReviewReportRejected('conflict');
 return {id,status:'submitted'};
}
