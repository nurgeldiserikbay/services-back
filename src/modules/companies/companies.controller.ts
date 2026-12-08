import {Body,Controller,Get,Header,Headers,HttpCode,Inject,NotFoundException,Param,Post,Put} from '@nestjs/common';
import {requireBearerSession} from '../requests/seller-inbox.contract.js';
import {CompaniesService} from './companies.service.js';

const on=(flag:string)=>{if(process.env[flag]!=='enabled')throw new NotFoundException('Unavailable');};

/** Company side: creation, verification intake, invitations and the master card. */
@Controller('me/organizations')
export class OwnCompaniesController{
 constructor(@Inject(CompaniesService) private readonly companies:CompaniesService){}
 @Post()
 @Header('Cache-Control','private, no-store')
 @Header('X-Robots-Tag','noindex, nofollow')
 create(@Headers('authorization') authorization:unknown,@Headers('idempotency-key') key:unknown,@Body() body:unknown){
  on('SERVICES_ENABLE_ORGANIZATION_CREATION');
  return this.companies.createOrganization(requireBearerSession(authorization),body,key);
 }
 @Post(':id/submit-moderation')
 @HttpCode(201)
 @Header('Cache-Control','private, no-store')
 @Header('X-Robots-Tag','noindex, nofollow')
 submit(@Headers('authorization') authorization:unknown,@Param('id') id:unknown){
  on('SERVICES_ENABLE_ORGANIZATION_CREATION');
  return this.companies.submitOrganization(requireBearerSession(authorization),id);
 }
 @Get(':id/affiliations')
 @Header('Cache-Control','private, no-store')
 @Header('X-Robots-Tag','noindex, nofollow')
 list(@Headers('authorization') authorization:unknown,@Param('id') id:unknown){
  on('SERVICES_ENABLE_AFFILIATIONS');
  return this.companies.companyAffiliations(requireBearerSession(authorization),id);
 }
 @Post(':id/affiliation-invites')
 @Header('Cache-Control','private, no-store')
 @Header('X-Robots-Tag','noindex, nofollow')
 invite(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Body() body:unknown){
  on('SERVICES_ENABLE_AFFILIATIONS');
  return this.companies.invite(requireBearerSession(authorization),id,body);
 }
 @Post(':id/affiliations/:affiliationId/end')
 @HttpCode(200)
 @Header('Cache-Control','private, no-store')
 @Header('X-Robots-Tag','noindex, nofollow')
 end(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('affiliationId') affiliationId:unknown){
  on('SERVICES_ENABLE_AFFILIATIONS');
  return this.companies.endFromCompany(requireBearerSession(authorization),id,affiliationId);
 }
 @Put(':id/professionals/:profileId/view')
 @Header('Cache-Control','private, no-store')
 @Header('X-Robots-Tag','noindex, nofollow')
 view(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('profileId') profileId:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  on('SERVICES_ENABLE_COMPANY_PROFESSIONAL_VIEWS');
  return this.companies.setView(requireBearerSession(authorization),id,profileId,match,body);
 }
}

/** Professional side: invitations to my pages and per-company field permissions. */
@Controller('me')
export class OwnAffiliationsController{
 constructor(@Inject(CompaniesService) private readonly companies:CompaniesService){}
 @Get('affiliations')
 @Header('Cache-Control','private, no-store')
 @Header('X-Robots-Tag','noindex, nofollow')
 list(@Headers('authorization') authorization:unknown){
  on('SERVICES_ENABLE_AFFILIATIONS');
  return this.companies.ownAffiliations(requireBearerSession(authorization));
 }
 @Post('affiliations/:id/:action')
 @HttpCode(200)
 @Header('Cache-Control','private, no-store')
 @Header('X-Robots-Tag','noindex, nofollow')
 respond(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('action') action:unknown){
  on('SERVICES_ENABLE_AFFILIATIONS');
  if(action!=='accept'&&action!=='decline'&&action!=='end')throw new NotFoundException('Unavailable');
  return this.companies.respond(requireBearerSession(authorization),id,action);
 }
 @Put('professional-profiles/:id/company-views/:organizationId/permissions')
 @Header('Cache-Control','private, no-store')
 @Header('X-Robots-Tag','noindex, nofollow')
 permissions(@Headers('authorization') authorization:unknown,@Param('id') id:unknown,@Param('organizationId') organizationId:unknown,@Headers('if-match') match:unknown,@Body() body:unknown){
  on('SERVICES_ENABLE_COMPANY_PROFESSIONAL_VIEWS');
  return this.companies.setPermissions(requireBearerSession(authorization),id,organizationId,match,body);
 }
}

/** Public cards of masters inside an ACTIVE company: intersection of both sides' choices only. */
@Controller('organizations')
export class PublicCompanyTeamController{
 constructor(@Inject(CompaniesService) private readonly companies:CompaniesService){}
 @Get(':id/professionals')
 @Header('Cache-Control','public, max-age=60')
 async team(@Param('id') id:unknown){
  on('SERVICES_ENABLE_COMPANY_PROFESSIONAL_VIEWS');
  return {items:await this.companies.publicTeam(id)};
 }
 @Get(':id/professionals/:profile_id')
 @Header('Cache-Control','public, max-age=60')
 async card(@Param('id') id:unknown,@Param('profile_id') profileId:unknown){
  on('SERVICES_ENABLE_COMPANY_PROFESSIONAL_VIEWS');
  const [card]=await this.companies.publicTeam(id,profileId);
  if(!card)throw new NotFoundException('Unavailable');
  return card;
 }
}
