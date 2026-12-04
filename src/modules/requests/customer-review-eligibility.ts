import type {PoolClient} from 'pg';
import {CustomerReviewRejected} from './submit-customer-review.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type CustomerReviewEligibility=Readonly<{
 target:'professional'|'organization'|null;
 state:'eligible'|'submitted'|'unavailable';
}>;

/** Read-only hint for the authenticated request owner. Submission must still
 * repeat all authorization and duplicate checks inside its own transaction. */
export async function readCustomerReviewEligibility(
 db:Pick<PoolClient,'query'>,customerId:string,requestId:string,
):Promise<CustomerReviewEligibility>{
 if(typeof customerId!=='string'||!UUID.test(customerId)||typeof requestId!=='string'||!UUID.test(requestId))
  throw new CustomerReviewRejected('not_found');
 const result=await db.query<{target:'professional'|'organization'|null;eligible:boolean;submitted:boolean}>(`
  SELECT CASE WHEN r.seller_professional_id IS NOT NULL AND r.seller_organization_id IS NULL THEN 'professional'
   WHEN r.seller_organization_id IS NOT NULL AND r.seller_professional_id IS NULL THEN 'organization'
   ELSE NULL END AS target,
   COALESCE(r.status='COMPLETED' AND e.status='CONFIRMED' AND e.confirmed_at IS NOT NULL
    AND e.customer_id=r.customer_person_id,false) AS eligible,
   EXISTS(SELECT 1 FROM reviews review WHERE review.experience_id=e.id
    AND ((r.seller_professional_id IS NOT NULL AND review.professional_id=r.seller_professional_id)
      OR (r.seller_organization_id IS NOT NULL AND review.organization_id=r.seller_organization_id))) AS submitted
  FROM service_requests r LEFT JOIN service_experiences e ON e.request_id=r.id
  WHERE r.id=$1::uuid AND r.customer_person_id=$2::uuid
 `,[requestId.toLowerCase(),customerId.toLowerCase()]);
 if(result.rows.length!==1)throw new CustomerReviewRejected('not_found');
 const row=result.rows[0]!;
 if(!row.eligible||!row.target)return {target:null,state:'unavailable'};
 return {target:row.target,state:row.submitted?'submitted':'eligible'};
}
