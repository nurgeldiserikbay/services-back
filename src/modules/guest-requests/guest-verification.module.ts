import {Module} from '@nestjs/common';
import {GuestCancelHttpController} from '../requests/guest-cancel-http.controller.js';
import {GuestCancellationService} from '../requests/guest-cancel.service.js';
import {GuestChallengeProofRepository} from './guest-challenge-proof.repository.js';
import {GuestChallengeVerificationService} from './guest-challenge-verification.service.js';
import {GuestChallengeIssuanceService} from './guest-challenge-issuance.service.js';
import {GuestOtpDispatchService} from './guest-otp-dispatch.service.js';
import {OtpDeliveryService} from './otp-delivery.service.js';
import {createGuestOtpDeliveryPort} from '../../platform/otp/otp-delivery-config.js';
import {GuestRequestService} from './guest-request.service.js';
import {GuestVerifiedRequestFlow} from './guest-verified-request.flow.js';
import {GuestRequestStatusService} from './guest-request-status.service.js';
import {GuestRequestStatusHttpController} from './guest-request-status-http.controller.js';
import {GuestCreateHttpController} from './guest-create-http.controller.js';
import {GuestOtpHttpController} from './guest-otp-http.controller.js';
import {GuestScheduleAccessHttpController} from './guest-schedule-access-http.controller.js';
import {GuestCompletionHttpController} from './guest-completion-http.controller.js';
import {GuestCompletionService} from '../requests/guest-completion.service.js';

/** Guest HTTP routes are disabled by default; explicit deployment gates required. */
@Module({
  controllers:[GuestRequestStatusHttpController,GuestCreateHttpController,GuestOtpHttpController,
    GuestScheduleAccessHttpController,GuestCancelHttpController,GuestCompletionHttpController],
  providers:[
    GuestCancellationService,GuestCompletionService,
    GuestChallengeProofRepository,GuestChallengeVerificationService,
    GuestChallengeIssuanceService,GuestOtpDispatchService,
    GuestRequestService,GuestVerifiedRequestFlow,GuestRequestStatusService,
    // Delivery mode comes from OTP_DELIVERY_MODE (disabled by default).
    {provide:OtpDeliveryService,useFactory:()=>new OtpDeliveryService(createGuestOtpDeliveryPort())},
  ],
  exports:[GuestChallengeVerificationService,GuestChallengeIssuanceService,GuestOtpDispatchService,GuestRequestService,GuestVerifiedRequestFlow,GuestRequestStatusService],
})
export class GuestVerificationModule {}
