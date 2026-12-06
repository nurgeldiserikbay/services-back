import {BadRequestException,ConflictException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {readAccountMe} from './account-me.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Db=Pick<PoolClient,'query'>;
export type ProfileSubmissionReceipt={
  case_id:string;profile_id:string;profile_version:number;state:'decision';
};

function parse(id:unknown,match:unknown,body:unknown):{id:string;version:number}{
  if(typeof id!=='string'||!UUID.test(id)||typeof match!=='string'||
     !/^"[1-9][0-9]{0,9}"$/.test(match)||Number(match.slice(1,-1))>2147483646||
     !body||typeof body!=='object'||Array.isArray(body)||
     Object.getPrototypeOf(body)!==Object.prototype||Reflect.ownKeys(body).length!==0)
    throw new BadRequestException('Invalid moderation request');
  return {id:id.toLowerCase(),version:Number(match.slice(1,-1))};
}

/**
 * Owner submits the current profile version for first-instance moderation.
 *
 * Publication requires an APPROVE decision on a closed `professional` case for
 * the exact profile version (publish-professional-profile.ts). This is the
 * only way such a case is opened for a profile that was never rejected.
 * The case starts in `decision`: professional review has no separate triage
 * step, and the admin decision endpoint accepts only that state.
 *
 * Idempotent: resubmitting the same version returns the open case.
 * Caller owns the transaction.
 */
export async function submitOwnProfileModeration(
  db:Db,token:unknown,pepper:Buffer,id:unknown,match:unknown,body:unknown,
):Promise<ProfileSubmissionReceipt>{
  const cmd=parse(id,match,body);
  const actor=await readAccountMe(db,token,pepper);
  if(!actor)throw new UnauthorizedException('Authentication required');
  const profile=await db.query<{status:string;version:number;title:string|null;about:string|null;published_version:number|null}>(
    `SELECT status::text,version,title,about,published_version
     FROM professional_profiles WHERE id=$1::uuid AND person_id=$2::uuid FOR UPDATE`,
    [cmd.id,actor.person_id]);
  const row=profile.rows[0];
  if(profile.rows.length!==1||!row)throw new NotFoundException('Profile unavailable');
  if(row.version!==cmd.version)throw new ConflictException('Profile version conflict');
  if(!['DRAFT','PUBLISHED'].includes(row.status))
    throw new ConflictException('Profile cannot be submitted from current state');
  // Same completeness rule as publication, so reviewers never see a stub.
  if(!row.title||row.title.trim().length<3||!row.about||row.about.trim().length<20)
    throw new ConflictException('Profile is incomplete');
  if(row.status==='PUBLISHED'&&row.published_version===row.version)
    throw new ConflictException('No unpublished changes');
  const scope='professional:'+cmd.id;
  const open=await db.query<{id:string;state:string;profile_version:number|null}>(`
    SELECT c.id::text,c.state,s.profile_version
    FROM platform_moderation_cases c
    LEFT JOIN professional_profile_moderation_submissions s ON s.case_id=c.id
    WHERE c.resource_scope=$1 AND c.subject_kind='professional' AND c.state<>'closed'
    FOR UPDATE OF c`,[scope]);
  if(open.rows.length){
    const existing=open.rows[0]!;
    if(open.rows.length===1&&existing.profile_version===cmd.version&&existing.state==='decision')
      return {case_id:existing.id,profile_id:cmd.id,profile_version:cmd.version,state:'decision'};
    throw new ConflictException('Existing moderation case must be resolved');
  }
  const decided=await db.query(
    'SELECT 1 FROM professional_moderation_decisions WHERE profile_id=$1::uuid AND profile_version=$2 LIMIT 1',
    [cmd.id,cmd.version]);
  if(decided.rows.length)throw new ConflictException('Profile version already decided; edit before resubmission');
  const caseId=randomUUID();
  await db.query(
    "INSERT INTO platform_moderation_cases(id,resource_scope,subject_kind,state) VALUES($1::uuid,$2,'professional','decision')",
    [caseId,scope]);
  await db.query(
    'INSERT INTO professional_profile_moderation_submissions(case_id,profile_id,profile_version) VALUES($1::uuid,$2::uuid,$3)',
    [caseId,cmd.id,cmd.version]);
  return {case_id:caseId,profile_id:cmd.id,profile_version:cmd.version,state:'decision'};
}
