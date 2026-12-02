import {BadRequestException,ConflictException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {readAccountMe} from './account-me.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Action='pause'|'archive';
export type OfferWithdrawalReceipt={id:string;status:'paused'|'archived';revision:number};
export function parseOfferWithdrawal(profileId:unknown,offerId:unknown,match:unknown,body:unknown,action:unknown){
 if(typeof profileId!=='string'||!UUID.test(profileId)||typeof offerId!=='string'||!UUID.test(offerId)||
 typeof match!=='string'||!/^"[1-9][0-9]{0,9}"$/.test(match)||Number(match.slice(1,-1))>=2147483647||
 !body||typeof body!=='object'||Object.getPrototypeOf(body)!==Object.prototype||Reflect.ownKeys(body).length!==0||
 (action!=='pause'&&action!=='archive'))throw new BadRequestException('Invalid offer withdrawal');
 return {profileId:profileId.toLowerCase(),offerId:offerId.toLowerCase(),revision:Number(match.slice(1,-1)),action:action as Action};
}
/** Internal primitive only. Activation requires cross-command locking review.
 * Withdrawal never cancels a request or assignment implicitly. */
export async function withdrawOwnProfessionalOffer(db:Pick<PoolClient,'query'>,token:unknown,pepper:Buffer,profileId:unknown,offerId:unknown,match:unknown,body:unknown,action:unknown):Promise<OfferWithdrawalReceipt>{
 const cmd=parseOfferWithdrawal(profileId,offerId,match,body,action);
 const actor=await readAccountMe(db,token,pepper);
 if(!actor)throw new UnauthorizedException('Authentication required');
 const profile=await db.query<{id:string}>('SELECT id::text FROM professional_profiles WHERE id=$1::uuid AND person_id=$2::uuid FOR UPDATE',[cmd.profileId,actor.person_id]);
 if(profile.rows.length!==1)throw new NotFoundException('Offer unavailable');
 const offer=await db.query<{status:string;revision:number}>('SELECT status::text,revision FROM service_offers WHERE id=$1::uuid AND professional_id=$2::uuid AND organization_id IS NULL FOR UPDATE',[cmd.offerId,cmd.profileId]);
 if(offer.rows.length!==1)throw new NotFoundException('Offer unavailable');
 const row=offer.rows[0],allowed=cmd.action==='pause'?['PUBLISHED']:['DRAFT','PAUSED'];
 if(!allowed.includes(row.status)||row.revision!==cmd.revision)throw new ConflictException('Offer state or revision conflict');
 const activity=await db.query<{blocked:boolean}>(`
 SELECT EXISTS(SELECT 1 FROM platform_moderation_cases WHERE resource_scope='offer:'||$1::uuid::text AND state<>'closed' AND $2::text='archive')
 OR EXISTS(SELECT 1 FROM service_requests WHERE offer_id=$1::uuid AND status IN ('PENDING','ACCEPTED'))
 OR EXISTS(SELECT 1 FROM service_assignments WHERE offer_id=$1::uuid AND status IN ('PROPOSED','ACCEPTED')) AS blocked
 `,[cmd.offerId,cmd.action]);
 if(activity.rows.length!==1||activity.rows[0].blocked!==false)throw new ConflictException('Offer has active obligations or moderation');
 const target=cmd.action==='pause'?'PAUSED':'ARCHIVED';
 const updated=await db.query<OfferWithdrawalReceipt>(
 "UPDATE service_offers SET status=$5::\"OfferStatus\",revision=revision+1 WHERE id=$1::uuid AND professional_id=$2::uuid AND organization_id IS NULL AND revision=$3 AND status::text=$4 RETURNING id::text,lower(status::text) AS status,revision",
 [cmd.offerId,cmd.profileId,cmd.revision,row.status,target]);
 if(updated.rows.length!==1)throw new ConflictException('Offer state or revision conflict');
 return updated.rows[0];
}
