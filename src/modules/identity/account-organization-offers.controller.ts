import {Body,Controller,Get,Header,NotFoundException,Headers,Inject,Param,Patch,Post,Query} from '@nestjs/common';
import {requireBearerSession} from '../requests/seller-inbox.contract.js';
import {AccountBearerSessionService} from './account-bearer-session.service.js';

@Controller('me/organizations')
export class AccountOrganizationOffersController{
 constructor(@Inject(AccountBearerSessionService) private readonly sessions:AccountBearerSessionService){}
 @Get()
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 listOrganizations(@Headers('authorization') authorization:unknown,@Query('cursor') cursor:unknown){
  if(process.env.SERVICES_ENABLE_ORGANIZATION_INVENTORY!=='enabled')throw new NotFoundException('Organization unavailable');
  return this.sessions.ownOrganizations(requireBearerSession(authorization),cursor);
 }
 @Get(':id/offers')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 listOffers(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Query('cursor') cursor:unknown){
  if(process.env.SERVICES_ENABLE_ORGANIZATION_OFFER_INVENTORY!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.ownOrganizationOffers(requireBearerSession(authorization),id,cursor);
 }
 @Post(':id/offers')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 createOffer(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Headers('idempotency-key') key:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_ORGANIZATION_OFFER_CREATION!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.createOrganizationDraftOffer(requireBearerSession(authorization),id,body,key);
 }
 @Patch(':id/offers/:offerId')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 updateOffer(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('offerId') offerId:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_ORGANIZATION_OFFER_EDITING!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.updateOrganizationDraftOffer(requireBearerSession(authorization),id,offerId,match,body);
 }
 @Post(':id/offers/:offerId/pause')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 pauseOffer(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('offerId') offerId:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_ORGANIZATION_OFFER_WITHDRAWAL!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.withdrawOrganizationOffer(requireBearerSession(authorization),id,offerId,match,body,'pause');
 }
 @Post(':id/offers/:offerId/archive')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 archiveOffer(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('offerId') offerId:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_ORGANIZATION_OFFER_WITHDRAWAL!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.withdrawOrganizationOffer(requireBearerSession(authorization),id,offerId,match,body,'archive');
 }
 @Get(':id/offers/:offerId/moderation-status')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 offerModerationStatus(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('offerId') offerId:unknown){
  if(process.env.SERVICES_ENABLE_ORGANIZATION_OFFER_MODERATION_STATUS!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.organizationOfferModerationStatus(requireBearerSession(authorization),id,offerId);
 }
 @Post(':id/offers/:offerId/submit-moderation')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 submitOfferModeration(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('offerId') offerId:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_ORGANIZATION_OFFER_MODERATION_INTAKE!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.submitOrganizationOfferModeration(requireBearerSession(authorization),id,offerId,match,body);
 }
 @Post(':id/offers/:offerId/publish')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 publishOffer(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('offerId') offerId:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_ORGANIZATION_OFFER_ACTIVATION!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.activateOrganizationOffer(requireBearerSession(authorization),id,offerId,match,body,'publish');
 }
 @Post(':id/offers/:offerId/resume')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 resumeOffer(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('offerId') offerId:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_ORGANIZATION_OFFER_ACTIVATION!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.activateOrganizationOffer(requireBearerSession(authorization),id,offerId,match,body,'resume');
 }
}
