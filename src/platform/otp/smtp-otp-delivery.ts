import {createHash} from 'node:crypto';
import nodemailer from 'nodemailer';
import {
  validateOtpDeliveryMessage,
  type OtpDeliveryMessage,type OtpDeliveryPort,type OtpDeliveryReceipt,
} from '../../modules/guest-requests/otp-delivery.port.js';
import {OtpDeliveryUnavailable} from '../../modules/guest-requests/otp-delivery.port.js';
import type {PrivateAccountOtpSend} from '../../modules/identity/account-otp-template-delivery.adapter.js';

type Env=Readonly<Record<string,string|undefined>>;

/**
 * Minimal mail transport contract, so tests can stub SMTP without a server.
 * Only `sendMail` is used; never log its arguments (they contain the code).
 */
export type SmtpMailer={
  sendMail(mail:Readonly<{
    from:string;to:string;subject:string;text:string;messageId:string;
    headers:Record<string,string>;
  }>):Promise<unknown>;
};

export type SmtpOtpConfig=Readonly<{
  url:string;from:string;
}>;

const EMAIL=/^[^\s@<>()",;:\\]{1,64}@[A-Za-z0-9.-]{1,253}$/;
const FROM=/^(?:[^<>\r\n"]{1,80} )?<[^\s@<>]{1,64}@[A-Za-z0-9.-]{1,253}>$|^[^\s@<>]{1,64}@[A-Za-z0-9.-]{1,253}$/;

/**
 * SMTP settings. SMTP_URL carries host, port and credentials, e.g.
 * smtps://user:password@smtp.example.com:465. Plain smtp:// is accepted only
 * together with STARTTLS (requireTLS), so codes never cross the network in clear.
 */
export function smtpOtpConfig(env:Env):SmtpOtpConfig{
  const raw=env.SMTP_URL??'';
  const from=(env.SMTP_FROM??'').trim();
  let url:URL;
  try{url=new URL(raw);}catch{throw new Error('smtp OTP delivery requires SMTP_URL (smtps://user:password@host:465)');}
  if(url.protocol!=='smtps:'&&url.protocol!=='smtp:')
    throw new Error('SMTP_URL must use smtps:// or smtp:// (STARTTLS)');
  if(!url.hostname)throw new Error('SMTP_URL must name a host');
  if(!FROM.test(from))
    throw new Error('smtp OTP delivery requires SMTP_FROM, e.g. "Services <no-reply@example.kz>"');
  return {url:url.toString(),from};
}

export function createSmtpMailer(config:SmtpOtpConfig):SmtpMailer{
  const url=new URL(config.url);
  const secure=url.protocol==='smtps:';
  return nodemailer.createTransport({
    host:url.hostname,
    port:url.port?Number(url.port):secure?465:587,
    secure,
    requireTLS:!secure,
    auth:url.username?{
      user:decodeURIComponent(url.username),
      pass:decodeURIComponent(url.password),
    }:undefined,
    connectionTimeout:5_000,greetingTimeout:5_000,socketTimeout:8_000,
    tls:{minVersion:'TLSv1.2'},
  }) as unknown as SmtpMailer;
}

function senderDomain(from:string):string{
  const match=/@([A-Za-z0-9.-]+)>?$/.exec(from);
  return match?match[1]:'localhost';
}

function providerRef(idempotencyKey:string):string{
  return 'smtp_'+createHash('sha256').update(idempotencyKey).digest('base64url').slice(0,32);
}

/**
 * Account codes: the template adapter has already rendered a localized
 * subject/text. SMS is refused here until an SMS provider is wired.
 */
export function smtpAccountOtpSend(mailer:SmtpMailer,config:SmtpOtpConfig):PrivateAccountOtpSend{
  return async(message,idempotencyKey)=>{
    if(message.channel!=='EMAIL'||!message.subject||!EMAIL.test(message.destination))
      throw new Error('smtp_channel_unsupported');
    await mailer.sendMail({
      from:config.from,to:message.destination,subject:message.subject,text:message.text,
      // Stable Message-ID lets the relay and mailbox drop a duplicate retry.
      messageId:'<'+providerRef(idempotencyKey)+'@'+senderDomain(config.from)+'>',
      headers:{'Auto-Submitted':'auto-generated','X-Auto-Response-Suppress':'All'},
    });
    return {accepted:true,providerRef:providerRef(idempotencyKey)};
  };
}

const GUEST_PURPOSE:Record<OtpDeliveryMessage['purpose'],{ru:string;kk:string}>={
  CREATE_REQUEST:{ru:'подтверждения заявки',kk:'өтінімді растау'},
  MANAGE_SCHEDULE:{ru:'управления записью',kk:'жазылуды басқару'},
  COMPLETE_REQUEST:{ru:'завершения заявки',kk:'өтінімді аяқтау'},
};

export function renderGuestOtpEmail(message:OtpDeliveryMessage):{subject:string;text:string}{
  const purpose=GUEST_PURPOSE[message.purpose][message.locale];
  const minutes=Math.max(1,Math.round(message.expiresInSeconds/60));
  return message.locale==='kk'
    ?{subject:'Services — растау коды',
      text:`Services: ${purpose} коды — ${message.code}. Код ${minutes} минут жарамды. Оны ешкімге айтпаңыз.`}
    :{subject:'Services — код подтверждения',
      text:`Services: код для ${purpose} — ${message.code}. Код действителен ${minutes} мин. Никому его не сообщайте.`};
}

/** Guest request codes sent by email; SMS fails closed in this mode. */
export class SmtpGuestOtpDelivery implements OtpDeliveryPort{
  constructor(private readonly mailer:SmtpMailer,private readonly config:SmtpOtpConfig){}
  async deliverOtp(message:OtpDeliveryMessage,signal?:AbortSignal):Promise<OtpDeliveryReceipt>{
    try{
      validateOtpDeliveryMessage(message);
      if(message.channel!=='email'||!EMAIL.test(message.destination))
        throw new OtpDeliveryUnavailable();
      if(signal?.aborted)throw new OtpDeliveryUnavailable();
      const {subject,text}=renderGuestOtpEmail(message);
      const key=message.challengeId??createHash('sha256')
        .update(message.destination+'\0'+message.code).digest('hex');
      const ref=providerRef('guest:'+key);
      await this.mailer.sendMail({
        from:this.config.from,to:message.destination,subject,text,
        messageId:'<'+ref+'@'+senderDomain(this.config.from)+'>',
        headers:{'Auto-Submitted':'auto-generated','X-Auto-Response-Suppress':'All'},
      });
      return {accepted:true,providerRef:ref};
    }catch{
      // SMTP errors can echo the recipient address; never pass them on.
      throw new OtpDeliveryUnavailable();
    }
  }
}
