import {Body,Controller,Get,Header,NotFoundException,Headers,Inject,Param,Patch,Post,Query} from '@nestjs/common';
import {requireBearerSession} from '../requests/seller-inbox.contract.js';
import {AccountBearerSessionService} from './account-bearer-session.service.js';

@Controller('me/professional-profiles')
export class AccountProfessionalProfilesController{
 constructor(@Inject(AccountBearerSessionService) private readonly sessions:AccountBearerSessionService){}
 @Get()
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 list(@Headers('authorization') authorization:unknown){
  return this.sessions.professionalProfiles(requireBearerSession(authorization));
 }
 @Post()
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 create(@Headers('authorization') authorization:unknown,@Headers('idempotency-key') key:unknown,@Body() body:unknown){
  return this.sessions.createProfessionalProfile(requireBearerSession(authorization),body,key);
 }
 @Get(':id/offers')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 listOffers(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Query('cursor') cursor:unknown){
  if(process.env.SERVICES_ENABLE_PROFESSIONAL_OFFER_INVENTORY!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.ownProfessionalOffers(requireBearerSession(authorization),id,cursor);
 }
 @Post(':id/offers')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 createOffer(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Headers('idempotency-key') key:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_PROFESSIONAL_OFFER_CREATION!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.createDraftOffer(requireBearerSession(authorization),id,body,key);
 }
 @Patch(':id/offers/:offerId')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 updateOffer(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('offerId') offerId:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_PROFESSIONAL_OFFER_EDITING!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.updateDraftOffer(requireBearerSession(authorization),id,offerId,match,body);
 }
 @Post(':id/offers/:offerId/pause')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 pauseOffer(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('offerId') offerId:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_PROFESSIONAL_OFFER_WITHDRAWAL!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.withdrawOffer(requireBearerSession(authorization),id,offerId,match,body,'pause');
 }
 @Post(':id/offers/:offerId/archive')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 archiveOffer(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('offerId') offerId:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_PROFESSIONAL_OFFER_WITHDRAWAL!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.withdrawOffer(requireBearerSession(authorization),id,offerId,match,body,'archive');
 }
 @Get(':id/offers/:offerId/moderation-status')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 offerModerationStatus(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('offerId') offerId:unknown){
  if(process.env.SERVICES_ENABLE_PROFESSIONAL_OFFER_MODERATION_STATUS!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.offerModerationStatus(requireBearerSession(authorization),id,offerId);
 }
 @Post(':id/offers/:offerId/submit-moderation')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 submitOfferModeration(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('offerId') offerId:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_PROFESSIONAL_OFFER_MODERATION_INTAKE!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.submitOfferModeration(requireBearerSession(authorization),id,offerId,match,body);
 }
 @Post(':id/offers/:offerId/publish')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 publishOffer(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('offerId') offerId:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_PROFESSIONAL_OFFER_ACTIVATION!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.activateOffer(requireBearerSession(authorization),id,offerId,match,body,'publish');
 }
 @Post(':id/offers/:offerId/resume')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 resumeOffer(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('offerId') offerId:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_PROFESSIONAL_OFFER_ACTIVATION!=='enabled')throw new NotFoundException('Offer unavailable');
  return this.sessions.activateOffer(requireBearerSession(authorization),id,offerId,match,body,'resume');
 }
 @Get(':id/preview')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 preview(@Headers('authorization') authorization:unknown,@Param('id') id:unknown){
  if(process.env.SERVICES_ENABLE_PROFILE_PREVIEW!=='enabled')throw new NotFoundException('Profile unavailable');
  return this.sessions.previewProfessionalProfile(requireBearerSession(authorization),id);
 }
 @Post(':id/publish')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 publish(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_PROFILE_PUBLISH!=='enabled')throw new NotFoundException('Profile unavailable');
  return this.sessions.publishProfessionalProfile(requireBearerSession(authorization),id,match,body);
 }
 /** Opens first-instance moderation for the current version; same gate as publication. */
 @Post(':id/submit-moderation')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 submitModeration(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_PROFILE_PUBLISH!=='enabled')throw new NotFoundException('Profile unavailable');
  return this.sessions.submitProfileModeration(requireBearerSession(authorization),id,match,body);
 }
 @Get(':id/appealable-rejection')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 appealableRejection(@Headers('authorization') authorization:unknown,@Param('id') id:unknown){
  if(process.env.SERVICES_ENABLE_PROFILE_APPEALS!=='enabled')throw new NotFoundException('Profile unavailable');
  return this.sessions.appealableProfessionalRejection(requireBearerSession(authorization),id);
 }
 @Post(':id/appeals')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 appeal(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_PROFILE_APPEALS!=='enabled')throw new NotFoundException('Profile unavailable');
  return this.sessions.appealProfessionalProfile(requireBearerSession(authorization),id,match,body);
 }
 @Patch(':id')
 @Header('Cache-Control','private, no-store')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 update(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  return this.sessions.updateProfessionalProfile(requireBearerSession(authorization),id,match,body);
 }
}
