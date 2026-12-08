import {
 Controller,Get,Header,Headers,HttpCode,Inject,Param,Post,UnauthorizedException,
} from '@nestjs/common';
import {PlatformModerationQueueService} from './admin-moderation-queue.service.js';

function requireServerCaller(origin:unknown,fetchSite:unknown):void{
 // Private BFF-only API: a browser-originated call is refused outright.
 if(origin!==undefined&&origin!==null||
    fetchSite!==undefined&&fetchSite!==null&&fetchSite!=='none')
  throw new UnauthorizedException('Authentication required');
}

/** Moderation queue: see open cases nobody has taken, and take one. */
@Controller('admin/moderation')
export class PlatformModerationQueueController{
 constructor(@Inject(PlatformModerationQueueService)
  private readonly service:PlatformModerationQueueService){}

 @Get('queue')
 @Header('Cache-Control','private, no-store, max-age=0')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 @Header('Referrer-Policy','no-referrer')
 @Header('Vary','Authorization')
 @Header('X-Content-Type-Options','nosniff')
 queue(@Headers('authorization') authorization:unknown,
  @Headers('origin') origin:unknown,@Headers('sec-fetch-site') fetchSite:unknown){
  requireServerCaller(origin,fetchSite);
  return this.service.queue(authorization);
 }

 @Post('cases/:id/claim')
 @HttpCode(200)
 @Header('Cache-Control','private, no-store, max-age=0')
 @Header('Pragma','no-cache')
 @Header('X-Robots-Tag','noindex, nofollow')
 @Header('Referrer-Policy','no-referrer')
 @Header('Vary','Authorization')
 @Header('X-Content-Type-Options','nosniff')
 claim(@Headers('authorization') authorization:unknown,
  @Headers('origin') origin:unknown,@Headers('sec-fetch-site') fetchSite:unknown,
  @Param('id') id:unknown){
  requireServerCaller(origin,fetchSite);
  return this.service.claim(authorization,id);
 }
}
