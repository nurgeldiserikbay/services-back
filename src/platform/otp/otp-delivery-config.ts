import {appendFileSync} from 'node:fs';
import {OtpHttpsGatewayAdapter} from '../../modules/guest-requests/otp-https-gateway.adapter.js';
import {
  DisabledOtpDelivery,validateOtpDeliveryMessage,
  type OtpDeliveryMessage,type OtpDeliveryPort,type OtpDeliveryReceipt,
} from '../../modules/guest-requests/otp-delivery.port.js';
import {requireSecret} from '../../modules/guest-requests/guest-request.security.js';
import {
  DisabledAccountOtpDelivery,type AccountOtpDeliveryPort,
} from '../../modules/identity/account-otp-delivery.port.js';
import {
  AccountOtpTemplateDeliveryAdapter,type PrivateAccountOtpSend,
} from '../../modules/identity/account-otp-template-delivery.adapter.js';
import {
  SmtpGuestOtpDelivery,createSmtpMailer,smtpAccountOtpSend,smtpOtpConfig,
} from './smtp-otp-delivery.js';

/**
 * Single place that decides how OTP codes leave the backend.
 *
 * OTP_DELIVERY_MODE:
 *  - `disabled` (default): fail closed, every OTP route answers 503.
 *  - `https-gateway`: production. Codes are POSTed to a reviewed SMS/email
 *    gateway (see OtpHttpsGatewayAdapter for the wire contract).
 *  - `smtp`: pilot email delivery through any SMTP relay (SMTP_URL,
 *    SMTP_FROM). Email codes only; SMS answers 503 until an SMS provider is
 *    wired, so phone sign-in must stay off in this mode.
 *  - `dev-outbox`: local development only. Codes are appended as JSON lines
 *    to OTP_DEV_OUTBOX_FILE. Refused unless NODE_ENV=development.
 *
 * An unknown mode or an incomplete configuration throws at startup instead of
 * silently falling back, so a misconfigured deployment never boots half-working.
 */
export type OtpDeliveryMode='disabled'|'https-gateway'|'smtp'|'dev-outbox';
type Env=Readonly<Record<string,string|undefined>>;

export const DEFAULT_DEV_OUTBOX_FILE='/tmp/services-dev-otp.jsonl';

export function resolveOtpDeliveryMode(env:Env):OtpDeliveryMode{
  const mode=(env.OTP_DELIVERY_MODE??'disabled').trim()||'disabled';
  if(mode!=='disabled'&&mode!=='https-gateway'&&mode!=='smtp'&&mode!=='dev-outbox')
    throw new Error('OTP_DELIVERY_MODE must be disabled, https-gateway, smtp or dev-outbox');
  if(mode==='dev-outbox'&&env.NODE_ENV!=='development')
    throw new Error('OTP_DELIVERY_MODE=dev-outbox is allowed only with NODE_ENV=development');
  return mode;
}

type GatewayConfig=Readonly<{
  endpoint:string;accountEndpoint:string;host:string;token:string;idempotencySecret:Buffer;
}>;

function gatewayConfig(env:Env):GatewayConfig{
  const endpoint=env.OTP_GATEWAY_ENDPOINT??'';
  const host=env.OTP_GATEWAY_HOST??'';
  const token=env.OTP_GATEWAY_TOKEN??'';
  let idempotencySecret:Buffer;
  try{idempotencySecret=requireSecret(env.OTP_GATEWAY_IDEMPOTENCY_KEY);}
  catch{throw new Error('OTP_GATEWAY_IDEMPOTENCY_KEY must be a base64 32-byte secret');}
  if(!endpoint||!host||!token)
    throw new Error('https-gateway OTP delivery requires OTP_GATEWAY_ENDPOINT, OTP_GATEWAY_HOST and OTP_GATEWAY_TOKEN');
  return {endpoint,accountEndpoint:env.OTP_GATEWAY_ACCOUNT_ENDPOINT||endpoint,host,token,idempotencySecret};
}

/** Development outbox. Never used outside NODE_ENV=development. */
export class DevOutboxOtpDelivery implements OtpDeliveryPort {
  constructor(private readonly file:string){}
  async deliverOtp(message:OtpDeliveryMessage):Promise<OtpDeliveryReceipt>{
    validateOtpDeliveryMessage(message);
    appendDevOutbox(this.file,{
      kind:'guest',channel:message.channel,destination:message.destination,
      purpose:message.purpose,code:message.code,
    });
    return {accepted:true,providerRef:'dev_outbox_only'};
  }
}

function appendDevOutbox(file:string,entry:Record<string,string>):void{
  appendFileSync(file,JSON.stringify({...entry,at:new Date().toISOString()})+'\n',{mode:0o600});
}

export function createGuestOtpDeliveryPort(env:Env=process.env):OtpDeliveryPort{
  const mode=resolveOtpDeliveryMode(env);
  if(mode==='dev-outbox')return new DevOutboxOtpDelivery(env.OTP_DEV_OUTBOX_FILE||DEFAULT_DEV_OUTBOX_FILE);
  if(mode==='smtp'){
    const config=smtpOtpConfig(env);
    return new SmtpGuestOtpDelivery(createSmtpMailer(config),config);
  }
  if(mode==='https-gateway'){
    const config=gatewayConfig(env);
    return new OtpHttpsGatewayAdapter({
      endpoint:config.endpoint,approvedHost:config.host,
      apiToken:config.token,idempotencySecret:config.idempotencySecret,
    });
  }
  return new DisabledOtpDelivery();
}

/**
 * Account sign-in/sign-up codes. The gateway receives an already rendered,
 * localized message {channel,destination,subject,text} and must answer
 * HTTP 202 {accepted:true,providerRef}.
 */
export function createAccountOtpDeliveryPort(
  env:Env=process.env,transport:typeof fetch=fetch,
):AccountOtpDeliveryPort{
  const mode=resolveOtpDeliveryMode(env);
  if(mode==='disabled')return new DisabledAccountOtpDelivery();
  // The template adapter needs its own key for provider-side deduplication.
  let deliveryKey:Buffer;
  if(mode==='dev-outbox'){
    deliveryKey=Buffer.alloc(32,7);
    const file=env.OTP_DEV_OUTBOX_FILE||DEFAULT_DEV_OUTBOX_FILE;
    const send:PrivateAccountOtpSend=async message=>{
      appendDevOutbox(file,{
        kind:'account',channel:message.channel,destination:message.destination,
        text:message.text,
      });
      return {accepted:true,providerRef:'dev_outbox_only'};
    };
    return new AccountOtpTemplateDeliveryAdapter(send,deliveryKey);
  }
  if(mode==='smtp'){
    const config=smtpOtpConfig(env);
    let key:Buffer;
    try{key=requireSecret(env.OTP_SMTP_IDEMPOTENCY_KEY);}
    catch{throw new Error('OTP_SMTP_IDEMPOTENCY_KEY must be a base64 32-byte secret');}
    return new AccountOtpTemplateDeliveryAdapter(
      smtpAccountOtpSend(createSmtpMailer(config),config),key);
  }
  const config=gatewayConfig(env);
  const url=new URL(config.accountEndpoint);
  if(url.protocol!=='https:'||url.hostname.toLowerCase()!==config.host)
    throw new Error('OTP_GATEWAY_ACCOUNT_ENDPOINT must be https on OTP_GATEWAY_HOST');
  const send:PrivateAccountOtpSend=async(message,idempotencyKey)=>{
    const response=await transport(url.toString(),{
      method:'POST',
      headers:{
        'content-type':'application/json',accept:'application/json',
        authorization:'Bearer '+config.token,'cache-control':'no-store',
        'idempotency-key':idempotencyKey,
      },
      body:JSON.stringify({
        channel:message.channel,destination:message.destination,
        subject:message.subject,text:message.text,
      }),
      redirect:'error',signal:AbortSignal.timeout(5_000),
    });
    if(response.status!==202)throw new Error('otp_gateway_unavailable');
    const text=await response.text();
    if(text.length>512)throw new Error('otp_gateway_unavailable');
    return JSON.parse(text) as unknown;
  };
  return new AccountOtpTemplateDeliveryAdapter(send,config.idempotencySecret);
}
