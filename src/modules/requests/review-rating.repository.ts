import type {PoolClient} from 'pg';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type ReviewRating=Readonly<{count:number;average:number|null}>;

/** Separate seller ratings. Submitted, hidden, removed, disputed and
 * unverified reviews do not contribute. No author or comment is returned.
 * Public callers must independently verify target visibility. */
export async function readVerifiedReviewRating(
 db:Pick<PoolClient,'query'>,kind:unknown,targetId:unknown,
):Promise<ReviewRating>{
 if((kind!=='professional'&&kind!=='organization')||
    typeof targetId!=='string'||!UUID.test(targetId))
  throw new Error('invalid_rating_target');
 const column=kind==='professional'?'professional_id':'organization_id';
 const result=await db.query<{count:string;average:string|null}>(`
  SELECT count(*)::text AS count,round(avg(review.rating),2)::text AS average
  FROM reviews review
  JOIN service_experiences experience ON experience.id=review.experience_id
  JOIN service_requests request ON request.id=experience.request_id
  WHERE review.${column}=$1::uuid
   AND review.status='PUBLISHED'
   AND review.verified_experience_snapshot=true
   AND experience.status='CONFIRMED'
   AND experience.confirmed_at IS NOT NULL
   AND request.status='COMPLETED'
   AND request.customer_person_id=experience.customer_id
   AND (review.author_person_id=experience.customer_id OR
        (review.author_person_id IS NULL AND review.anonymized_at IS NOT NULL))
   AND review.${column}=request.seller_${column}
 `,[targetId.toLowerCase()]);
 const row=result.rows[0];
 if(result.rows.length!==1||!row||typeof row.count!=='string'||!/^\d+$/.test(row.count))
  throw new Error('rating_unavailable');
 const count=Number(row.count),average=row.average===null?null:Number(row.average);
 if(!Number.isSafeInteger(count)||count<0||
    (count===0?average!==null:average===null||!Number.isFinite(average)||average<1||average>5))
  throw new Error('rating_unavailable');
 return {count,average};
}
