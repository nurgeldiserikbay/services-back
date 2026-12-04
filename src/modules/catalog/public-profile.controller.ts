import { Inject, Controller, Get, Header, Param, NotFoundException } from '@nestjs/common';
import { requirePublicSlug, requirePublicUuid } from './public-profile-contract.js';
import { PublicProfileRepository } from './public-profile.repository.js';

@Controller()
export class PublicProfileController {
  constructor(@Inject(PublicProfileRepository) private readonly profiles: PublicProfileRepository) {}

  @Get('sellers/:kind/:id/reviews')
  @Header('Cache-Control','no-store')
  @Header('X-Content-Type-Options','nosniff')
  async reviews(@Param('kind') kind:string,@Param('id') id:string) {
    if(process.env.SERVICES_ENABLE_PUBLIC_REVIEWS_HTTP!=='enabled')throw new NotFoundException();
    return {items:await this.profiles.reviews(kind,id)};
  }

  @Get('professionals/:slug')
  @Header('Cache-Control','public, max-age=30')
  professional(@Param('slug') slug: string) {
    return this.profiles.professional(requirePublicSlug(slug));
  }

  @Get('organizations/:id')
  @Header('Cache-Control','public, max-age=30')
  organization(@Param('id') id: string) {
    return this.profiles.organization(requirePublicUuid(id));
  }
}
