import {Module} from '@nestjs/common';
import {OwnAffiliationsController,OwnCompaniesController,PublicCompanyTeamController} from './companies.controller.js';
import {CompaniesService} from './companies.service.js';

@Module({
 controllers:[OwnCompaniesController,OwnAffiliationsController,PublicCompanyTeamController],
 providers:[CompaniesService],
})
export class CompaniesModule{}
