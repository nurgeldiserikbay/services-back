import assert from 'node:assert/strict';
import {test} from 'node:test';
import {mkdtempSync,readFileSync} from 'node:fs';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {randomBytes,randomUUID} from 'node:crypto';
import {
  createAccountOtpDeliveryPort,createGuestOtpDeliveryPort,resolveOtpDeliveryMode,
  DevOutboxOtpDelivery,
} from '../src/platform/otp/otp-delivery-config.js';
import {DisabledOtpDelivery} from '../src/modules/guest-requests/otp-delivery.port.js';
import {OtpHttpsGatewayAdapter} from '../src/modules/guest-requests/otp-https-gateway.adapter.js';
import {DisabledAccountOtpDelivery} from '../src/modules/identity/account-otp-delivery.port.js';
import {OtpDeliveryService} from '../src/modules/guest-requests/otp-delivery.service.js';

const key=()=>randomBytes(32).toString('base64');
const gatewayEnv={
  OTP_DELIVERY_MODE:'https-gateway',
  OTP_GATEWAY_ENDPOINT:'https://otp.example.kz/v1/otp',
  OTP_GATEWAY_HOST:'otp.example.kz',
  OTP_GATEWAY_TOKEN:'t'.repeat(40),
  OTP_GATEWAY_IDEMPOTENCY_KEY:key(),
};

test('OTP delivery is disabled by default and fails closed',()=>{
  assert.equal(resolveOtpDeliveryMode({}),'disabled');
  assert.ok(createGuestOtpDeliveryPort({}) instanceof DisabledOtpDelivery);
  assert.ok(createAccountOtpDeliveryPort({}) instanceof DisabledAccountOtpDelivery);
  assert.equal(new OtpDeliveryService(createGuestOtpDeliveryPort({})).isProviderAttached(),false);
});

test('unknown mode and dev outbox outside development are refused',()=>{
  assert.throws(()=>resolveOtpDeliveryMode({OTP_DELIVERY_MODE:'console'}),/OTP_DELIVERY_MODE must be/);
  assert.throws(()=>resolveOtpDeliveryMode({OTP_DELIVERY_MODE:'dev-outbox',NODE_ENV:'production'}),/only with NODE_ENV=development/);
  assert.throws(()=>resolveOtpDeliveryMode({OTP_DELIVERY_MODE:'dev-outbox'}),/only with NODE_ENV=development/);
});

test('https gateway mode requires complete configuration',()=>{
  const port=createGuestOtpDeliveryPort(gatewayEnv);
  assert.ok(port instanceof OtpHttpsGatewayAdapter);
  assert.equal(new OtpDeliveryService(port).isProviderAttached(),true);
  assert.throws(()=>createGuestOtpDeliveryPort({...gatewayEnv,OTP_GATEWAY_TOKEN:''}),/requires OTP_GATEWAY_ENDPOINT/);
  assert.throws(()=>createGuestOtpDeliveryPort({...gatewayEnv,OTP_GATEWAY_IDEMPOTENCY_KEY:'short'}),/IDEMPOTENCY_KEY/);
  assert.throws(()=>createAccountOtpDeliveryPort({...gatewayEnv,OTP_GATEWAY_ACCOUNT_ENDPOINT:'https://evil.example.com/v1/x'}),/must be https on OTP_GATEWAY_HOST/);
});

test('dev outbox records guest and account codes locally',async()=>{
  const file=join(mkdtempSync(join(tmpdir(),'otp-')),'outbox.jsonl');
  const env={OTP_DELIVERY_MODE:'dev-outbox',NODE_ENV:'development',OTP_DEV_OUTBOX_FILE:file};
  const guest=createGuestOtpDeliveryPort(env);
  assert.ok(guest instanceof DevOutboxOtpDelivery);
  await guest.deliverOtp({channel:'email',destination:'a@example.test',code:'123456',
    purpose:'CREATE_REQUEST',expiresInSeconds:300,locale:'ru'});
  const account=createAccountOtpDeliveryPort(env);
  const receipt=await account.deliver({challengeId:randomUUID(),channel:'EMAIL',purpose:'SIGN_IN',
    destination:'b@example.test',code:'654321',expiresInSeconds:300,locale:'ru'});
  assert.equal(receipt.accepted,true);
  const lines=readFileSync(file,'utf8').trim().split('\n').map(x=>JSON.parse(x));
  assert.equal(lines[0].code,'123456');
  assert.match(lines[1].text,/654321/);
});

test('account gateway posts rendered message and accepts only 202 receipts',async()=>{
  const calls:Array<{url:string;body:string;headers:Record<string,string>}>=[];
  const ok=(async(url:string,init:RequestInit)=>{
    calls.push({url,body:String(init.body),headers:init.headers as Record<string,string>});
    return new Response(JSON.stringify({accepted:true,providerRef:'provider_ref_1'}),{status:202});
  }) as unknown as typeof fetch;
  const port=createAccountOtpDeliveryPort(gatewayEnv,ok);
  const message={challengeId:randomUUID(),channel:'SMS' as const,purpose:'SIGN_UP' as const,
    destination:'+77011234567',code:'111222',expiresInSeconds:300,locale:'kk' as const};
  assert.deepEqual(await port.deliver(message),{accepted:true,providerRef:'provider_ref_1'});
  assert.equal(calls[0]!.url,'https://otp.example.kz/v1/otp');
  assert.match(JSON.parse(calls[0]!.body).text,/111222/);
  assert.equal(calls[0]!.headers.authorization,'Bearer '+'t'.repeat(40));
  const failing=(async()=>new Response('{}',{status:500})) as unknown as typeof fetch;
  await assert.rejects(createAccountOtpDeliveryPort(gatewayEnv,failing).deliver(message));
});
