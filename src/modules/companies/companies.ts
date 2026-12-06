import {BadRequestException,ConflictException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import {createHash,randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {readAccountMe} from '../identity/account-me.js';
import {lockOrganizationOfferAuthority} from '../identity/account-organization-offers.js';

/**
 * Companies (docs/ru/03, ADR-0003, permissions matrix v0.5).
 *
 * - An organization starts as DRAFT with its creator as OWNER and becomes
 *   public only after a moderation decision (openapi: "verification required").
 * - An affiliation is a two-sided relationship: the company invites a
 *   published professional page, the page owner accepts or declines. It never
 *   makes the professional an operator of the company, nor the company an
 *   owner of the page.
 * - The master card inside a company is rendered live from the same profile.
 *   A field is public only if the master allowed it for this company AND the
 *   company selected it AND the field is in the platform registry below.
 */

type Db=Pick<PoolClient,'query'>;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SLUG=/^[a-z0-9](?:[a-z0-9-]{1,158})[a-z0-9]$/;
const CONTROL=/[\u0000-\u001f\u007f]/;

/** Platform registry of profile fields a company card may show. */
export const COMPANY_CARD_FIELDS=['display_name','profession','title','about'] as const;
export type CompanyCardField=typeof COMPANY_CARD_FIELDS[number];
export const RELATION_TYPES=['employee','contractor','renter','partner'] as const;
export type RelationType=typeof RELATION_TYPES[number];

function plainObject(body:unknown,keys:string[],optional:string[]=[]):Record<string,unknown>{
 if(!body||typeof body!=='object'||Array.isArray(body)||Object.getPrototypeOf(body)!==Object.prototype)
  throw new BadRequestException('Invalid request');
 const row=body as Record<string,unknown>;
 const present=Object.keys(row);
 if(keys.some(k=>!present.includes(k))||present.some(k=>!keys.includes(k)&&!optional.includes(k)))
  throw new BadRequestException('Invalid request');
 return row;
}
function uuidParam(value:unknown,what:string):string{
 if(typeof value!=='string'||!UUID.test(value))throw new BadRequestException('Invalid '+what);
 return value.toLowerCase();
}
function revisionMatch(match:unknown):number{
 if(typeof match!=='string')throw new BadRequestException('If-Match required');
 const found=/^"([1-9][0-9]{0,9})"$/.exec(match);
 const value=found?Number(found[1]):NaN;
 if(!Number.isSafeInteger(value)||value>=2147483647)throw new BadRequestException('If-Match required');
 return value;
}
function fieldList(value:unknown):CompanyCardField[]{
 if(!Array.isArray(value)||value.length>COMPANY_CARD_FIELDS.length)throw new BadRequestException('Invalid fields');
 const unique=new Set<string>();
 for(const item of value){
  if(typeof item!=='string'||!(COMPANY_CARD_FIELDS as readonly string[]).includes(item)||unique.has(item))
   throw new BadRequestException('Invalid fields');
  unique.add(item);
 }
 // Canonical registry order keeps revisions and comparisons stable.
 return COMPANY_CARD_FIELDS.filter(f=>unique.has(f));
}
async function actor(db:Db,token:unknown,pepper:Buffer){
 const me=await readAccountMe(db,token,pepper);
 if(!me)throw new UnauthorizedException('Authentication required');
 return me;
}

// ---------------------------------------------------------------------------
// Organization creation and moderation intake

export type CreatedOrganization={id:string;slug:string;name:string;status:'draft'};
const CREATE_ROUTE='/v1/me/organizations';

export function parseCreateOrganization(body:unknown,key:unknown){
 const row=plainObject(body,['name','slug']);
 if(typeof key!=='string'||!UUID.test(key))throw new BadRequestException('Idempotency-Key required');
 if(typeof row.name!=='string'||typeof row.slug!=='string')throw new BadRequestException('Invalid organization');
 const name=row.name.trim(),slug=row.slug.trim().toLowerCase();
 if(name.length<2||name.length>200||CONTROL.test(name)||!SLUG.test(slug)||slug.includes('--'))
  throw new BadRequestException('Invalid organization');
 return {name,slug,key:key.toLowerCase()};
}

/** Creates a DRAFT company owned by the caller's person, with an OWNER membership. */
export async function createOwnOrganization(db:Db,token:unknown,pepper:Buffer,body:unknown,key:unknown):Promise<CreatedOrganization>{
 const command=parseCreateOrganization(body,key);
 const me=await actor(db,token,pepper);
 const scope='org-create:'+me.user_id;
 const keyHash=createHash('sha256').update(command.key).digest('hex');
 const requestHash=createHash('sha256').update(JSON.stringify([command.name,command.slug])).digest('hex');
 const conflict=()=>new ConflictException('Organization creation conflict');
 const ledger=await db.query<{id:string}>(
  "INSERT INTO idempotency_records(id,actor_scope,method,route,key,request_hash,state,expires_at) VALUES($1,$2,'POST',$3,$4,$5,'PROCESSING',clock_timestamp()+interval '1 day') ON CONFLICT(actor_scope,method,route,key) DO NOTHING RETURNING id::text",
  [randomUUID(),scope,CREATE_ROUTE,keyHash,requestHash]);
 if(!ledger.rows[0]){
  const prior=await db.query<{request_hash:string;state:string;response_body:CreatedOrganization|null;live:boolean}>(
   "SELECT request_hash,state,response_body,expires_at>clock_timestamp() AS live FROM idempotency_records WHERE actor_scope=$1 AND method='POST' AND route=$2 AND key=$3 FOR UPDATE",
   [scope,CREATE_ROUTE,keyHash]);
  const row=prior.rows[0];
  if(!row||!row.live||row.request_hash!==requestHash||row.state!=='COMPLETED'||!row.response_body)throw conflict();
  return row.response_body;
 }
 const taken=await db.query('SELECT 1 FROM organizations WHERE slug=$1',[command.slug]);
 if(taken.rows.length)throw new ConflictException('Slug already taken');
 const id=randomUUID();
 await db.query(
  "INSERT INTO organizations(id,owner_person_id,slug,name,status) VALUES($1::uuid,$2::uuid,$3,$4,'DRAFT')",
  [id,me.person_id,command.slug,command.name]);
 await db.query(
  "INSERT INTO organization_members(id,organization_id,user_id,role) VALUES($1::uuid,$2::uuid,$3::uuid,'OWNER')",
  [randomUUID(),id,me.user_id]);
 const receipt:CreatedOrganization={id,slug:command.slug,name:command.name,status:'draft'};
 const done=await db.query(
  "UPDATE idempotency_records SET state='COMPLETED',response_status=201,response_body=$2::jsonb WHERE id=$1::uuid AND state='PROCESSING'",
  [ledger.rows[0].id,JSON.stringify(receipt)]);
 if(done.rowCount!==1)throw conflict();
 return receipt;
}

export type OrganizationSubmissionReceipt={case_id:string;organization_id:string;state:'decision'};

/** Owner/admin sends a DRAFT company for verification. Idempotent while a case is open. */
export async function submitOrganizationModeration(db:Db,token:unknown,pepper:Buffer,organizationId:unknown):Promise<OrganizationSubmissionReceipt>{
 const authority=await lockOrganizationOfferAuthority(db,organizationId,token,pepper,true);
 if(authority.status!=='DRAFT')throw new ConflictException('Organization is not a draft');
 const scope='organization:'+authority.organizationId;
 const open=await db.query<{id:string}>(
  "SELECT c.id::text FROM platform_moderation_cases c JOIN organization_moderation_submissions s ON s.case_id=c.id WHERE s.organization_id=$1::uuid AND c.state<>'closed' ORDER BY s.submitted_at DESC LIMIT 1",
  [authority.organizationId]);
 if(open.rows[0])return {case_id:open.rows[0].id,organization_id:authority.organizationId,state:'decision'};
 const caseId=randomUUID();
 await db.query(
  "INSERT INTO platform_moderation_cases(id,resource_scope,subject_kind,state) VALUES($1::uuid,$2,'organization','decision')",
  [caseId,scope]);
 await db.query(
  'INSERT INTO organization_moderation_submissions(case_id,organization_id) VALUES($1::uuid,$2::uuid)',
  [caseId,authority.organizationId]);
 return {case_id:caseId,organization_id:authority.organizationId,state:'decision'};
}

// ---------------------------------------------------------------------------
// Affiliations, company side

export type InviteReceipt={id:string;status:'pending'};

/** Company invites a published professional page. Never creates an active link by itself. */
export async function inviteProfessional(db:Db,token:unknown,pepper:Buffer,organizationId:unknown,body:unknown):Promise<InviteReceipt>{
 const row=plainObject(body,['professional_profile_id','relation_type']);
 const profileId=uuidParam(row.professional_profile_id,'profile');
 if(typeof row.relation_type!=='string'||!(RELATION_TYPES as readonly string[]).includes(row.relation_type))
  throw new BadRequestException('Invalid relation type');
 const authority=await lockOrganizationOfferAuthority(db,organizationId,token,pepper,true);
 const profile=await db.query<{person_id:string}>(
  "SELECT person_id::text FROM professional_profiles WHERE id=$1::uuid AND status='PUBLISHED' AND published_version IS NOT NULL FOR SHARE",
  [profileId]);
 // Unpublished and nonexistent pages are indistinguishable.
 if(profile.rows.length!==1)throw new NotFoundException('Professional unavailable');
 const existing=await db.query<{id:string;status:string}>(
  "SELECT id::text,status::text FROM affiliations WHERE organization_id=$1::uuid AND professional_id=$2::uuid AND status IN ('INVITED','ACTIVE') FOR UPDATE",
  [authority.organizationId,profileId]);
 if(existing.rows.some(r=>r.status==='ACTIVE'))throw new ConflictException('Already affiliated');
 if(existing.rows[0])return {id:existing.rows[0].id,status:'pending'};
 const id=randomUUID();
 await db.query(
  "INSERT INTO affiliations(id,organization_id,professional_id,status,relation_type,company_approved_at) VALUES($1::uuid,$2::uuid,$3::uuid,'INVITED',$4,clock_timestamp())",
  [id,authority.organizationId,profileId,row.relation_type]);
 return {id,status:'pending'};
}

export type CompanyAffiliation={
 id:string;professional_id:string;professional_title:string|null;status:'pending'|'active'|'declined'|'ended';
 relation_type:RelationType|null;master_allowed_fields:CompanyCardField[];selected_fields:CompanyCardField[];
 corporate_role:string|null;view_revision:number|null;published:boolean;
};
const STATUS_OUT:Record<string,CompanyAffiliation['status']>={INVITED:'pending',ACTIVE:'active',DECLINED:'declined',ENDED:'ended'};

export async function listCompanyAffiliations(db:Db,token:unknown,pepper:Buffer,organizationId:unknown):Promise<{items:CompanyAffiliation[]}>{
 const authority=await lockOrganizationOfferAuthority(db,organizationId,token,pepper);
 const rows=await db.query<{id:string;professional_id:string;title:string|null;status:string;relation_type:RelationType|null;allowed:unknown;selected:unknown;content:unknown;revision:number|null;published_at:string|null}>(`
  SELECT a.id::text,a.professional_id::text,p.published_title AS title,a.status::text,a.relation_type,
   v.master_allowed_fields AS allowed,v.company_selected_fields AS selected,v.company_content AS content,v.revision,v.published_at::text
  FROM affiliations a
  JOIN professional_profiles p ON p.id=a.professional_id
  LEFT JOIN company_professional_views v ON v.affiliation_id=a.id
  WHERE a.organization_id=$1::uuid
  ORDER BY (a.status='ACTIVE') DESC,(a.status='INVITED') DESC,a.id LIMIT 100`,[authority.organizationId]);
 return {items:rows.rows.map(r=>({
  id:r.id,professional_id:r.professional_id,professional_title:r.title,status:STATUS_OUT[r.status],
  relation_type:r.relation_type,master_allowed_fields:storedFields(r.allowed),selected_fields:storedFields(r.selected),
  corporate_role:corporateRole(r.content),view_revision:r.revision,published:r.published_at!==null&&r.status==='ACTIVE',
 }))};
}

function storedFields(value:unknown):CompanyCardField[]{
 return Array.isArray(value)?COMPANY_CARD_FIELDS.filter(f=>value.includes(f)):[];
}
function corporateRole(value:unknown):string|null{
 if(!value||typeof value!=='object'||Array.isArray(value))return null;
 const role=(value as Record<string,unknown>).corporate_role;
 return typeof role==='string'?role:null;
}

/**
 * Company chooses which of the master-allowed fields to show and its own role
 * label, and publishes the card. Requires the view's current revision.
 */
export async function setCompanyProfessionalView(db:Db,token:unknown,pepper:Buffer,organizationId:unknown,profileId:unknown,match:unknown,body:unknown){
 const row=plainObject(body,['selected_fields'],['corporate_role']);
 const selected=fieldList(row.selected_fields);
 let role:string|null=null;
 if(row.corporate_role!==undefined&&row.corporate_role!==null){
  if(typeof row.corporate_role!=='string')throw new BadRequestException('Invalid role');
  role=row.corporate_role.trim();
  if(role.length>160||CONTROL.test(role))throw new BadRequestException('Invalid role');
  if(!role)role=null;
 }
 const revision=revisionMatch(match);
 const profile=uuidParam(profileId,'profile');
 const authority=await lockOrganizationOfferAuthority(db,organizationId,token,pepper,true);
 const view=await db.query<{id:string;revision:number;allowed:unknown;status:string}>(`
  SELECT v.id::text,v.revision,v.master_allowed_fields AS allowed,a.status::text
  FROM company_professional_views v JOIN affiliations a ON a.id=v.affiliation_id
  WHERE v.organization_id=$1::uuid AND v.professional_id=$2::uuid AND a.status='ACTIVE'
  FOR UPDATE OF v`,[authority.organizationId,profile]);
 const current=view.rows[0];
 if(!current)throw new NotFoundException('Affiliation unavailable');
 if(current.revision!==revision)throw new ConflictException('View revision conflict');
 // The company can never widen what the master allowed.
 const allowed=storedFields(current.allowed);
 if(selected.some(f=>!allowed.includes(f)))throw new ConflictException('Field not allowed by the professional');
 const updated=await db.query<{revision:number}>(`
  UPDATE company_professional_views
  SET company_selected_fields=$2::jsonb,company_content=$3::jsonb,revision=revision+1,published_at=clock_timestamp()
  WHERE id=$1::uuid RETURNING revision`,
  [current.id,JSON.stringify(selected),JSON.stringify(role===null?{}:{corporate_role:role})]);
 return {organization_id:authority.organizationId,professional_id:profile,visible_fields:selected,corporate_role:role,revision:updated.rows[0].revision};
}

// ---------------------------------------------------------------------------
// Affiliations, professional side

export type ProfessionalAffiliation={
 id:string;organization_id:string;organization_name:string;professional_id:string;
 status:CompanyAffiliation['status'];relation_type:RelationType|null;allowed_fields:CompanyCardField[];view_revision:number|null;
};

/** Invitations and links for every professional page the caller owns. */
export async function listOwnAffiliations(db:Db,token:unknown,pepper:Buffer):Promise<{items:ProfessionalAffiliation[]}>{
 const me=await actor(db,token,pepper);
 const rows=await db.query<{id:string;organization_id:string;name:string;professional_id:string;status:string;relation_type:RelationType|null;allowed:unknown;revision:number|null}>(`
  SELECT a.id::text,a.organization_id::text,o.name,a.professional_id::text,a.status::text,a.relation_type,
   v.master_allowed_fields AS allowed,v.revision
  FROM affiliations a
  JOIN professional_profiles p ON p.id=a.professional_id
  JOIN organizations o ON o.id=a.organization_id
  LEFT JOIN company_professional_views v ON v.affiliation_id=a.id
  WHERE p.person_id=$1::uuid AND a.status IN ('INVITED','ACTIVE') AND o.status IN ('DRAFT','ACTIVE')
  ORDER BY (a.status='INVITED') DESC,a.id LIMIT 100`,[me.person_id]);
 return {items:rows.rows.map(r=>({
  id:r.id,organization_id:r.organization_id,organization_name:r.name,professional_id:r.professional_id,
  status:STATUS_OUT[r.status],relation_type:r.relation_type,allowed_fields:storedFields(r.allowed),view_revision:r.revision,
 }))};
}

async function lockOwnAffiliation(db:Db,token:unknown,pepper:Buffer,affiliationId:unknown){
 const id=uuidParam(affiliationId,'affiliation');
 const me=await actor(db,token,pepper);
 const row=await db.query<{id:string;status:string;organization_id:string;professional_id:string}>(`
  SELECT a.id::text,a.status::text,a.organization_id::text,a.professional_id::text
  FROM affiliations a JOIN professional_profiles p ON p.id=a.professional_id
  WHERE a.id=$1::uuid AND p.person_id=$2::uuid FOR UPDATE OF a`,[id,me.person_id]);
 // Another person's affiliation is indistinguishable from a missing one.
 if(row.rows.length!==1)throw new NotFoundException('Affiliation unavailable');
 return row.rows[0];
}

export type AffiliationAction='accept'|'decline'|'end';

/**
 * Page owner accepts or declines an invitation, or ends an active link.
 * Accepting creates the company card with nothing allowed yet; the master
 * chooses the fields separately. Ending revokes the card (DB trigger) but
 * keeps the professional page, reviews and history.
 */
export async function respondToAffiliation(db:Db,token:unknown,pepper:Buffer,affiliationId:unknown,action:AffiliationAction){
 const row=await lockOwnAffiliation(db,token,pepper,affiliationId);
 if(action==='accept'){
  if(row.status==='ACTIVE')return {id:row.id,status:'active' as const};
  if(row.status!=='INVITED')throw new ConflictException('Invitation is closed');
  await db.query("UPDATE affiliations SET status='ACTIVE',specialist_approved_at=clock_timestamp() WHERE id=$1::uuid",[row.id]);
  await db.query(`
   INSERT INTO company_professional_views(id,affiliation_id,professional_id,organization_id,master_allowed_fields,company_selected_fields,revision)
   VALUES($1::uuid,$2::uuid,$3::uuid,$4::uuid,'[]'::jsonb,'[]'::jsonb,1)
   ON CONFLICT(affiliation_id) DO NOTHING`,[randomUUID(),row.id,row.professional_id,row.organization_id]);
  return {id:row.id,status:'active' as const};
 }
 if(action==='decline'){
  if(row.status==='DECLINED')return {id:row.id,status:'declined' as const};
  if(row.status!=='INVITED')throw new ConflictException('Invitation is closed');
  await db.query("UPDATE affiliations SET status='DECLINED' WHERE id=$1::uuid",[row.id]);
  return {id:row.id,status:'declined' as const};
 }
 if(row.status==='ENDED')return {id:row.id,status:'ended' as const};
 if(row.status!=='ACTIVE')throw new ConflictException('Affiliation is not active');
 await db.query("UPDATE affiliations SET status='ENDED',ended_at=clock_timestamp() WHERE id=$1::uuid",[row.id]);
 return {id:row.id,status:'ended' as const};
}

/** Company side may also end an active link (permissions matrix: either side). */
export async function endCompanyAffiliation(db:Db,token:unknown,pepper:Buffer,organizationId:unknown,affiliationId:unknown){
 const id=uuidParam(affiliationId,'affiliation');
 const authority=await lockOrganizationOfferAuthority(db,organizationId,token,pepper,true);
 const row=await db.query<{status:string}>(
  'SELECT status::text FROM affiliations WHERE id=$1::uuid AND organization_id=$2::uuid FOR UPDATE',[id,authority.organizationId]);
 if(row.rows.length!==1)throw new NotFoundException('Affiliation unavailable');
 const status=row.rows[0].status;
 if(status==='ENDED'||status==='DECLINED')return {id,status:status==='ENDED'?'ended' as const:'declined' as const};
 // Withdrawing a pending invitation is recorded as declined; an active link ends.
 if(status==='INVITED'){
  await db.query("UPDATE affiliations SET status='DECLINED' WHERE id=$1::uuid",[id]);
  return {id,status:'declined' as const};
 }
 await db.query("UPDATE affiliations SET status='ENDED',ended_at=clock_timestamp() WHERE id=$1::uuid",[id]);
 return {id,status:'ended' as const};
}

/** Master allows (or withdraws) fields for one company. Withdrawal also narrows the company's selection. */
export async function setMasterAllowedFields(db:Db,token:unknown,pepper:Buffer,profileId:unknown,organizationId:unknown,match:unknown,body:unknown){
 const row=plainObject(body,['allowed_fields']);
 const allowed=fieldList(row.allowed_fields);
 const revision=revisionMatch(match);
 const profile=uuidParam(profileId,'profile'),organization=uuidParam(organizationId,'organization');
 const me=await actor(db,token,pepper);
 const view=await db.query<{id:string;revision:number;selected:unknown}>(`
  SELECT v.id::text,v.revision,v.company_selected_fields AS selected
  FROM company_professional_views v
  JOIN affiliations a ON a.id=v.affiliation_id
  JOIN professional_profiles p ON p.id=v.professional_id
  WHERE v.professional_id=$1::uuid AND v.organization_id=$2::uuid AND p.person_id=$3::uuid AND a.status='ACTIVE'
  FOR UPDATE OF v`,[profile,organization,me.person_id]);
 const current=view.rows[0];
 if(!current)throw new NotFoundException('Affiliation unavailable');
 if(current.revision!==revision)throw new ConflictException('View revision conflict');
 const selected=storedFields(current.selected).filter(f=>allowed.includes(f));
 const updated=await db.query<{revision:number}>(`
  UPDATE company_professional_views SET master_allowed_fields=$2::jsonb,company_selected_fields=$3::jsonb,revision=revision+1
  WHERE id=$1::uuid RETURNING revision`,[current.id,JSON.stringify(allowed),JSON.stringify(selected)]);
 return {allowed_fields:allowed,revision:updated.rows[0].revision};
}

// ---------------------------------------------------------------------------
// Public reads

export type PublicCompanyProfessional={
 organization_id:string;professional_id:string;slug:string;corporate_role:string|null;
 display_name?:string;profession?:string;title?:string;about?:string;
};

/**
 * Live projection of every published card of an ACTIVE company. Only the
 * intersection of master permission and company choice leaves the database;
 * the link to the personal page (slug) is always shown so the two contexts
 * stay distinguishable.
 */
export async function readPublicCompanyTeam(db:Db,organizationId:unknown,profileId?:unknown):Promise<PublicCompanyProfessional[]>{
 const organization=uuidParam(organizationId,'organization');
 const profile=profileId===undefined?null:uuidParam(profileId,'profile');
 const rows=await db.query<{professional_id:string;slug:string;allowed:unknown;selected:unknown;content:unknown;display_name:string|null;profession:string|null;title:string|null;about:string|null}>(`
  SELECT p.id::text AS professional_id,p.slug,v.master_allowed_fields AS allowed,v.company_selected_fields AS selected,
   v.company_content AS content,person.display_name,pr.name AS profession,p.published_title AS title,p.published_about AS about
  FROM company_professional_views v
  JOIN affiliations a ON a.id=v.affiliation_id AND a.status='ACTIVE'
   AND a.specialist_approved_at IS NOT NULL AND a.company_approved_at IS NOT NULL
  JOIN organizations o ON o.id=v.organization_id AND o.status='ACTIVE'
  JOIN professional_profiles p ON p.id=v.professional_id AND p.status='PUBLISHED' AND p.published_version IS NOT NULL
  JOIN persons person ON person.id=p.person_id
  JOIN professions pr ON pr.id=p.profession_id
  WHERE v.organization_id=$1::uuid AND v.published_at IS NOT NULL AND ($2::uuid IS NULL OR v.professional_id=$2::uuid)
  ORDER BY p.published_title,p.id LIMIT 100`,[organization,profile]);
 return rows.rows.map(r=>{
  const allowed=storedFields(r.allowed),visible=storedFields(r.selected).filter(f=>allowed.includes(f));
  const values:Record<CompanyCardField,string|null>={display_name:r.display_name,profession:r.profession,title:r.title,about:r.about};
  const card:PublicCompanyProfessional={organization_id:organization,professional_id:r.professional_id,slug:r.slug,corporate_role:corporateRole(r.content)};
  for(const field of visible){const value=values[field];if(value)card[field]=value;}
  return card;
 });
}
