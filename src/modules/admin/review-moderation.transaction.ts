import {BadRequestException,ConflictException,UnauthorizedException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {resolvePlatformAdminSession} from './admin-session-resolver.js';
import {canPerformAdminOperation} from './admin-authorization.policy.js';
import {hashAdminSessionToken} from './admin-session-token.js';
import {parseReviewModerationCommand,authorizeReviewModeration,type ReviewModerationCommand} from './review-moderation-policy.js';

type State=ReviewModerationCommand['expectedState'];
/** Internal transaction primitive only. Caller MUST provide a real transaction.
 * No HTTP wiring until audit migration and authorization integration are verified.
 * Removal is deliberately not enabled in this first slice. */
export async function moderateReview(db:Pick<PoolClient,'query'>,bearer:unknown,pepper:Buffer,id:unknown,body:unknown){
 const cmd=parseReviewModerationCommand(id,body);
 if(process.env.SERVICES_REQUIRE_REVIEW_MODERATION_REASON==='enabled'&&(cmd.action==='HIDE'||cmd.action==='PUBLISH')&&!cmd.reasonCode)throw new BadRequestException('Review moderation reason required');
 const scope='review:'+cmd.reviewId;
 const now=Date.now();
 const principal=await resolvePlatformAdminSession(db,bearer,pepper,now);
 if(!principal||!canPerformAdminOperation(principal,'moderation.decide',scope,now))
  throw new UnauthorizedException('Authentication required');
 const tokenHash=hashAdminSessionToken(bearer,pepper);
 const authority=await db.query<{staff_id:string}>(`
  SELECT staff.id::text AS staff_id
  FROM platform_admin_sessions AS session
  JOIN platform_admin_staff AS staff ON staff.id=session.staff_id
  JOIN users AS account ON account.id=staff.user_id
  JOIN platform_admin_grants AS grant_row ON grant_row.staff_id=staff.id
  JOIN platform_admin_totp_factors AS factor ON factor.staff_id=staff.id
  WHERE session.token_hash=$1 AND staff.user_id=$2::uuid
    AND grant_row.scope=$3 AND staff.role IN ('owner','admin','operator')
    AND staff.disabled_at IS NULL AND account.status='ACTIVE'
    AND factor.activated_at IS NOT NULL AND factor.disabled_at IS NULL
    AND factor.activated_at<=session.mfa_verified_at
    AND session.revoked_at IS NULL
    AND session.expires_at>clock_timestamp()
    AND session.mfa_verified_at<=clock_timestamp()
    AND session.mfa_verified_at>=clock_timestamp()-interval '15 minutes'
  FOR SHARE OF session,staff,account,grant_row,factor`,[tokenHash,principal.userId,scope]);
 if(!authority||authority.rows.length!==1||!authority.rows[0]?.staff_id)
  throw new UnauthorizedException('Authentication required');
 const staffId=authority.rows[0].staff_id;

 if(cmd.action==='REMOVE')throw new ConflictException('Removal requires separate review');
 const result=await db.query<{status:State}>(`SELECT status::text FROM reviews WHERE id=$1::uuid FOR UPDATE`,[cmd.reviewId]);
 if(result.rows.length!==1)throw new ConflictException('Review unavailable');
 const next=authorizeReviewModeration(principal,cmd,result.rows[0].status,now);
 if(next==='PUBLISHED'){
  const eligible=await db.query(`SELECT 1 FROM reviews r
   JOIN service_experiences e ON e.id=r.experience_id
   JOIN service_requests q ON q.id=e.request_id
   WHERE r.id=$1::uuid AND r.verified_experience_snapshot=true
    AND e.status='CONFIRMED' AND e.confirmed_at IS NOT NULL AND q.status='COMPLETED'
    AND q.customer_person_id=e.customer_id AND r.author_person_id=e.customer_id
    AND ((r.professional_id IS NOT NULL AND r.professional_id=q.seller_professional_id)
      OR (r.organization_id IS NOT NULL AND r.organization_id=q.seller_organization_id))
   FOR SHARE OF e,q`,[cmd.reviewId]);
  if(eligible.rows.length!==1)throw new ConflictException('Review is not eligible for publication');
 }
 const changed=await db.query('UPDATE reviews SET status=$2::"ReviewStatus" WHERE id=$1::uuid AND status=$3::"ReviewStatus"',[cmd.reviewId,next,cmd.expectedState]);
 if(changed.rowCount!==1)throw new ConflictException('Review moderation state conflict');
 await db.query('INSERT INTO review_moderation_events(id,review_id,actor_staff_id,from_state,to_state,reason_code) VALUES($1::uuid,$2::uuid,$3::uuid,$4::"ReviewStatus",$5::"ReviewStatus",$6)',[randomUUID(),cmd.reviewId,staffId,cmd.expectedState,next,cmd.reasonCode??null]);
 return {id:cmd.reviewId,status:next};
}
