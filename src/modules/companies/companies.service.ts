import {Inject,Injectable} from '@nestjs/common';
import {DatabasePool} from '../../platform/database/database.pool.js';
import {requireSecret} from '../guest-requests/guest-request.security.js';
import {
 createOwnOrganization,submitOrganizationModeration,inviteProfessional,listCompanyAffiliations,
 setCompanyProfessionalView,listOwnAffiliations,respondToAffiliation,endCompanyAffiliation,
 setMasterAllowedFields,readPublicCompanyTeam,type AffiliationAction,
} from './companies.js';

/** Every call runs in one transaction that re-verifies the live account session. */
@Injectable()
export class CompaniesService{
 constructor(@Inject(DatabasePool) private readonly db:DatabasePool){}
 private pepper():Buffer{return requireSecret(process.env.ACCOUNT_SESSION_HMAC_KEY);}

 createOrganization(token:string,body:unknown,key:unknown){
  const pepper=this.pepper();
  return this.db.transaction(c=>createOwnOrganization(c,token,pepper,body,key));
 }
 submitOrganization(token:string,id:unknown){
  const pepper=this.pepper();
  return this.db.transaction(c=>submitOrganizationModeration(c,token,pepper,id));
 }
 invite(token:string,id:unknown,body:unknown){
  const pepper=this.pepper();
  return this.db.transaction(c=>inviteProfessional(c,token,pepper,id,body));
 }
 companyAffiliations(token:string,id:unknown){
  const pepper=this.pepper();
  return this.db.transaction(c=>listCompanyAffiliations(c,token,pepper,id));
 }
 endFromCompany(token:string,id:unknown,affiliationId:unknown){
  const pepper=this.pepper();
  return this.db.transaction(c=>endCompanyAffiliation(c,token,pepper,id,affiliationId));
 }
 setView(token:string,id:unknown,profileId:unknown,match:unknown,body:unknown){
  const pepper=this.pepper();
  return this.db.transaction(c=>setCompanyProfessionalView(c,token,pepper,id,profileId,match,body));
 }
 ownAffiliations(token:string){
  const pepper=this.pepper();
  return this.db.transaction(c=>listOwnAffiliations(c,token,pepper));
 }
 respond(token:string,affiliationId:unknown,action:AffiliationAction){
  const pepper=this.pepper();
  return this.db.transaction(c=>respondToAffiliation(c,token,pepper,affiliationId,action));
 }
 setPermissions(token:string,profileId:unknown,organizationId:unknown,match:unknown,body:unknown){
  const pepper=this.pepper();
  return this.db.transaction(c=>setMasterAllowedFields(c,token,pepper,profileId,organizationId,match,body));
 }
 publicTeam(organizationId:unknown,profileId?:unknown){
  return this.db.transaction(c=>readPublicCompanyTeam(c,organizationId,profileId));
 }
}
