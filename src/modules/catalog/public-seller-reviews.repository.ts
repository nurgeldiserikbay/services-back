import type {PoolClient} from 'pg';
import {NotFoundException} from '@nestjs/common';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type PublicSellerReview=Readonly<{id:string;rating:number;comment:string|null;created_at:string}>;
type Row={count:string;average:string|null;id:string|null;rating:number|null;comment:string|null;created_at:Date|null};

/** Bounded public projection. Visibility and review eligibility are checked
 * in one statement. Never expose customer, request or experience identifiers. */
export async function readPublicSellerReviewSummary(
 db:Pick<PoolClient,'query'>,kind:unknown,targetId:unknown,
):Promise<{items:PublicSellerReview[];rating:{count:number;average:number|null}}>{
 if((kind!=='professional'&&kind!=='organization')||
    typeof targetId!=='string'||!UUID.test(targetId))
  throw new NotFoundException('Public seller not found');
 const professional=kind==='professional';
 const column=professional?'professional_id':'organization_id';
 const table=professional?'professional_profiles':'organizations';
 const visibility=professional?"status='PUBLISHED' AND published_version IS NOT NULL":"status='ACTIVE'";
 const result=await db.query<Row>(`
  WITH target AS (
   SELECT id FROM ${table} WHERE id=$1::uuid AND ${visibility}
  ), eligible AS (
   SELECT review.id,review.rating,
    CASE WHEN review.anonymized_at IS NULL THEN review.comment ELSE NULL END AS comment,
    review.created_at
   FROM target JOIN reviews review ON review.${column}=target.id
   JOIN service_experiences experience ON experience.id=review.experience_id
   JOIN service_requests request ON request.id=experience.request_id
   WHERE review.${column}=target.id
    AND review.status='PUBLISHED' AND review.verified_experience_snapshot=true
    AND experience.status='CONFIRMED' AND experience.confirmed_at IS NOT NULL
    AND request.status='COMPLETED'
    AND request.customer_person_id=experience.customer_id
    AND (review.author_person_id=experience.customer_id OR
      (review.author_person_id IS NULL AND review.anonymized_at IS NOT NULL))
    AND review.${column}=request.seller_${column}
  ), aggregate AS (SELECT count(*)::text AS count,round(avg(rating),2)::text AS average FROM eligible)
  SELECT visible.id::text,visible.rating,visible.comment,visible.created_at,aggregate.count,aggregate.average
  FROM target CROSS JOIN aggregate LEFT JOIN LATERAL (
   SELECT * FROM eligible ORDER BY created_at DESC,id DESC LIMIT 20
  ) visible ON true
  ORDER BY visible.created_at DESC,visible.id DESC
 `,[targetId.toLowerCase()]);
 if(result.rows.length===0)throw new NotFoundException('Public seller not found');
 const count=Number(result.rows[0]!.count),average=result.rows[0]!.average===null?null:Number(result.rows[0]!.average);
 if(!/^\d+$/.test(result.rows[0]!.count)||!Number.isSafeInteger(count)||count<0||(count===0?average!==null:average===null||!Number.isFinite(average)||average<1||average>5))throw new Error('public_rating_unavailable');
 const items=result.rows.flatMap(row=>{
  if(row.id===null)return [];
  if(typeof row.id!=='string'||!UUID.test(row.id)||typeof row.rating!=='number'||
   !Number.isInteger(row.rating)||row.rating<1||row.rating>5||
   !(row.created_at instanceof Date)||!Number.isFinite(row.created_at.getTime())||
   (row.comment!==null&&typeof row.comment!=='string'))
   throw new Error('public_reviews_unavailable');
  return [{id:row.id,rating:row.rating,comment:row.comment,created_at:row.created_at.toISOString()}];
 });
 if(items.length!==Math.min(count,20))throw new Error('public_rating_unavailable');
 return {items,rating:{count,average}};
}

export async function readPublicSellerReviews(db:Pick<PoolClient,'query'>,kind:unknown,targetId:unknown):Promise<PublicSellerReview[]>{
 return (await readPublicSellerReviewSummary(db,kind,targetId)).items;
}
