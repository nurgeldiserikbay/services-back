import {Body,Controller,Header,Headers,HttpCode,Inject,Param,Post,Get,NotFoundException} from '@nestjs/common';
import {requireBearerSession} from '../requests/seller-inbox.contract.js';
import {AccountBearerSessionService} from './account-bearer-session.service.js';

@Controller('account/requests')
export class AccountCustomerReviewController{
 constructor(@Inject(AccountBearerSessionService)
  private readonly account:AccountBearerSessionService){}

 @Get(':id/review-eligibility')
 @Header('Cache-Control','private, no-store, max-age=0')
 @Header('Pragma','no-cache')
 @Header('X-Content-Type-Options','nosniff')
 @Header('Referrer-Policy','no-referrer')
 @Header('X-Robots-Tag','noindex, nofollow')
 @Header('Vary','Authorization')
 async eligibility(@Headers('authorization') authorization:unknown,@Param('id') requestId:string){
  if(process.env.SERVICES_ENABLE_CUSTOMER_REVIEW_HTTP!=='enabled'||process.env.SERVICES_ENABLE_CUSTOMER_REVIEW_ELIGIBILITY_HTTP!=='enabled')throw new NotFoundException();
  return this.account.ownReviewEligibility(requireBearerSession(authorization),requestId);
 }

 @Post(':id/reviews')
 @HttpCode(201)
 @Header('Cache-Control','private, no-store, max-age=0')
 @Header('Pragma','no-cache')
 @Header('X-Content-Type-Options','nosniff')
 @Header('Referrer-Policy','no-referrer')
 @Header('X-Robots-Tag','noindex, nofollow')
 async submit(@Headers('authorization') authorization:unknown,
  @Param('id') requestId:string,@Body() body:unknown){
  if(process.env.SERVICES_ENABLE_CUSTOMER_REVIEW_HTTP!=='enabled')
   throw new NotFoundException();
  const token=requireBearerSession(authorization);
  return this.account.submitOwnReview(token,requestId,body);
 }
}
