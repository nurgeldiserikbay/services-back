import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export class CustomerReviewRejected extends Error{
 constructor(readonly reason:'invalid_input'|'not_found'|'conflict'){super(reason);}
}
type Target='professional'|'organization';
type ExperienceRow={id:string;customer_id:string;customer_person_id:string|null;
 status:string;confirmed_at:Date|null;request_status:string;
 seller_professional_id:string|null;seller_organization_id:string|null};
export type CustomerReviewReceipt=Readonly<{id:string;target:Target;status:'submitted'}>;

/** Transaction-only core. Customer identity must come from a live account
 * session. Derive review targets from the immutable request, never the body.
 * First slice: registered customer reviews of the actual contracting seller.
 * Performer/location and guest review policies require separate acceptance.
 */
export async function submitCustomerReview(
 db:Pick<PoolClient,'query'>,customerId:string,requestId:string,input:unknown,
):Promise<CustomerReviewReceipt>{
 if(typeof customerId!=='string'||!UUID.test(customerId)||
    typeof requestId!=='string'||!UUID.test(requestId))
  throw new CustomerReviewRejected('not_found');
 if(!input||typeof input!=='object'||Array.isArray(input)||
    Object.getPrototypeOf(input)!==Object.prototype)
  throw new CustomerReviewRejected('invalid_input');
 const body=input as Record<string,unknown>;
 if(Object.keys(body).some(k=>!['target','rating','comment'].includes(k))||
    !Object.hasOwn(body,'target')||!Object.hasOwn(body,'rating')||
    (body.target!=='professional'&&body.target!=='organization')||
    typeof body.rating!=='number'||!Number.isInteger(body.rating)||
    body.rating<1||body.rating>5||
    (Object.hasOwn(body,'comment')&&(typeof body.comment!=='string'||body.comment.length>3000||
      /[\u0000-\u001f\u007f]/.test(body.comment))))
  throw new CustomerReviewRejected('invalid_input');
 const customer=customerId.toLowerCase(),target=body.target;
 const result=await db.query<ExperienceRow>(`
  SELECT e.id::text,e.customer_id::text,e.status::text,e.confirmed_at,
   r.customer_person_id::text,r.status::text AS request_status,
   r.seller_professional_id::text,r.seller_organization_id::text
  FROM service_requests r JOIN service_experiences e ON e.request_id=r.id
  WHERE r.id=$1::uuid AND r.customer_person_id=$2::uuid AND e.customer_id=$2::uuid
  FOR UPDATE OF r,e
 `,[requestId.toLowerCase(),customer]);
 const row=result.rows[0];
 if(!row||row.customer_id!==customer||row.customer_person_id!==customer)
  throw new CustomerReviewRejected('not_found');
 if(row.status!=='CONFIRMED'||!row.confirmed_at||row.request_status!=='COMPLETED')
  throw new CustomerReviewRejected('conflict');
 const professional=target==='professional'?row.seller_professional_id:null;
 const organization=target==='organization'?row.seller_organization_id:null;
 if(!professional&&!organization)throw new CustomerReviewRejected('conflict');
 const id=randomUUID();
 const inserted=await db.query<{id:string}>(`
  INSERT INTO reviews(id,experience_id,author_person_id,professional_id,organization_id,
   rating,comment,verified_experience_snapshot,status)
  VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,$5::uuid,$6,$7,true,'SUBMITTED')
  ON CONFLICT DO NOTHING RETURNING id::text
 `,[id,row.id,customer,professional,organization,body.rating,
   typeof body.comment==='string'?body.comment.trim()||null:null]);
 if(inserted.rows.length!==1||inserted.rows[0]?.id!==id)
  throw new CustomerReviewRejected('conflict');
 return {id,target,status:'submitted'};
}
