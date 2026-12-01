import {BadRequestException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {readAccountMe} from './account-me.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
export type OwnOffer={id:string;definition_id:string;title:string;status:'draft'|'published'|'paused'|'archived';revision:number;delivery_mode:string;price_label:string|null};
export type OwnOfferPage={items:OwnOffer[];next_cursor:string|null};

/** Separate private inventory; never change the public profile response shape.
 * Keyset paging by immutable UUID keeps the response bounded. */
export async function listOwnProfessionalOffers(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,profileId:unknown,cursor:unknown):Promise<OwnOfferPage>{
 if(typeof profileId!=='string'||!UUID.test(profileId)||(cursor!==undefined&&(typeof cursor!=='string'||!UUID.test(cursor))))throw new BadRequestException('Invalid offer inventory request');
 const actor=await readAccountMe(db,token,pepper);
 if(!actor)throw new UnauthorizedException('Authentication required');
 const profile=await db.query<{id:string}>(
  'SELECT id::text FROM professional_profiles WHERE id=$1::uuid AND person_id=$2::uuid FOR SHARE',
  [profileId.toLowerCase(),actor.person_id]);
 if(profile.rows.length!==1)throw new NotFoundException('Profile unavailable');
 const result=await db.query<OwnOffer>(`
  SELECT o.id::text,o.definition_id::text,o.title,lower(o.status::text) AS status,o.revision,o.delivery_mode,o.price_label
  FROM service_offers o JOIN professional_profiles p ON p.id=o.professional_id
  WHERE p.id=$1::uuid AND p.person_id=$2::uuid AND o.organization_id IS NULL
    AND ($3::uuid IS NULL OR o.id>$3::uuid)
  ORDER BY o.id LIMIT 21
 `,[profileId.toLowerCase(),actor.person_id,typeof cursor==='string'?cursor.toLowerCase():null]);
 const items=result.rows.slice(0,20);
 return {items,next_cursor:result.rows.length>20?items[19].id:null};
}
