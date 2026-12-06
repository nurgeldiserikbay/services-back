import {Module} from '@nestjs/common';
import {DatabasePool} from '../../platform/database/database.pool.js';
import {AccountOtpSignInService} from './account-otp-sign-in.service.js';
import {AccountLoginPrivateController} from './account-login-private.controller.js';
import {AccountOtpDispatchPrivateController} from './account-otp-dispatch-private.controller.js';
import {AccountOtpDispatchService} from './account-otp-dispatch.service.js';
import {createAccountOtpDeliveryPort} from '../../platform/otp/otp-delivery-config.js';

@Module({
 controllers:[AccountLoginPrivateController,AccountOtpDispatchPrivateController],
 providers:[{
  provide:AccountOtpDispatchService,
  inject:[DatabasePool],
  // Delivery mode comes from OTP_DELIVERY_MODE (disabled by default).
  useFactory:(db:DatabasePool)=>new AccountOtpDispatchService(db,createAccountOtpDeliveryPort()),
 },{
  provide:AccountOtpSignInService,
  inject:[DatabasePool],
  useFactory:(db:DatabasePool)=>new AccountOtpSignInService(db),
 }],
})
export class AccountLoginPrivateModule{}
