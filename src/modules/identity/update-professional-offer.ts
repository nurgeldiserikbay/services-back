import {BadRequestException,ConflictException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {readAccountMe} from './account-me.js';
import type {OwnOffer} from './account-professional-offers.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Command={profileId:string;offerId:string;revision:number;title?:string;priceLabel?:string|null};
export function parseDraftOfferEdit(profileId:unknown,offerId:unknown,match:unknown,body:unknown):Command{
 const bad=()=>new BadRequestException('Invalid draft offer update');
 if(typeof profileId!=='string'||!UUID.test(profileId)||typeof offerId!=='string'||!UUID.test(offerId)||
  typeof match!=='string'||!/^"[1-9][0-9]{0,9}"$/.test(match)||!body||typeof body!=='object'||Array.isArray(body)||Object.getPrototypeOf(body)!==Object.prototype)throw bad();
 const revision=Number(match.slice(1,-1));
 if(revision>=2147483647)throw bad();
 const keys=Reflect.ownKeys(body),fields=Object.getOwnPropertyDescriptors(body);
 if(!keys.length||keys.some(k=>typeof k!=='string'||!['title','price_label'].includes(k))||
    Object.values(fields).some(d=>!d.enumerable||!Object.hasOwn(d,'value')))throw bad();
 const cmd:Command={profileId:profileId.toLowerCase(),offerId:offerId.toLowerCase(),revision};
 if(fields.title){
  const title=fields.title.value;
  if(typeof title!=='string'||title.trim().length<3||title.trim().length>200||/[\u0000-\u001f\u007f]/.test(title))throw bad();
  cmd.title=title.trim();
 }
 if(fields.price_label){
  const price=fields.price_label.value;
  if(price!==null&&(typeof price!=='string'||!price.trim()||price.trim().length>160||/[\u0000-\u001f\u007f]/.test(price)))throw bad();
  cmd.priceLabel=price===null?null:price.trim();
 }
 return cmd;
}
/** Draft-only edit. Caller owns transaction. Lock profile before offer, matching
 * creation and future lifecycle commands. No public offer mutation here. */
export async function updateOwnProfessionalOfferDraft(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,profileId:unknown,offerId:unknown,match:unknown,body:unknown):Promise<OwnOffer>{
 const cmd=parseDraftOfferEdit(profileId,offerId,match,body);
 const actor=await readAccountMe(db,token,pepper);
 if(!actor)throw new UnauthorizedException('Authentication required');
 const profile=await db.query<{status:string}>(
  'SELECT status::text FROM professional_profiles WHERE id=$1::uuid AND person_id=$2::uuid FOR UPDATE',[cmd.profileId,actor.person_id]);
 if(profile.rows.length!==1)throw new NotFoundException('Offer unavailable');
 if(!['DRAFT','PUBLISHED'].includes(profile.rows[0].status))throw new ConflictException('Profile unavailable for offer edit');
 const locked=await db.query<{status:string;revision:number}>(
  'SELECT status::text,revision FROM service_offers WHERE id=$1::uuid AND professional_id=$2::uuid AND organization_id IS NULL FOR UPDATE',[cmd.offerId,cmd.profileId]);
 if(locked.rows.length!==1)throw new NotFoundException('Offer unavailable');
 if(locked.rows[0].status!=='DRAFT'||locked.rows[0].revision!==cmd.revision)throw new ConflictException('Offer state or revision conflict');
 const updated=await db.query<OwnOffer>(
  "UPDATE service_offers SET title=CASE WHEN $4::boolean THEN $5::text ELSE title END,price_label=CASE WHEN $6::boolean THEN $7::text ELSE price_label END,revision=revision+1 WHERE id=$1::uuid AND professional_id=$2::uuid AND organization_id IS NULL AND revision=$3 AND status='DRAFT' RETURNING id::text,definition_id::text,title,lower(status::text) AS status,revision,delivery_mode,price_label",
  [cmd.offerId,cmd.profileId,cmd.revision,cmd.title!==undefined,cmd.title??null,cmd.priceLabel!==undefined,cmd.priceLabel??null]);
 if(updated.rows.length!==1)throw new ConflictException('Offer state or revision conflict');
 return updated.rows[0];
}
