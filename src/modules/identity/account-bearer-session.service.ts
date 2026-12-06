import {submitReviewReport,ReviewReportRejected,type ReviewReportReceipt} from '../requests/submit-review-report.js';
import {readCustomerReviewEligibility,type CustomerReviewEligibility} from '../requests/customer-review-eligibility.js';
import {submitCustomerReview,CustomerReviewRejected,type CustomerReviewReceipt} from '../requests/submit-customer-review.js';
import {listOwnOrganizationOffers,listOwnOrganizations} from './account-organization-offers.js';
import {readOwnOrganizationOfferModerationStatus} from './organization-offer-moderation-status.js';
import {submitOwnOrganizationOfferModeration} from './submit-organization-offer-moderation.js';
import {activateOwnOrganizationOffer} from './activate-organization-offer.js';
import {withdrawOwnOrganizationOffer} from './withdraw-organization-offer.js';
import {updateOwnOrganizationOfferDraft} from './update-organization-offer.js';
import {createOrganizationOfferDraft} from './create-organization-offer.js';
import {Inject,Injectable,UnauthorizedException} from '@nestjs/common';
import {DatabasePool} from '../../platform/database/database.pool.js';
import {requireSecret} from '../guest-requests/guest-request.security.js';
import {
  listMyAccountSessions,revokeMyAccountSessionById,
  type AccountSessionSummary,
} from './account-session-management.js';
import {revokeCurrentAccountSession} from './session-revocation.js';
import {resolveActiveUserSession} from './session-proof.js';
import {readAccountMe,type AccountMe} from './account-me.js';
import {confirmCustomerRequestCompletion,CustomerCompletionRejected,type CustomerCompletionResult} from '../requests/customer-completion.transaction.js';
import {BadRequestException,ConflictException,NotFoundException,HttpException,HttpStatus} from '@nestjs/common';
import {listCustomerRequests,type CustomerRequestPage} from '../requests/customer-request-inventory.repository.js';
import {createRegisteredCustomerRequestInTransaction,RegisteredRequestRejected,
 type RegisteredRequestReceipt} from '../requests/registered-customer-request.transaction.js';
import type {GuestRequestInput} from '../guest-requests/guest-request.validation.js';
import {publishOwnProfessionalProfile,type PublishReceipt} from './publish-professional-profile.js';
import {submitOwnProfileModeration,type ProfileSubmissionReceipt} from './submit-professional-profile-moderation.js';
import {requestOwnProfileAppeal,type AppealReceipt} from './request-professional-profile-appeal.js';
import {findOwnAppealableProfileRejection,type AppealableProfileDecision} from './appealable-professional-profile-rejection.js';
import {readProfilePreview,type ProfilePreview} from './professional-profile-preview.js';
import {updateOwnProfessionalProfile} from './update-professional-profile.js';
import {listOwnProfessionalOffers,type OwnOfferPage} from './account-professional-offers.js';
import {readOwnOfferModerationStatus,type OfferModerationStatus} from './offer-moderation-status.js';
import {submitOwnOfferModeration,type OfferSubmissionReceipt} from './submit-professional-offer-moderation.js';
import {activateOwnProfessionalOffer,type OfferActivationReceipt} from './offer-activation-readiness.js';
import {withdrawOwnProfessionalOffer,type OfferWithdrawalReceipt} from './withdraw-professional-offer.js';
import {updateOwnProfessionalOfferDraft} from './update-professional-offer.js';
import type {OwnOffer} from './account-professional-offers.js';
import {createProfessionalOfferDraft,type DraftOfferReceipt} from './create-professional-offer.js';
import {createOwnProfessionalProfile} from './create-professional-profile.js';
import {listOwnProfessionalProfiles,type OwnProfessionalProfile} from './account-professional-profiles.js';

/**
 * Bearer-only transport integration. This is not a login issuer.
 * All reads and writes verify live ACTIVE session in one DB transaction.
 * Browser cookie authentication belongs in the separately CSRF-protected BFF.
 */
@Injectable()
export class AccountBearerSessionService{
  constructor(@Inject(DatabasePool) private readonly db:DatabasePool){}

  private getPepper():Buffer{
    return requireSecret(process.env.ACCOUNT_SESSION_HMAC_KEY);
  }

  async createOwnRequest(token:string,input:GuestRequestInput,key:string):Promise<RegisteredRequestReceipt>{
    const pepper=this.getPepper();
    return this.db.transaction(async client=>{
      const actor=await readAccountMe(client,token,pepper);
      if(!actor)throw new UnauthorizedException('Authentication required');
      try{
        return await createRegisteredCustomerRequestInTransaction(
          client,actor.person_id,input,key,pepper);
      }catch(error){
        if(error instanceof RegisteredRequestRejected){
          if(error.reason==='idempotency_conflict')
            throw new ConflictException('Request already submitted with different parameters');
          if(error.reason==='invalid_actor')
            throw new UnauthorizedException('Authentication required');
          if(error.reason==='unavailable_offer')
            throw new NotFoundException('Service unavailable');
          if(error.reason==='rate_limited')
            throw new HttpException('Request limit reached',HttpStatus.TOO_MANY_REQUESTS);
        }
        throw error;
      }
    });
  }

  async ownRequests(token:string,cursor:unknown):Promise<CustomerRequestPage>{
    const pepper=this.getPepper();
    return this.db.transaction(async client=>{
      const actor=await readAccountMe(client,token,pepper);
      if(!actor)throw new UnauthorizedException('Authentication required');
      return listCustomerRequests(client,actor.person_id,cursor);
    });
  }

  async completeOwnRequest(token:string,requestId:string,expectedVersion:number):Promise<CustomerCompletionResult>{
    const pepper=this.getPepper();
    return this.db.transaction(async client=>{
      const actor=await readAccountMe(client,token,pepper);
      if(!actor)throw new UnauthorizedException('Authentication required');
      try{
        return await confirmCustomerRequestCompletion(
          client,requestId,actor.person_id,expectedVersion);
      }catch(error){
        if(error instanceof CustomerCompletionRejected){
          if(error.reason==='conflict')throw new ConflictException('Request state changed');
          // Conceal existence of another customer's request (IDOR defense).
          throw new NotFoundException('Request not found');
        }
        throw error;
      }
    });
  }

  async reportReview(token:string,reviewId:string,body:unknown):Promise<ReviewReportReceipt>{
    const pepper=this.getPepper();
    return this.db.transaction(async client=>{
      const actor=await readAccountMe(client,token,pepper);
      if(!actor)throw new UnauthorizedException('Authentication required');
      try{return await submitReviewReport(client,actor.person_id,reviewId,body);}
      catch(error){
        if(error instanceof ReviewReportRejected){
          if(error.reason==='invalid_input')throw new BadRequestException('Invalid report');
          if(error.reason==='conflict')throw new ConflictException('Report already submitted');
          throw new NotFoundException('Review not found');
        }
        throw error;
      }
    });
  }

  async ownReviewEligibility(token:string,requestId:string):Promise<CustomerReviewEligibility>{
    const pepper=this.getPepper();
    return this.db.transaction(async client=>{
      const actor=await readAccountMe(client,token,pepper);
      if(!actor)throw new UnauthorizedException('Authentication required');
      try{return await readCustomerReviewEligibility(client,actor.person_id,requestId);}
      catch(error){if(error instanceof CustomerReviewRejected)throw new NotFoundException('Request not found');throw error;}
    });
  }

  async submitOwnReview(token:string,requestId:string,body:unknown):Promise<CustomerReviewReceipt>{
    const pepper=this.getPepper();
    return this.db.transaction(async client=>{
      const actor=await readAccountMe(client,token,pepper);
      if(!actor)throw new UnauthorizedException('Authentication required');
      try{return await submitCustomerReview(client,actor.person_id,requestId,body);}
      catch(error){
        if(error instanceof CustomerReviewRejected){
          if(error.reason==='invalid_input')throw new BadRequestException('Invalid review');
          if(error.reason==='conflict')throw new ConflictException('Review unavailable or already submitted');
          throw new NotFoundException('Request not found');
        }
        throw error;
      }
    });
  }

  async me(token:string):Promise<AccountMe>{
    const pepper=this.getPepper();
    return this.db.transaction(async client=>{
      const me=await readAccountMe(client,token,pepper);
      if(!me)throw new UnauthorizedException('Authentication required');
      return me;
    });
  }

  async publishProfessionalProfile(token:string,id:unknown,match:unknown,body:unknown):Promise<PublishReceipt>{
    const pepper=this.getPepper();
    return this.db.transaction(client=>publishOwnProfessionalProfile(client,token,pepper,id,match,body));
  }

  async submitProfileModeration(token:string,id:unknown,match:unknown,body:unknown):Promise<ProfileSubmissionReceipt>{
    const pepper=this.getPepper();
    return this.db.transaction(client=>submitOwnProfileModeration(client,token,pepper,id,match,body));
  }

  async appealableProfessionalRejection(token:string,id:unknown):Promise<AppealableProfileDecision|null>{
    const pepper=this.getPepper();
    return this.db.transaction(client=>findOwnAppealableProfileRejection(client,token,pepper,id));
  }

  async appealProfessionalProfile(token:string,id:unknown,match:unknown,body:unknown):Promise<AppealReceipt>{
    const pepper=this.getPepper();
    return this.db.transaction(client=>requestOwnProfileAppeal(client,token,pepper,id,match,body));
  }

  async previewProfessionalProfile(token:string,id:unknown):Promise<ProfilePreview>{
    const pepper=this.getPepper();
    return this.db.transaction(client=>readProfilePreview(client,token,pepper,id));
  }

  async updateProfessionalProfile(token:string,id:unknown,match:unknown,body:unknown):Promise<OwnProfessionalProfile>{
    const pepper=this.getPepper();
    return this.db.transaction(client=>updateOwnProfessionalProfile(client,token,pepper,id,match,body));
  }

  async ownOrganizations(token:string,cursor:unknown){
    const pepper=this.getPepper();
    return this.db.transaction(client=>listOwnOrganizations(client,token,pepper,cursor));
  }

  async ownOrganizationOffers(token:string,organizationId:unknown,cursor:unknown){
    const pepper=this.getPepper();
    return this.db.transaction(client=>listOwnOrganizationOffers(client,token,pepper,organizationId,cursor));
  }

  async organizationOfferModerationStatus(token:string,organizationId:unknown,offerId:unknown){
    const pepper=this.getPepper();
    return this.db.transaction(client=>readOwnOrganizationOfferModerationStatus(client,token,pepper,organizationId,offerId));
  }

  async submitOrganizationOfferModeration(token:string,organizationId:unknown,offerId:unknown,match:unknown,body:unknown){
    const pepper=this.getPepper();
    return this.db.transaction(client=>submitOwnOrganizationOfferModeration(client,token,pepper,organizationId,offerId,match,body));
  }

  async activateOrganizationOffer(token:string,organizationId:unknown,offerId:unknown,match:unknown,body:unknown,action:'publish'|'resume'){
    const pepper=this.getPepper();
    return this.db.transaction(client=>activateOwnOrganizationOffer(client,token,pepper,organizationId,offerId,match,body,action));
  }

  async withdrawOrganizationOffer(token:string,organizationId:unknown,offerId:unknown,match:unknown,body:unknown,action:'pause'|'archive'){
    const pepper=this.getPepper();
    return this.db.transaction(client=>withdrawOwnOrganizationOffer(client,token,pepper,organizationId,offerId,match,body,action));
  }

  async updateOrganizationDraftOffer(token:string,organizationId:unknown,offerId:unknown,match:unknown,body:unknown){
    const pepper=this.getPepper();
    return this.db.transaction(client=>updateOwnOrganizationOfferDraft(client,token,pepper,organizationId,offerId,match,body));
  }

  async createOrganizationDraftOffer(token:string,organizationId:unknown,body:unknown,key:unknown){
    const pepper=this.getPepper();
    return this.db.transaction(client=>createOrganizationOfferDraft(client,token,pepper,organizationId,body,key));
  }

  async ownProfessionalOffers(token:string,profileId:unknown,cursor:unknown):Promise<OwnOfferPage>{
    const pepper=this.getPepper();
    return this.db.transaction(client=>listOwnProfessionalOffers(client,token,pepper,profileId,cursor));
  }

  async offerModerationStatus(token:string,profileId:unknown,offerId:unknown):Promise<OfferModerationStatus>{
    const pepper=this.getPepper();
    return this.db.transaction(client=>readOwnOfferModerationStatus(client,token,pepper,profileId,offerId));
  }

  async submitOfferModeration(token:string,profileId:unknown,offerId:unknown,match:unknown,body:unknown):Promise<OfferSubmissionReceipt>{
    const pepper=this.getPepper();
    return this.db.transaction(client=>submitOwnOfferModeration(client,token,pepper,profileId,offerId,match,body));
  }

  async activateOffer(token:string,profileId:unknown,offerId:unknown,match:unknown,body:unknown,action:'publish'|'resume'):Promise<OfferActivationReceipt>{
    const pepper=this.getPepper();
    return this.db.transaction(client=>activateOwnProfessionalOffer(client,token,pepper,profileId,offerId,match,body,action));
  }

  async withdrawOffer(token:string,profileId:unknown,offerId:unknown,match:unknown,body:unknown,action:'pause'|'archive'):Promise<OfferWithdrawalReceipt>{
    const pepper=this.getPepper();
    return this.db.transaction(client=>withdrawOwnProfessionalOffer(client,token,pepper,profileId,offerId,match,body,action));
  }

  async updateDraftOffer(token:string,profileId:unknown,offerId:unknown,match:unknown,body:unknown):Promise<OwnOffer>{
    const pepper=this.getPepper();
    return this.db.transaction(client=>updateOwnProfessionalOfferDraft(client,token,pepper,profileId,offerId,match,body));
  }

  async createDraftOffer(token:string,profileId:unknown,body:unknown,key:unknown):Promise<DraftOfferReceipt>{
    const pepper=this.getPepper();
    return this.db.transaction(client=>createProfessionalOfferDraft(client,token,pepper,profileId,body,key));
  }

  async createProfessionalProfile(token:string,body:unknown,key:unknown):Promise<OwnProfessionalProfile>{
    const pepper=this.getPepper();
    return this.db.transaction(client=>createOwnProfessionalProfile(client,token,pepper,body,key));
  }

  async professionalProfiles(token:string):Promise<OwnProfessionalProfile[]>{
    const pepper=this.getPepper();
    return this.db.transaction(async client=>{
      const profiles=await listOwnProfessionalProfiles(client,token,pepper);
      if(profiles===null)throw new UnauthorizedException('Authentication required');
      return profiles;
    });
  }

  async list(token:string):Promise<{items:AccountSessionSummary[]}>{
    const pepper=this.getPepper();
    return this.db.transaction(async client=>{
      const items=await listMyAccountSessions(client,token,pepper);
      if(items===null)throw new UnauthorizedException('Authentication required');
      return {items};
    });
  }

  /** Authenticated remote-session revocation. Unknown/foreign targets are
   * indistinguishable; only a valid current bearer can invoke it. */
  async revokeSession(token:string,targetId:string):Promise<void>{
    const pepper=this.getPepper();
    await this.db.transaction(async client=>{
      const actor=await resolveActiveUserSession(client,token,pepper);
      if(!actor)throw new UnauthorizedException('Authentication required');
      // Ownership and active session state are enforced again in SQL.
      // Do not leak whether a foreign or unknown UUID exists.
      await revokeMyAccountSessionById(client,token,pepper,targetId);
    });
  }

  async logout(token:string):Promise<void>{
    const pepper=this.getPepper();
    await this.db.transaction(async client=>{
      const revoked=await revokeCurrentAccountSession(client,token,pepper);
      if(!revoked)throw new UnauthorizedException('Authentication required');
    });
  }
}
