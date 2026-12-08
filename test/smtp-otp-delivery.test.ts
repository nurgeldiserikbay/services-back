import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomBytes,randomUUID} from 'node:crypto';
import {
  createAccountOtpDeliveryPort,createGuestOtpDeliveryPort,resolveOtpDeliveryMode,
} from '../src/platform/otp/otp-delivery-config.js';
import {
  SmtpGuestOtpDelivery,smtpAccountOtpSend,smtpOtpConfig,type SmtpMailer,
} from '../src/platform/otp/smtp-otp-delivery.js';
import {AccountOtpTemplateDeliveryAdapter} from '../src/modules/identity/account-otp-template-delivery.adapter.js';
import {ACCOUNT_OTP_TTL_SECONDS} from '../src/modules/identity/account-otp-proof.js';

const env={
  OTP_DELIVERY_MODE:'smtp',
  SMTP_URL:'smtps://mailer:p%40ss@smtp.example.kz:465',
  SMTP_FROM:'Services <no-reply@example.kz>',
  OTP_SMTP_IDEMPOTENCY_KEY:randomBytes(32).toString('base64'),
};
type Mail=Parameters<SmtpMailer['sendMail']>[0];
function recorder(fail=false){
  const sent:Mail[]=[];
  const mailer:SmtpMailer={async sendMail(mail){
    if(fail)throw new Error('550 mailbox user@example.kz unavailable');
    sent.push(mail);return {};
  }};
  return {sent,mailer};
}

test('smtp mode is accepted and needs a complete configuration',()=>{
  assert.equal(resolveOtpDeliveryMode({OTP_DELIVERY_MODE:'smtp'}),'smtp');
  assert.ok(createGuestOtpDeliveryPort(env) instanceof SmtpGuestOtpDelivery);
  assert.ok(createAccountOtpDeliveryPort(env) instanceof AccountOtpTemplateDeliveryAdapter);
  assert.throws(()=>createGuestOtpDeliveryPort({...env,SMTP_URL:''}),/SMTP_URL/);
  assert.throws(()=>createGuestOtpDeliveryPort({...env,SMTP_URL:'https://smtp.example.kz'}),/smtps/);
  assert.throws(()=>createGuestOtpDeliveryPort({...env,SMTP_FROM:'nobody'}),/SMTP_FROM/);
  assert.throws(()=>createAccountOtpDeliveryPort({...env,OTP_SMTP_IDEMPOTENCY_KEY:'short'}),/OTP_SMTP_IDEMPOTENCY_KEY/);
});

test('account codes go out as a localized email with a stable Message-ID',async()=>{
  const {sent,mailer}=recorder();
  const config=smtpOtpConfig(env);
  const port=new AccountOtpTemplateDeliveryAdapter(smtpAccountOtpSend(mailer,config),randomBytes(32));
  const message={channel:'EMAIL' as const,purpose:'SIGN_IN' as const,locale:'ru' as const,
    destination:'user@example.kz',code:'123456',expiresInSeconds:ACCOUNT_OTP_TTL_SECONDS,challengeId:randomUUID()};
  const receipt=await port.deliver(message);
  assert.equal(receipt.accepted,true);
  assert.match(receipt.providerRef??'',/^smtp_[A-Za-z0-9_-]{32}$/);
  await port.deliver(message);
  assert.equal(sent.length,2);
  assert.equal(sent[0].to,'user@example.kz');
  assert.equal(sent[0].from,'Services <no-reply@example.kz>');
  assert.match(sent[0].subject,/код подтверждения входа/);
  assert.match(sent[0].text,/123456/);
  assert.equal(sent[0].messageId,sent[1].messageId);
  assert.match(sent[0].messageId,/^<smtp_[A-Za-z0-9_-]+@example\.kz>$/);
});

test('account SMS is refused in smtp mode and SMTP errors stay generic',async()=>{
  const config=smtpOtpConfig(env);
  const ok=recorder();
  const port=new AccountOtpTemplateDeliveryAdapter(smtpAccountOtpSend(ok.mailer,config),randomBytes(32));
  await assert.rejects(port.deliver({channel:'SMS',purpose:'SIGN_IN',locale:'kk',destination:'+77011234567',
    code:'123456',expiresInSeconds:ACCOUNT_OTP_TTL_SECONDS,challengeId:randomUUID()}),
  (error:Error)=>!/77011234567/.test(error.message));
  assert.equal(ok.sent.length,0);
  const bad=recorder(true);
  const failing=new AccountOtpTemplateDeliveryAdapter(smtpAccountOtpSend(bad.mailer,config),randomBytes(32));
  await assert.rejects(failing.deliver({channel:'EMAIL',purpose:'SIGN_UP',locale:'kk',destination:'user@example.kz',
    code:'654321',expiresInSeconds:ACCOUNT_OTP_TTL_SECONDS,challengeId:randomUUID()}),
  (error:Error)=>!/example\.kz/.test(error.message));
});

test('guest request codes are emailed; guest SMS fails closed',async()=>{
  const {sent,mailer}=recorder();
  const port=new SmtpGuestOtpDelivery(mailer,smtpOtpConfig(env));
  const receipt=await port.deliverOtp({channel:'email',destination:'guest@example.kz',code:'111222',
    purpose:'CREATE_REQUEST',expiresInSeconds:300,locale:'kk',challengeId:randomUUID()});
  assert.equal(receipt.accepted,true);
  assert.match(sent[0].text,/111222/);
  assert.match(sent[0].text,/5 минут/);
  await assert.rejects(port.deliverOtp({channel:'sms',destination:'+77011234567',code:'111222',
    purpose:'CREATE_REQUEST',expiresInSeconds:300,locale:'ru'}));
  assert.equal(sent.length,1);
  const failing=new SmtpGuestOtpDelivery(recorder(true).mailer,smtpOtpConfig(env));
  await assert.rejects(failing.deliverOtp({channel:'email',destination:'guest@example.kz',code:'111222',
    purpose:'MANAGE_SCHEDULE',expiresInSeconds:300,locale:'ru'}),(error:Error)=>!/example\.kz/.test(error.message));
});
