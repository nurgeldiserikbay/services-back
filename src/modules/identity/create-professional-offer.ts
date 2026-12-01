import {BadRequestException,ConflictException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {readAccountMe} from './account-me.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type DraftOfferCommand={profileId:string;definitionId:string;title:string};
export function parseDraftOffer(profileId:unknown,body:unknown):DraftOfferCommand{
 if(typeof profileId!=='string'||!UUID.test(profileId)||!body||typeof body!=='object'||Array.isArray(body)||Object.getPrototypeOf(body)!==Object.prototype)
  throw new BadRequestException('Invalid draft offer');
 const fields=Object.getOwnPropertyDescriptors(body);
 if(Reflect.ownKeys(body).length!==2||!Object.hasOwn(fields,'definition_id')||!Object.hasOwn(fields,'title')||
    Object.values(fields).some(d=>!d.enumerable||!Object.hasOwn(d,'value')))
  throw new BadRequestException('Invalid draft offer');
 const definition=fields.definition_id?.value,title=fields.title?.value;
 if(typeof definition!=='string'||!UUID.test(definition)||typeof title!=='string'||title.trim().length<3||title.trim().length>200||/[\u0000-\u001f\u007f]/.test(title))
  throw new BadRequestException('Invalid draft offer');
 return {profileId:profileId.toLowerCase(),definitionId:definition.toLowerCase(),title:title.trim()};
}
export type DraftOfferReceipt={id:string;definition_id:string;professional_id:string;title:string;status:'draft';revision:number};
/** Internal transaction primitive only. No HTTP activation until idempotency,
 * delivery/contact policy, inventory bounds and DB integration are verified.
 * Initial scope is online personal offers with no public contact methods. */
export async function createProfessionalOfferDraft(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,profileId:unknown,body:unknown):Promise<DraftOfferReceipt>{
 const command=parseDraftOffer(profileId,body);
 const actor=await readAccountMe(db,token,pepper);
 if(!actor)throw new UnauthorizedException('Authentication required');
 const locked=await db.query<{profession_id:string;status:string}>(
  'SELECT profession_id::text,status::text FROM professional_profiles WHERE id=$1::uuid AND person_id=$2::uuid FOR UPDATE',
  [command.profileId,actor.person_id]);
 const profile=locked.rows[0];
 if(!profile)throw new NotFoundException('Profile unavailable');
 if(!['DRAFT','PUBLISHED'].includes(profile.status))throw new ConflictException('Profile unavailable for offer creation');
 const result=await db.query<DraftOfferReceipt>(
  "INSERT INTO service_offers(id,definition_id,professional_id,title,status,delivery_mode,contacts) SELECT $1::uuid,ps.service_id,$2::uuid,$3,'DRAFT','online','{}'::jsonb FROM profession_services ps WHERE ps.profession_id=$4::uuid AND ps.service_id=$5::uuid RETURNING id::text,definition_id::text,professional_id::text,title,lower(status::text) AS status,revision",
  [randomUUID(),command.profileId,command.title,profile.profession_id,command.definitionId]);
 if(result.rows.length!==1||!result.rows[0])throw new ConflictException('Service definition unavailable for profession');
 return result.rows[0];
}
