import {BadRequestException,ConflictException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import {createHash,randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {readAccountMe} from './account-me.js';
import {GUEST_REQUEST_CONTACTS_JSON,parseOfferDelivery,requireKnownCity,type OfferDeliveryMode} from './offer-delivery-scope.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ROUTE='/v1/me/professional-profiles/:id/offers';
export type DraftOfferCommand={profileId:string;definitionId:string;title:string;key:string;deliveryMode:OfferDeliveryMode;cityId:string|null};
export function parseDraftOffer(profileId:unknown,body:unknown,key:unknown):DraftOfferCommand{
 if(typeof key!=='string'||! /^[\x21-\x7e]{8,128}$/.test(key)||typeof profileId!=='string'||!UUID.test(profileId)||!body||typeof body!=='object'||Array.isArray(body)||Object.getPrototypeOf(body)!==Object.prototype)
  throw new BadRequestException('Invalid draft offer');
 const fields=Object.getOwnPropertyDescriptors(body);
 const allowed=['definition_id','title','delivery_mode','city_id'];
 if(Reflect.ownKeys(body).some(k=>typeof k!=='string'||!allowed.includes(k))||!Object.hasOwn(fields,'definition_id')||!Object.hasOwn(fields,'title')||
    Object.values(fields).some(d=>!d.enumerable||!Object.hasOwn(d,'value')))
  throw new BadRequestException('Invalid draft offer');
 const definition=fields.definition_id?.value,title=fields.title?.value;
 if(typeof definition!=='string'||!UUID.test(definition)||typeof title!=='string'||title.trim().length<3||title.trim().length>200||/[\u0000-\u001f\u007f]/.test(title))
  throw new BadRequestException('Invalid draft offer');
 const delivery=parseOfferDelivery(fields.delivery_mode?.value,fields.city_id?.value);
 return {profileId:profileId.toLowerCase(),definitionId:definition.toLowerCase(),title:title.trim(),key,...delivery};
}
export type DraftOfferReceipt={id:string;definition_id:string;professional_id:string;title:string;status:'draft';revision:number};
/** Internal transaction primitive only. No HTTP activation until
 * delivery/contact policy, inventory bounds and DB integration are verified.
 * Online offers, or in-person offers in one city; no public contact methods yet. */
export async function createProfessionalOfferDraft(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,profileId:unknown,body:unknown,key:unknown):Promise<DraftOfferReceipt>{
 const command=parseDraftOffer(profileId,body,key);
 const actor=await readAccountMe(db,token,pepper);
 if(!actor)throw new UnauthorizedException('Authentication required');
 const locked=await db.query<{profession_id:string;status:string}>(
  'SELECT profession_id::text,status::text FROM professional_profiles WHERE id=$1::uuid AND person_id=$2::uuid FOR UPDATE',
  [command.profileId,actor.person_id]);
 const profile=locked.rows[0];
 if(!profile)throw new NotFoundException('Profile unavailable');
 if(!['DRAFT','PUBLISHED'].includes(profile.status))throw new ConflictException('Profile unavailable for offer creation');
 const scope='offer-create:'+actor.person_id;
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
  const saved=row.response_body as Partial<DraftOfferReceipt>|null;
  if(!saved||typeof saved.id!=='string'||!UUID.test(saved.id)||saved.professional_id!==command.profileId||saved.definition_id!==command.definitionId||saved.title!==command.title||saved.status!=='draft'||saved.revision!==1)throw conflict();
  const current=await db.query<DraftOfferReceipt>(
   "SELECT id::text,definition_id::text,professional_id::text,title,lower(status::text) AS status,revision FROM service_offers WHERE id=$1::uuid AND professional_id=$2::uuid AND definition_id=$3::uuid AND status='DRAFT' AND revision=1 AND title=$4 FOR SHARE",
   [saved.id,command.profileId,command.definitionId,command.title]);
  if(current.rows.length!==1||!current.rows[0])throw conflict();
  return current.rows[0];
 }
 await requireKnownCity(db,command.cityId);
 const result=await db.query<DraftOfferReceipt>(
  "INSERT INTO service_offers(id,definition_id,professional_id,title,status,delivery_mode,city_id,contacts) SELECT $1::uuid,ps.service_id,$2::uuid,$3,'DRAFT',$6,$7::uuid,'"+GUEST_REQUEST_CONTACTS_JSON+"'::jsonb FROM profession_services ps WHERE ps.profession_id=$4::uuid AND ps.service_id=$5::uuid RETURNING id::text,definition_id::text,professional_id::text,title,lower(status::text) AS status,revision",
  [randomUUID(),command.profileId,command.title,profile.profession_id,command.definitionId,command.deliveryMode,command.cityId]);
 if(result.rows.length!==1||!result.rows[0])throw new ConflictException('Service definition unavailable for profession');
 const receipt=result.rows[0];
 const completed=await db.query<{id:string}>(
  "UPDATE idempotency_records SET state='COMPLETED',response_status=201,response_body=$2::jsonb WHERE id=$1::uuid AND state='PROCESSING' RETURNING id::text",
  [ledger.rows[0].id,JSON.stringify(receipt)]);
 if(completed.rows.length!==1)throw conflict();
 return receipt;
}
