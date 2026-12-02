import {BadRequestException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import type {PoolClient} from 'pg';
import {readAccountMe} from './account-me.js';
import type {OwnOfferPage,OwnOffer} from './account-professional-offers.js';
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type Db=Pick<PoolClient,'query'>;

/** Transaction-scoped organization authority. Match existing seller policy:
 * only live, unrestricted OWNER/ADMIN memberships. Scoped operators are
 * deliberately denied until their per-offer permissions are defined.
 * Lock organization before membership and before any offer rows.
 */
export async function lockOrganizationOfferAuthority(db:Db,organizationId:unknown,token:unknown,pepper:Buffer,write=false){
 if(typeof organizationId!=='string'||!UUID.test(organizationId))throw new BadRequestException('Invalid organization');
 const actor=await readAccountMe(db,token,pepper);
 if(!actor)throw new UnauthorizedException('Authentication required');
 const id=organizationId.toLowerCase();
 const organization=await db.query<{id:string;status:string}>(
  'SELECT id::text,status::text FROM organizations WHERE id=$1::uuid AND status IN (\'DRAFT\',\'ACTIVE\') '+(write?'FOR UPDATE':'FOR SHARE'),[id]);
 if(organization.rows.length!==1)throw new NotFoundException('Organization unavailable');
 const membership=await db.query<{id:string}>(`
  SELECT id::text FROM organization_members
  WHERE organization_id=$1::uuid AND user_id=$2::uuid AND revoked_at IS NULL
    AND role IN ('OWNER','ADMIN') AND (scope IS NULL OR scope='{}'::jsonb)
  ORDER BY id LIMIT 1 FOR SHARE
 `,[id,actor.user_id]);
 if(membership.rows.length!==1)throw new NotFoundException('Organization unavailable');
 return {organizationId:id,userId:actor.user_id,personId:actor.person_id,status:organization.rows[0].status};
}

/** Private, bounded inventory; no contacts, staff data or other companies' offers. */
export async function listOwnOrganizationOffers(db:Db,token:unknown,pepper:Buffer,organizationId:unknown,cursor:unknown):Promise<OwnOfferPage>{
 if(cursor!==undefined&&(typeof cursor!=='string'||!UUID.test(cursor)))throw new BadRequestException('Invalid offer inventory request');
 const authority=await lockOrganizationOfferAuthority(db,organizationId,token,pepper);
 const result=await db.query<OwnOffer>(`
  SELECT id::text,definition_id::text,title,lower(status::text) AS status,revision,delivery_mode,price_label
  FROM service_offers WHERE organization_id=$1::uuid AND professional_id IS NULL
    AND ($2::uuid IS NULL OR id>$2::uuid)
  ORDER BY id LIMIT 21
 `,[authority.organizationId,typeof cursor==='string'?cursor.toLowerCase():null]);
 const items=result.rows.slice(0,20);
 return {items,next_cursor:result.rows.length>20?items[19].id:null};
}

export type OwnOrganizationPage={items:Array<{id:string;name:string;status:'draft'|'active'}>;next_cursor:string|null};
/** Inventory uses the same unrestricted live membership policy as offer writes. */
export async function listOwnOrganizations(db:Db,token:unknown,pepper:Buffer,cursor:unknown):Promise<OwnOrganizationPage>{
 if(cursor!==undefined&&(typeof cursor!=='string'||!UUID.test(cursor)))throw new BadRequestException('Invalid organization inventory request');
 const actor=await readAccountMe(db,token,pepper);
 if(!actor)throw new UnauthorizedException('Authentication required');
 const result=await db.query<OwnOrganizationPage['items'][number]>(`
 SELECT o.id::text,o.name,lower(o.status::text) AS status
 FROM organizations o WHERE o.status IN ('DRAFT','ACTIVE')
 AND ($2::uuid IS NULL OR o.id>$2::uuid)
 AND EXISTS(SELECT 1 FROM organization_members m WHERE m.organization_id=o.id
 AND m.user_id=$1::uuid AND m.revoked_at IS NULL AND m.role IN ('OWNER','ADMIN')
 AND (m.scope IS NULL OR m.scope='{}'::jsonb))
 ORDER BY o.id LIMIT 21
 `,[actor.user_id,typeof cursor==='string'?cursor.toLowerCase():null]);
 const items=result.rows.slice(0,20);
 return {items,next_cursor:result.rows.length>20?items[19].id:null};
}
