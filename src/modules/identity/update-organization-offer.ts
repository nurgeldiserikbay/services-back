import {ConflictException,NotFoundException} from '@nestjs/common';
import type {PoolClient} from 'pg';
import type {OwnOffer} from './account-professional-offers.js';
import {parseDraftOfferEdit} from './update-professional-offer.js';
import {lockOrganizationOfferAuthority} from './account-organization-offers.js';
/** Draft-only edit. Caller owns transaction. Lock organization before offer, matching
 * creation and future lifecycle commands. No public offer mutation here. */
export async function updateOwnOrganizationOfferDraft(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,organizationId:unknown,offerId:unknown,match:unknown,body:unknown):Promise<OwnOffer>{
 const cmd=parseDraftOfferEdit(organizationId,offerId,match,body);
 await lockOrganizationOfferAuthority(db,organizationId,token,pepper,true);
 const locked=await db.query<{status:string;revision:number}>(
  'SELECT status::text,revision FROM service_offers WHERE id=$1::uuid AND organization_id=$2::uuid AND professional_id IS NULL FOR UPDATE',[cmd.offerId,cmd.profileId]);
 if(locked.rows.length!==1)throw new NotFoundException('Offer unavailable');
 if(locked.rows[0].status!=='DRAFT'||locked.rows[0].revision!==cmd.revision)throw new ConflictException('Offer state or revision conflict');
 const updated=await db.query<OwnOffer>(
  "UPDATE service_offers SET title=CASE WHEN $4::boolean THEN $5::text ELSE title END,price_label=CASE WHEN $6::boolean THEN $7::text ELSE price_label END,revision=revision+1 WHERE id=$1::uuid AND organization_id=$2::uuid AND professional_id IS NULL AND revision=$3 AND status='DRAFT' RETURNING id::text,definition_id::text,title,lower(status::text) AS status,revision,delivery_mode,price_label",
  [cmd.offerId,cmd.profileId,cmd.revision,cmd.title!==undefined,cmd.title??null,cmd.priceLabel!==undefined,cmd.priceLabel??null]);
 if(updated.rows.length!==1)throw new ConflictException('Offer state or revision conflict');
 return updated.rows[0];
}
