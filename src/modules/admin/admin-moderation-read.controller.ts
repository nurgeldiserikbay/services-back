import {Controller,Get,Header,Headers,Inject,Param,UnauthorizedException} from '@nestjs/common';
import {PlatformModerationReadService} from './admin-moderation-read.service.js';

/** Private BFF-only endpoint; never expose administrator bearer in browser. */
@Controller('admin/moderation')
export class PlatformModerationReadController{
 constructor(@Inject(PlatformModerationReadService) private readonly service:PlatformModerationReadService){}
 @Get('reviews')
 @Header('Cache-Control','private, no-store, max-age=0')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 @Header('Referrer-Policy','no-referrer')
 @Header('Vary','Authorization')
 @Header('X-Content-Type-Options','nosniff')
 listReviews(@Headers('authorization') bearer:unknown,@Headers('origin') origin:unknown,@Headers('sec-fetch-site') fetchSite:unknown){
  if(origin!==undefined&&origin!==null||fetchSite!==undefined&&fetchSite!==null&&fetchSite!=='none')throw new UnauthorizedException('Authentication required');
  return this.service.offerDetail(bearer,id);
 }
 @Get('cases/:id/offer-detail')
 @Header('Cache-Control','private, no-store, max-age=0')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 @Header('Referrer-Policy','no-referrer')
 @Header('Vary','Authorization')
 @Header('X-Content-Type-Options','nosniff')
 offerDetail(@Headers('authorization') bearer:unknown,@Headers('origin') origin:unknown,@Headers('sec-fetch-site') fetchSite:unknown,@Param('id') id:unknown){
  if(origin!==undefined&&origin!==null||fetchSite!==undefined&&fetchSite!==null&&fetchSite!=='none')throw new UnauthorizedException('Authentication required');
  return this.service.offerDetail(bearer,id);
 }
 @Get('cases')
 @Header('Cache-Control','private, no-store, max-age=0')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 @Header('Referrer-Policy','no-referrer')
 @Header('Vary','Authorization')
 @Header('X-Content-Type-Options','nosniff')
 list(@Headers('authorization') bearer:unknown){
  return this.service.list(bearer);
 }
}
