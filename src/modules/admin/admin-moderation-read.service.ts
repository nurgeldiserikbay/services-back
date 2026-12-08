import {Inject,Injectable,UnauthorizedException} from '@nestjs/common';
import {DatabasePool} from '../../platform/database/database.pool.js';
import {requireSecret} from '../guest-requests/guest-request.security.js';
import {resolvePlatformAdminSession} from './admin-session-resolver.js';
import {canPerformAdminOperation} from './admin-authorization.policy.js';
import {extractAdminBearerToken} from './admin-bearer-proof.js';
import {hashAdminSessionToken} from './admin-session-token.js';

type OfferReviewRow={offer_id:string;offer_revision:number;current_revision:number;title:string;price_label:string|null;delivery_mode:string;status:string};
export type OfferReviewDetail=Readonly<OfferReviewRow&{case_id:string;state:'triage'|'in_review'|'decision'}>;
type CaseRow={
 id:string;resource_scope:string;subject_kind:string;state:string;created_at:Date;
};
export type ModerationCaseSummary=Readonly<{
 id:string;subjectKind:'professional'|'organization'|'review'|'affiliation'|'offer';
 state:'triage'|'in_review'|'decision'|'appeal'|'closed';
 createdAt:string;
}>;
const KINDS=new Set(['professional','organization','review','affiliation','offer']);
const STATES=new Set(['triage','in_review','decision','appeal','closed']);
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;


const REPORT_CODES=['PERSONAL_DATA','ABUSE','SPAM','UNVERIFIED_EXPERIENCE','IRRELEVANT_CONTENT'] as const;
export type ReviewReportCount=Readonly<{reasonCode:typeof REPORT_CODES[number];count:number}>;
export function validateReviewReportCounts(value:unknown):ReviewReportCount[]{
 if(!Array.isArray(value)||value.length>REPORT_CODES.length)throw new UnauthorizedException('Authentication required');
 const seen=new Set<string>();
 return value.map(row=>{
  if(!row||typeof row!=='object'||Object.keys(row).sort().join(',')!=='count,reasonCode'||
   !REPORT_CODES.includes(row.reasonCode)||seen.has(row.reasonCode)||!Number.isSafeInteger(row.count)||row.count<1)
   throw new UnauthorizedException('Authentication required');
  seen.add(row.reasonCode);
  return {reasonCode:row.reasonCode,count:row.count};
 });
}
type AdminReviewRow={id:string;status:string;rating:number;comment:string|null;target:string;created_at:Date;role:string;report_counts?:unknown};
export type AdminReviewSummary=Readonly<{id:string;status:string;rating:number;comment:string|null;target:'professional'|'organization';createdAt:string;canModerate:boolean;reportCounts?:ReviewReportCount[]}>;
export function validateAdminReviewRows(rows:readonly AdminReviewRow[],scopes:ReadonlySet<string>):AdminReviewSummary[]{
 if(!Array.isArray(rows)||rows.length>20)throw new UnauthorizedException('Authentication required');
 const seen=new Set<string>();
 return rows.map(row=>{
  if(!row||typeof row.id!=='string'||!UUID.test(row.id)||seen.has(row.id.toLowerCase())||!scopes.has('review:'+row.id)||
   !['SUBMITTED','UNDER_REVIEW','PUBLISHED','HIDDEN'].includes(row.status)||
   !Number.isInteger(row.rating)||row.rating<1||row.rating>5||
   !(row.comment===null||typeof row.comment==='string'&&row.comment.length<=3000)||
   (row.target!=='professional'&&row.target!=='organization')||
   !(row.created_at instanceof Date)||!Number.isFinite(row.created_at.getTime())||
   !['owner','admin','operator','auditor'].includes(row.role))throw new UnauthorizedException('Authentication required');
  seen.add(row.id.toLowerCase());
  return {id:row.id,status:row.status,rating:row.rating,comment:row.comment,target:row.target,
   createdAt:row.created_at.toISOString(),canModerate:row.role!=='auditor'&&row.status!=='HIDDEN',...(row.report_counts===undefined?{}:{reportCounts:validateReviewReportCounts(row.report_counts)})};
 });
}

/** Validate untrusted database rows before returning any moderation data. */
export function validateModerationCaseRows(
 rows:readonly CaseRow[],allowedScopes:ReadonlySet<string>,
):ModerationCaseSummary[]{
 if(!Array.isArray(rows)||rows.length>50)throw new UnauthorizedException('Authentication required');
 const seen=new Set<string>();
 const items:ModerationCaseSummary[]=[];
 for(const row of rows){
  if(!row||typeof row!=='object'||
   typeof row.id!=='string'||!UUID.test(row.id)||seen.has(row.id.toLowerCase())||
   !KINDS.has(row.subject_kind)||!STATES.has(row.state)||
   !(row.created_at instanceof Date)||!Number.isFinite(row.created_at.getTime())||
   typeof row.resource_scope!=='string'||!allowedScopes.has(row.resource_scope))
   throw new UnauthorizedException('Authentication required');
  seen.add(row.id.toLowerCase());
  items.push({id:row.id,subjectKind:row.subject_kind as ModerationCaseSummary['subjectKind'],
   state:row.state as ModerationCaseSummary['state'],createdAt:row.created_at.toISOString()});
 }
 return items;
}

/**
 * Read-only, redacted, server-filtered queue. No client-selected scopes.
 * Every response row must have an exact active DB grant and current MFA.
 */
@Injectable()
export class PlatformModerationReadService{
 constructor(@Inject(DatabasePool) private readonly db:DatabasePool){}
 async offerDetail(authorization:unknown,caseId:unknown):Promise<OfferReviewDetail>{
  if(process.env.SERVICES_ENABLE_PLATFORM_OFFER_MODERATION_DETAIL_HTTP!=='enabled'||typeof caseId!=='string'||!UUID.test(caseId))throw new UnauthorizedException('Authentication required');
  const token=extractAdminBearerToken(authorization);
  if(!token)throw new UnauthorizedException('Authentication required');
  try{
   const pepper=requireSecret(process.env.PLATFORM_ADMIN_SESSION_HMAC_KEY);
   return await this.db.transaction(async client=>{
    const now=Date.now();
    const principal=await resolvePlatformAdminSession(client,token,pepper,now);
    if(!principal)throw new UnauthorizedException('Authentication required');
    const scopes=principal.resourceScopes.filter(scope=>scope.startsWith('offer:')&&canPerformAdminOperation(principal,'moderation.read',scope,now));
    if(!scopes.length)throw new UnauthorizedException('Authentication required');
    const result=await client.query<OfferReviewDetail>(`
     SELECT c.id::text AS case_id,c.state,s.offer_id::text,s.offer_revision,o.revision AS current_revision,o.title,o.price_label,o.delivery_mode,o.status::text
     FROM platform_moderation_cases c
     JOIN professional_offer_moderation_submissions s ON s.case_id=c.id
     JOIN service_offers o ON o.id=s.offer_id
     WHERE c.id=$1::uuid AND c.subject_kind='offer' AND c.resource_scope='offer:'||o.id::text
     AND c.resource_scope=ANY($2::varchar[]) AND c.state IN ('triage','in_review','decision')
     AND ((o.professional_id IS NOT NULL AND o.organization_id IS NULL) OR (o.professional_id IS NULL AND o.organization_id IS NOT NULL AND $5::boolean))
     AND o.revision=s.offer_revision AND o.status IN ('DRAFT','PAUSED')
     AND EXISTS(
      SELECT 1 FROM platform_admin_grants g JOIN platform_admin_staff staff ON staff.id=g.staff_id
      JOIN platform_admin_sessions sess ON sess.staff_id=staff.id
      JOIN users u ON u.id=staff.user_id JOIN platform_admin_totp_factors f ON f.staff_id=staff.id
      WHERE g.scope=c.resource_scope AND staff.user_id=$3::uuid AND sess.token_hash=$4
      AND staff.disabled_at IS NULL AND staff.role IN ('owner','admin','operator','auditor') AND u.status='ACTIVE'
      AND f.activated_at IS NOT NULL AND f.disabled_at IS NULL AND f.activated_at<=sess.mfa_verified_at
      AND sess.revoked_at IS NULL AND sess.expires_at>clock_timestamp()
      AND sess.mfa_verified_at BETWEEN clock_timestamp()-interval '15 minutes' AND clock_timestamp()
     )
    `,[caseId,scopes,principal.userId,hashAdminSessionToken(token,pepper),process.env.SERVICES_ENABLE_CORPORATE_OFFER_MODERATION==='enabled']);
    const row=result.rows[0],completed=Date.now();
    if(result.rows.length!==1||!row||!UUID.test(row.offer_id)||row.case_id!==caseId.toLowerCase()||
     !Number.isSafeInteger(row.offer_revision)||row.offer_revision<1||row.current_revision!==row.offer_revision||
     typeof row.title!=='string'||row.title.length>200||
     !(row.price_label===null||typeof row.price_label==='string'&&row.price_label.length<=160)||
     !['online','at_location','at_customer','hybrid'].includes(row.delivery_mode)||!['DRAFT','PAUSED'].includes(row.status)||!['triage','in_review','decision'].includes(row.state)||
     completed<now||principal.sessionExpiresAt<=completed||completed-principal.mfaVerifiedAt>900000)
     throw new UnauthorizedException('Authentication required');
    return row;
   });
  }catch{throw new UnauthorizedException('Authentication required');}
 }
 async list(authorization:unknown):Promise<{items:ModerationCaseSummary[]}>{
  if(process.env.SERVICES_ENABLE_PLATFORM_MODERATION_HTTP!=='enabled')
   throw new UnauthorizedException('Authentication required');
  const token=extractAdminBearerToken(authorization);
  if(token===null)throw new UnauthorizedException('Authentication required');
  let pepper:Buffer;
  try{pepper=requireSecret(process.env.PLATFORM_ADMIN_SESSION_HMAC_KEY);}
  catch{throw new UnauthorizedException('Authentication required');}
  const now=Date.now();
  try{return await this.db.transaction(async client=>{
   const principal=await resolvePlatformAdminSession(client,token,pepper,now);
   if(!principal)throw new UnauthorizedException('Authentication required');
   // No discoverability for users with no moderation.read grant.
   const scopes=principal.resourceScopes.filter(scope=>
    canPerformAdminOperation(principal,'moderation.read',scope,now));
   if(scopes.length===0)throw new UnauthorizedException('Authentication required');
   // Use a fresh timestamp for the final SQL gate: a session or MFA proof
   // may expire while the preceding authorization query is running.
   const readAt=Date.now();
   if(!Number.isSafeInteger(readAt)||readAt<now||
      principal.sessionExpiresAt<=readAt||
      readAt-principal.mfaVerifiedAt>15*60*1000)
    throw new UnauthorizedException('Authentication required');
   const result=await client.query<CaseRow>(`
     SELECT id::text,resource_scope,subject_kind,state,created_at
     FROM platform_moderation_cases AS moderation
     WHERE moderation.resource_scope=ANY($1::varchar[])
       AND EXISTS (
         SELECT 1
         FROM platform_admin_grants AS current_grant
         JOIN platform_admin_staff AS current_staff
           ON current_staff.id=current_grant.staff_id
         JOIN platform_admin_sessions AS current_session
           ON current_session.staff_id=current_staff.id
         JOIN users AS account_row
           ON account_row.id=current_staff.user_id
         WHERE current_staff.user_id=$2::uuid
           AND current_staff.disabled_at IS NULL
           AND current_staff.role IN ('owner','admin','operator','auditor')
           AND account_row.status='ACTIVE'
           AND EXISTS (
             SELECT 1 FROM platform_admin_totp_factors AS current_factor
             WHERE current_factor.staff_id=current_staff.id
               AND current_factor.activated_at IS NOT NULL
               AND current_factor.activated_at<=current_session.mfa_verified_at
               AND current_factor.disabled_at IS NULL
           )
           AND current_session.token_hash=$3
           AND current_session.revoked_at IS NULL
           AND current_session.expires_at>to_timestamp($4::double precision/1000.0)
           AND current_session.mfa_verified_at<=to_timestamp($4::double precision/1000.0)
           AND current_session.mfa_verified_at>=to_timestamp(($4::double precision-900000)/1000.0)
           AND current_grant.scope=moderation.resource_scope
       )
     ORDER BY moderation.created_at DESC,moderation.id DESC
     LIMIT 50
   `,[scopes,principal.userId,hashAdminSessionToken(token,pepper),readAt]);
   // Fail closed on malformed database-driver replies instead of leaking a TypeError.
   if(!result||!Array.isArray(result.rows))
    throw new UnauthorizedException('Authentication required');
   const items=validateModerationCaseRows(result.rows,new Set(scopes));
   // Do not return a privileged snapshot if the session/MFA window expired
   // while PostgreSQL was executing the final read.
   const completedAt=Date.now();
   if(!Number.isSafeInteger(completedAt)||completedAt<readAt||
      principal.sessionExpiresAt<=completedAt||
      completedAt-principal.mfaVerifiedAt>15*60*1000)
    throw new UnauthorizedException('Authentication required');
   return {items};
  });}catch(error){
   if(error instanceof UnauthorizedException)throw error;
   throw new UnauthorizedException('Authentication required');
  }
 }
 /** Bounded queue of explicitly granted review UUIDs, with no author identifiers. */
 async listReviews(authorization:unknown):Promise<{items:AdminReviewSummary[]}>{
  if(process.env.SERVICES_ENABLE_PLATFORM_REVIEW_QUEUE_HTTP!=='enabled')throw new UnauthorizedException('Authentication required');
  const token=extractAdminBearerToken(authorization);
  if(!token)throw new UnauthorizedException('Authentication required');
  try{
   const pepper=requireSecret(process.env.PLATFORM_ADMIN_SESSION_HMAC_KEY);
   return await this.db.transaction(async client=>{
    const now=Date.now();
    const principal=await resolvePlatformAdminSession(client,token,pepper,now);
    if(!principal)throw new UnauthorizedException('Authentication required');
    const scopes=principal.resourceScopes.filter(scope=>scope.startsWith('review:')&&canPerformAdminOperation(principal,'moderation.read',scope,now));
    if(!scopes.length)throw new UnauthorizedException('Authentication required');
    const includeReports=process.env.SERVICES_ENABLE_PLATFORM_REVIEW_REPORT_SUMMARY==='enabled';
    const result=await client.query<AdminReviewRow>(`
     SELECT r.id::text,r.status::text,r.rating,
      CASE WHEN r.anonymized_at IS NULL THEN r.comment ELSE NULL END AS comment,
      CASE WHEN r.professional_id IS NOT NULL AND r.organization_id IS NULL THEN 'professional'
       WHEN r.organization_id IS NOT NULL AND r.professional_id IS NULL THEN 'organization' END AS target,
      r.created_at,staff.role
      ${includeReports?`, (SELECT COALESCE(jsonb_agg(jsonb_build_object('reasonCode',counts.reason_code,'count',counts.n) ORDER BY counts.reason_code),'[]'::jsonb) FROM (SELECT reason_code,count(*) AS n FROM review_reports WHERE review_id=r.id GROUP BY reason_code) counts) AS report_counts`:''}
     FROM reviews r
     JOIN platform_admin_grants g ON g.scope='review:'||r.id::text
     JOIN platform_admin_staff staff ON staff.id=g.staff_id
     JOIN platform_admin_sessions sess ON sess.staff_id=staff.id
     JOIN users u ON u.id=staff.user_id
     WHERE g.scope=ANY($1::varchar[]) AND staff.user_id=$2::uuid AND sess.token_hash=$3
      AND staff.disabled_at IS NULL AND staff.role IN ('owner','admin','operator','auditor') AND u.status='ACTIVE'
      AND sess.revoked_at IS NULL AND sess.expires_at>clock_timestamp()
      AND sess.mfa_verified_at BETWEEN clock_timestamp()-interval '15 minutes' AND clock_timestamp()
      AND EXISTS(SELECT 1 FROM platform_admin_totp_factors f WHERE f.staff_id=staff.id
       AND f.activated_at IS NOT NULL AND f.disabled_at IS NULL AND f.activated_at<=sess.mfa_verified_at)
      AND r.status IN ('SUBMITTED','UNDER_REVIEW','PUBLISHED','HIDDEN')
     ORDER BY r.created_at DESC,r.id DESC LIMIT 20
    `,[scopes,principal.userId,hashAdminSessionToken(token,pepper)]);
    const completed=Date.now();
    if(completed<now||principal.sessionExpiresAt<=completed||completed-principal.mfaVerifiedAt>900000)
     throw new UnauthorizedException('Authentication required');
    if(includeReports&&result.rows.some(row=>row.report_counts===undefined))throw new UnauthorizedException('Authentication required');
    return {items:validateAdminReviewRows(result.rows,new Set(scopes))};
   });
  }catch{throw new UnauthorizedException('Authentication required');}
 }

}
