import {ConflictException,NotFoundException} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {parseOfferWithdrawal,type OfferWithdrawalReceipt} from './withdraw-professional-offer.js';
import {lockOrganizationOfferAuthority} from './account-organization-offers.js';
/** Internal primitive only. Activation requires cross-command locking review.
 * Withdrawal never cancels a request or assignment implicitly. */
export async function withdrawOwnOrganizationOffer(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,organizationId:unknown,offerId:unknown,match:unknown,body:unknown,action:unknown):Promise<OfferWithdrawalReceipt>{
 const cmd=parseOfferWithdrawal(organizationId,offerId,match,body,action);
 await lockOrganizationOfferAuthority(db,organizationId,token,pepper,true);
 const offer=await db.query<{status:string;revision:number}>('SELECT status::text,revision FROM service_offers WHERE id=$1::uuid AND organization_id=$2::uuid AND professional_id IS NULL FOR UPDATE',[cmd.offerId,cmd.profileId]);
 if(offer.rows.length!==1)throw new NotFoundException('Offer unavailable');
 const row=offer.rows[0],allowed=cmd.action==='pause'?['PUBLISHED']:['DRAFT','PAUSED'];
 if(!allowed.includes(row.status)||row.revision!==cmd.revision)throw new ConflictException('Offer state or revision conflict');
 const activity=await db.query<{blocked:boolean}>(`
 SELECT EXISTS(SELECT 1 FROM service_requests WHERE offer_id=$1::uuid AND status IN ('PENDING','ACCEPTED'))
 OR EXISTS(SELECT 1 FROM service_assignments WHERE offer_id=$1::uuid AND status IN ('PROPOSED','ACCEPTED'))
 OR EXISTS(SELECT 1 FROM platform_moderation_cases WHERE resource_scope='offer:'||$1::uuid::text AND state<>'closed') AS blocked
 `,[cmd.offerId]);
 if(activity.rows.length!==1||activity.rows[0].blocked!==false)throw new ConflictException('Offer has active obligations or moderation');
 const target=cmd.action==='pause'?'PAUSED':'ARCHIVED';
 const updated=await db.query<OfferWithdrawalReceipt>(
 "UPDATE service_offers SET status=$5::\"OfferStatus\",revision=revision+1 WHERE id=$1::uuid AND organization_id=$2::uuid AND professional_id IS NULL AND revision=$3 AND status::text=$4 RETURNING id::text,lower(status::text) AS status,revision",
 [cmd.offerId,cmd.profileId,cmd.revision,row.status,target]);
 if(updated.rows.length!==1)throw new ConflictException('Offer state or revision conflict');
 return updated.rows[0];
}
