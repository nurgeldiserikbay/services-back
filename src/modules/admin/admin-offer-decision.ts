import {BadRequestException,ConflictException,UnauthorizedException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {resolvePlatformAdminSession} from './admin-session-resolver.js';
import {canPerformAdminOperation} from './admin-authorization.policy.js';
import {hashAdminSessionToken} from './admin-session-token.js';

type Db=Pick<PoolClient,'query'>;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Decision='APPROVE'|'REJECT';
type Command={caseId:string;offerId:string;offerRevision:number;decision:Decision};
export type DecisionReceipt={case_id:string;offer_id:string;offer_revision:number;decision:Decision};

/** Exact offer revision; profile moderation is not offer approval. */
export function parseOfferDecision(caseId:unknown,body:unknown):Command{
 if(typeof caseId!=='string'||!UUID.test(caseId)||!body||typeof body!=='object'||Object.getPrototypeOf(body)!==Object.prototype)throw new BadRequestException('Invalid decision');
 const fields=Object.getOwnPropertyDescriptors(body);
 if(Reflect.ownKeys(body).some(k=>typeof k!=='string')||Object.keys(fields).sort().join(',')!=='decision,offer_id,offer_revision'||Object.values(fields).some(d=>!d.enumerable||!Object.hasOwn(d,'value')))throw new BadRequestException('Invalid decision');
 const id=fields.offer_id.value,revision=fields.offer_revision.value,decision=fields.decision.value;
 if(typeof id!=='string'||!UUID.test(id)||typeof revision!=='number'||!Number.isSafeInteger(revision)||revision<1||revision>=2147483647||(decision!=='APPROVE'&&decision!=='REJECT'))throw new BadRequestException('Invalid decision');
 return {caseId:caseId.toLowerCase(),offerId:id.toLowerCase(),offerRevision:revision,decision};
}

/**
 * Caller must provide a real transaction. Exact scope grant and fresh MFA are
 * rechecked under PostgreSQL row locks before a decision case is closed.
 * This NEVER changes the publication flag or auto-publishes an offer.
 */
export async function decideOfferModerationCase(
 db:Db,bearer:unknown,pepper:Buffer,caseId:unknown,body:unknown,
):Promise<DecisionReceipt>{
 const cmd=parseOfferDecision(caseId,body);
 const scope='offer:'+cmd.offerId;
 const now=Date.now();
 const principal=await resolvePlatformAdminSession(db,bearer,pepper,now);
 if(!principal||!canPerformAdminOperation(principal,'moderation.decide',scope,now))
  throw new UnauthorizedException('Authentication required');
 const tokenHash=hashAdminSessionToken(bearer,pepper);
 // Current authority is locked so revocation/grant removal cannot race the
 // write between authorization and decision. The per-scope grant is required
 // even for owner/admin; auditor is never allowed to decide.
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
 // Lock offer before case, matching the database trigger.
 const offer=await db.query<{revision:number;status:string}>(
  'SELECT revision,status::text FROM service_offers WHERE id=$1::uuid AND ((professional_id IS NOT NULL AND organization_id IS NULL) OR (professional_id IS NULL AND organization_id IS NOT NULL AND $2::boolean)) FOR SHARE',[cmd.offerId,process.env.SERVICES_ENABLE_CORPORATE_OFFER_MODERATION==='enabled']);
 if(offer.rows.length!==1||offer.rows[0].revision!==cmd.offerRevision||!['DRAFT','PAUSED'].includes(offer.rows[0].status))
  throw new ConflictException('Offer revision conflict');
 const moderation=await db.query<{resource_scope:string;subject_kind:string;state:string}>(
  'SELECT resource_scope,subject_kind,state FROM platform_moderation_cases WHERE id=$1::uuid FOR UPDATE',[cmd.caseId]);
 const row=moderation.rows[0];
 if(moderation.rows.length!==1||row.resource_scope!==scope||row.subject_kind!=='offer')throw new ConflictException('Moderation case unavailable');
 const receipt:DecisionReceipt={case_id:cmd.caseId,offer_id:cmd.offerId,offer_revision:cmd.offerRevision,decision:cmd.decision};
 if(row.state==='closed'){
  const prior=await db.query<{decision:string;offer_revision:number;actor_staff_id:string;offer_id:string}>(
   'SELECT decision,offer_revision,actor_staff_id::text,offer_id::text FROM professional_offer_moderation_decisions WHERE case_id=$1::uuid',[cmd.caseId]);
  if(prior.rows.length===1&&prior.rows[0].decision===cmd.decision&&prior.rows[0].offer_revision===cmd.offerRevision&&prior.rows[0].offer_id===cmd.offerId&&prior.rows[0].actor_staff_id===staffId)return receipt;
  throw new ConflictException('Moderation case already decided');
 }
 if(row.state!=='decision')throw new ConflictException('Moderation case is not ready for decision');
 // New decisions must refer to immutable owner intake, not a manually supplied
 // current revision of an older case. Preserve exact historical receipt replay.
 const submission=await db.query<{offer_id:string;offer_revision:number}>(
  'SELECT offer_id::text,offer_revision FROM professional_offer_moderation_submissions WHERE case_id=$1::uuid FOR SHARE',[cmd.caseId]);
 if(submission.rows.length!==1||submission.rows[0]?.offer_id!==cmd.offerId||submission.rows[0]?.offer_revision!==cmd.offerRevision)
  throw new ConflictException('Moderation submission revision conflict');

 const result=await db.query("UPDATE platform_moderation_cases SET state='closed' WHERE id=$1::uuid AND state='decision'",[cmd.caseId]);
 if(result.rowCount!==1)throw new ConflictException('Moderation case state conflict');
 await db.query('INSERT INTO professional_offer_moderation_decisions(id,case_id,offer_id,offer_revision,actor_staff_id,decision) VALUES($1::uuid,$2::uuid,$3::uuid,$4,$5::uuid,$6)',[randomUUID(),cmd.caseId,cmd.offerId,cmd.offerRevision,staffId,cmd.decision]);
 return receipt;
}

export type OfferReviewTransitionReceipt={case_id:string;offer_id:string;offer_revision:number;state:'in_review'|'decision'};
/** Sequential review transitions only; final approval/rejection is a separate operation. */
export async function advanceOfferModerationCase(db:Db,bearer:unknown,pepper:Buffer,caseId:unknown,body:unknown):Promise<OfferReviewTransitionReceipt>{
 if(!body||typeof body!=='object'||Object.getPrototypeOf(body)!==Object.prototype)throw new BadRequestException('Invalid transition');
 const fields=Object.getOwnPropertyDescriptors(body);
 if(Reflect.ownKeys(body).some(k=>typeof k!=='string')||Object.keys(fields).sort().join(',')!=='offer_id,offer_revision,state'||Object.values(fields).some(d=>!d.enumerable||!Object.hasOwn(d,'value')))throw new BadRequestException('Invalid transition');
 const target=fields.state.value;
 if(target!=='in_review'&&target!=='decision')throw new BadRequestException('Invalid transition');
 const cmd=parseOfferDecision(caseId,{offer_id:fields.offer_id.value,offer_revision:fields.offer_revision.value,decision:'REJECT'});
 const scope='offer:'+cmd.offerId;
 const now=Date.now();
 const principal=await resolvePlatformAdminSession(db,bearer,pepper,now);
 if(!principal||!canPerformAdminOperation(principal,'moderation.decide',scope,now))
  throw new UnauthorizedException('Authentication required');
 const tokenHash=hashAdminSessionToken(bearer,pepper);
 // Current authority is locked so revocation/grant removal cannot race the
 // write between authorization and decision. The per-scope grant is required
 // even for owner/admin; auditor is never allowed to decide.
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
 // Lock offer before case, matching the database trigger.
 const offer=await db.query<{revision:number;status:string}>(
  'SELECT revision,status::text FROM service_offers WHERE id=$1::uuid AND ((professional_id IS NOT NULL AND organization_id IS NULL) OR (professional_id IS NULL AND organization_id IS NOT NULL AND $2::boolean)) FOR SHARE',[cmd.offerId,process.env.SERVICES_ENABLE_CORPORATE_OFFER_MODERATION==='enabled']);
 if(offer.rows.length!==1||offer.rows[0].revision!==cmd.offerRevision||!['DRAFT','PAUSED'].includes(offer.rows[0].status))
  throw new ConflictException('Offer revision conflict');
 const moderation=await db.query<{resource_scope:string;subject_kind:string;state:string}>(
  'SELECT resource_scope,subject_kind,state FROM platform_moderation_cases WHERE id=$1::uuid FOR UPDATE',[cmd.caseId]);
 const row=moderation.rows[0];
 if(moderation.rows.length!==1||row.resource_scope!==scope||row.subject_kind!=='offer')throw new ConflictException('Moderation case unavailable');

 const submission=await db.query<{offer_id:string;offer_revision:number}>('SELECT offer_id::text,offer_revision FROM professional_offer_moderation_submissions WHERE case_id=$1::uuid FOR SHARE',[cmd.caseId]);
 if(submission.rows.length!==1||submission.rows[0]?.offer_id!==cmd.offerId||submission.rows[0]?.offer_revision!==cmd.offerRevision)throw new ConflictException('Moderation submission revision conflict');
 const receipt:OfferReviewTransitionReceipt={case_id:cmd.caseId,offer_id:cmd.offerId,offer_revision:cmd.offerRevision,state:target};
 const expected=target==='in_review'?'triage':'in_review';
 if(row.state===target){
  const prior=await db.query('SELECT 1 FROM professional_offer_review_transitions WHERE case_id=$1::uuid AND offer_id=$2::uuid AND offer_revision=$3 AND to_state=$4 AND actor_staff_id=$5::uuid',[cmd.caseId,cmd.offerId,cmd.offerRevision,target,staffId]);
  if(prior.rows.length===1)return receipt;
  throw new ConflictException('Moderation transition evidence unavailable');
 }
 if(row.state!==expected)throw new ConflictException('Moderation case state conflict');
 const result=await db.query('UPDATE platform_moderation_cases SET state=$2 WHERE id=$1::uuid AND state=$3',[cmd.caseId,target,expected]);
 if(result.rowCount!==1)throw new ConflictException('Moderation case state conflict');
 await db.query('INSERT INTO professional_offer_review_transitions(case_id,offer_id,offer_revision,actor_staff_id,from_state,to_state) VALUES($1::uuid,$2::uuid,$3,$4::uuid,$5,$6)',[cmd.caseId,cmd.offerId,cmd.offerRevision,staffId,expected,target]);
 return receipt;
}
