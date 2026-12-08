import {
 ConflictException,Inject,Injectable,NotFoundException,UnauthorizedException,
} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {DatabasePool} from '../../platform/database/database.pool.js';
import {requireSecret} from '../guest-requests/guest-request.security.js';
import {resolvePlatformAdminSession} from './admin-session-resolver.js';
import {canPerformAdminOperation,type VerifiedAdminPrincipal} from './admin-authorization.policy.js';
import {extractAdminBearerToken} from './admin-bearer-proof.js';
import {hashAdminSessionToken} from './admin-session-token.js';

/**
 * Platform-wide moderation queue grant. Staff holding it may see open cases
 * that nobody has taken yet (read) and take one (decide). Taking a case
 * issues the ordinary per-resource grant, so every decision endpoint keeps
 * its exact-scope check. Issued by `npm run admin:staff -- add`.
 */
export const MODERATION_QUEUE_SCOPE='moderation-queue:00000000-0000-4000-8000-000000000000';
/** Keep well below the session resolver's 100-grant ceiling. */
export const MAX_OPEN_CASE_GRANTS=60;

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const KINDS=new Set(['professional','organization','offer','review','affiliation']);
const STATES=new Set(['triage','in_review','decision','appeal']);
const DENIED='Authentication required';

type QueueRow={id:string;subject_kind:string;state:string;created_at:Date;assignee:string};
export type ModerationQueueItem=Readonly<{
 id:string;subjectKind:string;state:string;createdAt:string;assignee:'me'|'other'|'none';
}>;

export function validateQueueRows(rows:readonly QueueRow[]):ModerationQueueItem[]{
 if(!Array.isArray(rows)||rows.length>100)throw new UnauthorizedException(DENIED);
 return rows.map(row=>{
  if(!row||typeof row.id!=='string'||!UUID.test(row.id)||!KINDS.has(row.subject_kind)||
     !STATES.has(row.state)||!(row.created_at instanceof Date)||
     !Number.isFinite(row.created_at.getTime())||!['me','other','none'].includes(row.assignee))
   throw new UnauthorizedException(DENIED);
  return {id:row.id,subjectKind:row.subject_kind,state:row.state,
   createdAt:row.created_at.toISOString(),assignee:row.assignee as ModerationQueueItem['assignee']};
 });
}

@Injectable()
export class PlatformModerationQueueService{
 constructor(@Inject(DatabasePool) private readonly db:DatabasePool){}

 private async withPrincipal<T>(authorization:unknown,
  run:(client:PoolClient,principal:VerifiedAdminPrincipal,staffId:string)=>Promise<T>):Promise<T>{
  if(process.env.SERVICES_ENABLE_PLATFORM_MODERATION_HTTP!=='enabled')
   throw new UnauthorizedException(DENIED);
  const token=extractAdminBearerToken(authorization);
  if(token===null)throw new UnauthorizedException(DENIED);
  let pepper:Buffer;
  try{pepper=requireSecret(process.env.PLATFORM_ADMIN_SESSION_HMAC_KEY);}
  catch{throw new UnauthorizedException(DENIED);}
  try{
   return await this.db.transaction(async client=>{
    const now=Date.now();
    const principal=await resolvePlatformAdminSession(client,token,pepper,now);
    if(!principal)throw new UnauthorizedException(DENIED);
    const staff=await client.query<{id:string}>(`
     SELECT staff.id::text FROM platform_admin_sessions session
     JOIN platform_admin_staff staff ON staff.id=session.staff_id
     WHERE session.token_hash=$1 AND session.revoked_at IS NULL AND staff.disabled_at IS NULL
     FOR SHARE OF staff`,[hashAdminSessionToken(token,pepper)]);
    const staffId=staff?.rows?.[0]?.id;
    if(typeof staffId!=='string'||!UUID.test(staffId)||staff.rows.length!==1)
     throw new UnauthorizedException(DENIED);
    return run(client,principal,staffId);
   });
  }catch(error){
   if(error instanceof UnauthorizedException||error instanceof NotFoundException||
      error instanceof ConflictException)throw error;
   throw new UnauthorizedException(DENIED);
  }
 }

 /** Open cases, oldest first, with who (if anyone) has taken each one. */
 async queue(authorization:unknown):Promise<{items:ModerationQueueItem[]}>{
  return this.withPrincipal(authorization,async(client,principal,staffId)=>{
   if(!canPerformAdminOperation(principal,'moderation.read',MODERATION_QUEUE_SCOPE))
    throw new UnauthorizedException(DENIED);
   const result=await client.query<QueueRow>(`
    SELECT c.id::text,c.subject_kind,c.state,c.created_at,
     CASE
      WHEN EXISTS (SELECT 1 FROM platform_admin_grants g
        WHERE g.scope=c.resource_scope AND g.staff_id=$1::uuid) THEN 'me'
      WHEN EXISTS (SELECT 1 FROM platform_admin_grants g
        JOIN platform_admin_staff s ON s.id=g.staff_id
        WHERE g.scope=c.resource_scope AND s.disabled_at IS NULL
          AND s.role IN ('owner','admin','operator')) THEN 'other'
      ELSE 'none' END AS assignee
    FROM platform_moderation_cases c
    WHERE c.state IN ('triage','in_review','decision','appeal')
    ORDER BY c.created_at ASC,c.id ASC
    LIMIT 100`,[staffId]);
   if(!result||!Array.isArray(result.rows))throw new UnauthorizedException(DENIED);
   return {items:validateQueueRows(result.rows)};
  });
 }

 /**
  * Take an open case: grants the caller the case's resource scope. A case
  * someone else already holds is not taken over (409); an owner/admin can
  * still reassign by provisioning grants out of band.
  */
 async claim(authorization:unknown,caseId:unknown):Promise<{id:string;assignee:'me'}>{
  if(typeof caseId!=='string'||!UUID.test(caseId))throw new NotFoundException('Case not found');
  return this.withPrincipal(authorization,async(client,principal,staffId)=>{
   if(principal.role==='auditor'||
      !canPerformAdminOperation(principal,'moderation.decide',MODERATION_QUEUE_SCOPE))
    throw new UnauthorizedException(DENIED);
   const found=await client.query<{resource_scope:string}>(`
    SELECT resource_scope FROM platform_moderation_cases
    WHERE id=$1::uuid AND state IN ('triage','in_review','decision','appeal')
    FOR UPDATE`,[caseId]);
   const scope=found?.rows?.[0]?.resource_scope;
   if(typeof scope!=='string')throw new NotFoundException('Case not found');
   // Serialize claims per resource so two moderators cannot both take it.
   await client.query('SELECT pg_advisory_xact_lock(hashtext($1::text),hashtext($2::text))',
    ['moderation-claim:v1',scope]);
   const holders=await client.query<{staff_id:string}>(`
    SELECT g.staff_id::text FROM platform_admin_grants g
    JOIN platform_admin_staff s ON s.id=g.staff_id
    WHERE g.scope=$1 AND s.disabled_at IS NULL AND s.role IN ('owner','admin','operator')`,[scope]);
   const ids=(holders?.rows??[]).map(row=>row.staff_id);
   if(ids.includes(staffId))return {id:caseId,assignee:'me' as const};
   if(ids.length>0)throw new ConflictException('Case already assigned');
   // Drop the caller's grants whose every case is closed, so finished work
   // never pushes the session past its grant ceiling.
   await client.query(`
    DELETE FROM platform_admin_grants g
    WHERE g.staff_id=$1::uuid AND g.scope<>$2
      AND EXISTS (SELECT 1 FROM platform_moderation_cases c WHERE c.resource_scope=g.scope)
      AND NOT EXISTS (SELECT 1 FROM platform_moderation_cases c
        WHERE c.resource_scope=g.scope AND c.state<>'closed')`,[staffId,MODERATION_QUEUE_SCOPE]);
   const count=await client.query<{count:string}>(
    'SELECT count(*)::text AS count FROM platform_admin_grants WHERE staff_id=$1::uuid',[staffId]);
   if(Number(count?.rows?.[0]?.count??'0')>=MAX_OPEN_CASE_GRANTS)
    throw new ConflictException('Too many open cases taken; finish some first');
   await client.query(`
    INSERT INTO platform_admin_grants(id,staff_id,scope)
    VALUES (gen_random_uuid(),$1::uuid,$2) ON CONFLICT (staff_id,scope) DO NOTHING`,[staffId,scope]);
   return {id:caseId,assignee:'me' as const};
  });
 }
}
