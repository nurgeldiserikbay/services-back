import {ConflictException} from '@nestjs/common';
import {createHash,randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {parseDraftOffer} from './create-professional-offer.js';
import {lockOrganizationOfferAuthority} from './account-organization-offers.js';
import {GUEST_REQUEST_CONTACTS_JSON,requireKnownCity} from './offer-delivery-scope.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROUTE='/v1/me/organizations/:id/offers';
export type OrganizationDraftOfferReceipt={id:string;definition_id:string;organization_id:string;title:string;status:'draft';revision:number};
/** Internal transaction primitive only. No HTTP activation until
 * delivery/contact policy, inventory bounds and DB integration are verified.
 * Online offers, or in-person offers in one city; no public contact methods yet. */
export async function createOrganizationOfferDraft(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,organizationId:unknown,body:unknown,key:unknown):Promise<OrganizationDraftOfferReceipt>{
 const command=parseDraftOffer(organizationId,body,key);
 const authority=await lockOrganizationOfferAuthority(db,organizationId,token,pepper,true);
 const scope='org-offer-create:'+authority.userId;
 const keyHash=createHash('sha256').update(command.key).digest('hex');
 const requestHash=createHash('sha256').update(JSON.stringify(command.deliveryMode==='online'?[command.profileId,command.definitionId,command.title]:[command.profileId,command.definitionId,command.title,command.deliveryMode,command.cityId])).digest('hex');
 const conflict=()=>new ConflictException('Offer creation conflict');
 const ledger=await db.query<{id:string}>(
  "INSERT INTO idempotency_records(id,actor_scope,method,route,key,request_hash,state,expires_at) VALUES($1,$2,'POST',$3,$4,$5,'PROCESSING',clock_timestamp()+interval '1 day') ON CONFLICT(actor_scope,method,route,key) DO NOTHING RETURNING id::text",
  [randomUUID(),scope,ROUTE,keyHash,requestHash]);
 if(!ledger.rows[0]){
  const prior=await db.query<{request_hash:string;state:string;response_status:number;response_body:unknown;live:boolean}>(
   "SELECT request_hash,state,response_status,response_body,expires_at>clock_timestamp() AS live FROM idempotency_records WHERE actor_scope=$1 AND method='POST' AND route=$2 AND key=$3 FOR UPDATE",
   [scope,ROUTE,keyHash]);
  const row=prior.rows[0];
  if(!row||!row.live||row.request_hash!==requestHash||row.state!=='COMPLETED'||row.response_status!==201)throw conflict();
  const saved=row.response_body as Partial<OrganizationDraftOfferReceipt>|null;
  if(!saved||typeof saved.id!=='string'||!UUID.test(saved.id)||saved.organization_id!==command.profileId||saved.definition_id!==command.definitionId||saved.title!==command.title||saved.status!=='draft'||saved.revision!==1)throw conflict();
  const current=await db.query<OrganizationDraftOfferReceipt>(
   "SELECT id::text,definition_id::text,organization_id::text,title,lower(status::text) AS status,revision FROM service_offers WHERE id=$1::uuid AND organization_id=$2::uuid AND professional_id IS NULL AND definition_id=$3::uuid AND status='DRAFT' AND revision=1 AND title=$4 FOR SHARE",
   [saved.id,command.profileId,command.definitionId,command.title]);
  if(current.rows.length!==1||!current.rows[0])throw conflict();
  return current.rows[0];
 }
 await requireKnownCity(db,command.cityId);
 const result=await db.query<OrganizationDraftOfferReceipt>(
  "INSERT INTO service_offers(id,definition_id,organization_id,title,status,delivery_mode,city_id,contacts) SELECT $1::uuid,d.id,$2::uuid,$3,'DRAFT',$5,$6::uuid,'"+GUEST_REQUEST_CONTACTS_JSON+"'::jsonb FROM service_definitions d WHERE d.id=$4::uuid RETURNING id::text,definition_id::text,organization_id::text,title,lower(status::text) AS status,revision",
  [randomUUID(),command.profileId,command.title,command.definitionId,command.deliveryMode,command.cityId]);
 if(result.rows.length!==1||!result.rows[0])throw new ConflictException('Service definition unavailable');
 const receipt=result.rows[0];
 const completed=await db.query<{id:string}>(
  "UPDATE idempotency_records SET state='COMPLETED',response_status=201,response_body=$2::jsonb WHERE id=$1::uuid AND state='PROCESSING' RETURNING id::text",
  [ledger.rows[0].id,JSON.stringify(receipt)]);
 if(completed.rows.length!==1)throw conflict();
 return receipt;
}
