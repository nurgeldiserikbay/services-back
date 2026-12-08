import {Module} from '@nestjs/common';
import {DatabasePool} from '../../platform/database/database.pool.js';
import {PRIVATE_ADMIN_MFA_DEPS,PrivateAdminMfaController} from './admin-mfa-private.controller.js';
import {wirePrivateAdminMfa} from './admin-mfa-private-wiring.js';

type Env=Readonly<Record<string,string|undefined>>;

/**
 * TOTP encryption keys, versioned: ADMIN_TOTP_KEYS="v1:<base64 32 bytes>[,v2:...]".
 * Every listed version is allowlisted; factors sealed under any other version
 * cannot be opened. The current (newest) version is the last one listed.
 * Keys come only from the deployment's secret store via the environment.
 */
export function parseAdminTotpKeys(raw:string|undefined):Map<string,Buffer>{
 const keys=new Map<string,Buffer>();
 for(const part of (raw??'').split(',').map(item=>item.trim()).filter(Boolean)){
  const separator=part.indexOf(':');
  const version=part.slice(0,separator);
  const encoded=part.slice(separator+1);
  if(separator<1||!/^[A-Za-z0-9_-]{1,64}$/.test(version)||keys.has(version)||
     !/^[A-Za-z0-9+/]{43}=$/.test(encoded))
   throw new Error('ADMIN_TOTP_KEYS must be "version:<base64 32-byte key>" entries');
  const key=Buffer.from(encoded,'base64');
  if(key.length!==32||key.toString('base64')!==encoded)
   throw new Error('ADMIN_TOTP_KEYS must be "version:<base64 32-byte key>" entries');
  keys.set(version,key);
 }
 if(keys.size===0||keys.size>16)
  throw new Error('ADMIN_TOTP_KEYS must list between 1 and 16 key versions');
 return keys;
}

export function currentAdminTotpKey(raw:string|undefined):{version:string;key:Buffer}{
 const keys=[...parseAdminTotpKeys(raw)];
 const [version,key]=keys[keys.length-1];
 return {version,key:Buffer.from(key)};
}

/**
 * Admin sign-in step 2: the admin web app (server side) exchanges a fresh
 * account session plus an authenticator code for a 15-minute admin session.
 * The route answers 404 unless SERVICES_ENABLE_ADMIN_MFA_PRIVATE_HTTP=enabled,
 * and then only to callers holding ADMIN_MFA_BFF_KEY; keep it off the public
 * ingress. When enabled, a missing or bad key configuration stops startup.
 */
export function createPrivateAdminMfaDependencies(database:DatabasePool,env:Env=process.env){
 if(env.SERVICES_ENABLE_ADMIN_MFA_PRIVATE_HTTP!=='enabled'){
  // Never reached: the access check refuses every request while disabled.
  return Object.freeze({
   pool:{connect:async()=>{throw new Error('admin_mfa_disabled');}},
   accountSessionPepper:Buffer.alloc(32,1),adminSessionPepper:Buffer.alloc(32,2),
   resolveTotpKey:async()=>null,
  });
 }
 const keys=parseAdminTotpKeys(env.ADMIN_TOTP_KEYS);
 return wirePrivateAdminMfa({
  database,
  accountSessionHmacKey:env.ACCOUNT_SESSION_HMAC_KEY,
  adminSessionHmacKey:env.PLATFORM_ADMIN_SESSION_HMAC_KEY,
  transportKey:env.ADMIN_MFA_BFF_KEY,
  allowedTotpVersions:[...keys.keys()],
  readTotpKey:async version=>{
   const key=keys.get(version);
   return key?Buffer.from(key):null;
  },
 });
}

@Module({
 controllers:[PrivateAdminMfaController],
 providers:[{
  provide:PRIVATE_ADMIN_MFA_DEPS,
  inject:[DatabasePool],
  useFactory:(database:DatabasePool)=>createPrivateAdminMfaDependencies(database),
 }],
})
export class PrivateAdminMfaModule{}
