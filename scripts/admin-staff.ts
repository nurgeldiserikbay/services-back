/**
 * Platform staff provisioning (run by whoever operates the deployment).
 *
 *   npm run admin:staff -- add <email> <owner|admin|operator|auditor>
 *       Makes an existing account (the person signs in on the site once
 *       first) platform staff, gives it the moderation-queue grant and prints
 *       an authenticator (TOTP) secret + otpauth:// link to scan.
 *   npm run admin:staff -- activate <email> <6-digit code>
 *       Confirms the authenticator by one current code. Admin sign-in
 *       works only after this.
 *   npm run admin:staff -- reset-totp <email>
 *       Replaces a lost authenticator (new secret, needs activate again).
 *   npm run admin:staff -- disable <email>
 *       Turns staff access off and revokes its admin sessions.
 *   npm run admin:staff -- list
 *
 * Needs DATABASE_URL and ADMIN_TOTP_KEYS (same value as the API server).
 * Prints the TOTP secret once; it is stored only encrypted.
 */
import 'reflect-metadata';
import {randomBytes} from 'node:crypto';
import {Client} from 'pg';
import {sealAdminTotpSecret} from '../src/modules/admin/admin-totp-secret.js';
import {activateProvisionedAdminTotp} from '../src/modules/admin/admin-totp-activation.js';
import {currentAdminTotpKey,parseAdminTotpKeys} from '../src/modules/admin/admin-mfa-private.module.js';
import {MODERATION_QUEUE_SCOPE} from '../src/modules/admin/admin-moderation-queue.service.js';

const ROLES=new Set(['owner','admin','operator','auditor']);
const ISSUER='Services Admin';

export function base32(bytes:Buffer):string{
 const alphabet='ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
 let bits=0,value=0,out='';
 for(const byte of bytes){
  value=(value<<8)|byte;bits+=8;
  while(bits>=5){out+=alphabet[(value>>>(bits-5))&31];bits-=5;}
 }
 if(bits>0)out+=alphabet[(value<<(5-bits))&31];
 return out;
}

function usage():never{
 console.error('usage: admin-staff.ts add <email> <role> | activate <email> <code> | reset-totp <email> | disable <email> | list');
 process.exit(2);
}

async function staffByEmail(db:Client,email:string):Promise<{staff_id:string|null;user_id:string}>{
 const user=await db.query<{user_id:string;staff_id:string|null;status:string}>(`
  SELECT u.id::text AS user_id,u.status::text AS status,s.id::text AS staff_id
  FROM users u LEFT JOIN platform_admin_staff s ON s.user_id=u.id
  WHERE lower(u.email)=lower($1)`,[email]);
 const row=user.rows[0];
 if(!row)throw new Error('No account with this email. Ask the person to sign in on the site once, then run this again.');
 if(row.status!=='ACTIVE')throw new Error('This account is not active.');
 return row;
}

async function provisionTotp(db:Client,staffId:string,email:string):Promise<void>{
 const {version,key}=currentAdminTotpKey(process.env.ADMIN_TOTP_KEYS);
 const secret=randomBytes(20);
 const sealed=sealAdminTotpSecret(secret,staffId,key);
 await db.query(`
  INSERT INTO platform_admin_totp_factors(staff_id,encrypted_secret,key_version)
  VALUES ($1::uuid,$2,$3)
  ON CONFLICT (staff_id) DO UPDATE SET encrypted_secret=EXCLUDED.encrypted_secret,
   key_version=EXCLUDED.key_version,created_at=now(),activated_at=NULL,disabled_at=NULL`,
 [staffId,sealed,version]);
 // A new factor must not inherit the replay watermark of a lost device's codes.
 await db.query('DELETE FROM platform_admin_totp_replay WHERE staff_id=$1::uuid',[staffId]);
 await db.query("UPDATE platform_admin_sessions SET revoked_at=now() WHERE staff_id=$1::uuid AND revoked_at IS NULL",[staffId]);
 const encoded=base32(secret);
 const label=encodeURIComponent(ISSUER+':'+email);
 console.log('Authenticator secret (shown once): '+encoded);
 console.log('otpauth://totp/'+label+'?secret='+encoded+'&issuer='+encodeURIComponent(ISSUER)+'&algorithm=SHA1&digits=6&period=30');
 console.log('Scan it in Google Authenticator / 1Password / Aegis, then run: activate '+email+' <code>');
 secret.fill(0);
}

async function main(){
 const [command,email,arg]=process.argv.slice(2);
 const url=process.env.DATABASE_URL;
 if(!url)throw new Error('DATABASE_URL is required');
 if(command!=='list'&&!email)usage();
 const db=new Client({connectionString:url});
 await db.connect();
 try{
  if(command==='list'){
   const rows=await db.query<{email:string;role:string;state:string;grants:string}>(`
    SELECT COALESCE(u.email,u.phone,u.id::text) AS email,s.role,
     CASE WHEN s.disabled_at IS NOT NULL THEN 'disabled'
      WHEN f.activated_at IS NOT NULL AND f.disabled_at IS NULL THEN 'active'
      ELSE 'awaiting authenticator' END AS state,
     (SELECT count(*) FROM platform_admin_grants g WHERE g.staff_id=s.id)::text AS grants
    FROM platform_admin_staff s JOIN users u ON u.id=s.user_id
    LEFT JOIN platform_admin_totp_factors f ON f.staff_id=s.id ORDER BY s.created_at`);
   if(!rows.rows.length)console.log('No staff yet.');
   for(const r of rows.rows)console.log(r.email.padEnd(36)+' '+r.role.padEnd(9)+' '+r.state.padEnd(24)+' grants:'+r.grants);
   return;
  }
  if(command==='add'){
   if(!arg||!ROLES.has(arg))usage();
   parseAdminTotpKeys(process.env.ADMIN_TOTP_KEYS);
   await db.query('BEGIN');
   try{
    const found=await staffByEmail(db,email);
    let staffId=found.staff_id;
    if(staffId){
     await db.query('UPDATE platform_admin_staff SET role=$2,disabled_at=NULL WHERE id=$1::uuid',[staffId,arg]);
    }else{
     const created=await db.query<{id:string}>(
      'INSERT INTO platform_admin_staff(id,user_id,role) VALUES (gen_random_uuid(),$1::uuid,$2) RETURNING id::text',
      [found.user_id,arg]);
     staffId=created.rows[0].id;
    }
    await db.query(`INSERT INTO platform_admin_grants(id,staff_id,scope) VALUES (gen_random_uuid(),$1::uuid,$2)
     ON CONFLICT (staff_id,scope) DO NOTHING`,[staffId,MODERATION_QUEUE_SCOPE]);
    const factor=await db.query<{activated_at:Date|null;disabled_at:Date|null}>(
     'SELECT activated_at,disabled_at FROM platform_admin_totp_factors WHERE staff_id=$1::uuid',[staffId]);
    const active=factor.rows[0]&&factor.rows[0].activated_at&&!factor.rows[0].disabled_at;
    if(active)console.log(email+' is '+arg+'; authenticator already active (use reset-totp to replace it).');
    else await provisionTotp(db,staffId,email);
    await db.query('COMMIT');
   }catch(error){await db.query('ROLLBACK');throw error;}
   return;
  }
  if(command==='reset-totp'){
   const found=await staffByEmail(db,email);
   if(!found.staff_id)throw new Error('Not staff: '+email);
   await db.query('BEGIN');
   try{await provisionTotp(db,found.staff_id,email);await db.query('COMMIT');}
   catch(error){await db.query('ROLLBACK');throw error;}
   return;
  }
  if(command==='activate'){
   if(!arg||!/^[0-9]{6}$/.test(arg))usage();
   const keys=parseAdminTotpKeys(process.env.ADMIN_TOTP_KEYS);
   const found=await staffByEmail(db,email);
   if(!found.staff_id)throw new Error('Not staff: '+email);
   // Activation runs its own transaction on a pooled-style client.
   const pool={connect:async()=>({query:db.query.bind(db),release:()=>{}})};
   const ok=await activateProvisionedAdminTotp(pool as never,found.staff_id,arg,
    async version=>{const key=keys.get(version);return key?Buffer.from(key):null;});
   if(!ok)throw new Error('Code not accepted (wrong, reused, expired or too many tries). Wait for the next code and try again.');
   console.log('Authenticator active. '+email+' can now sign in to the admin app.');
   return;
  }
  if(command==='disable'){
   const found=await staffByEmail(db,email);
   if(!found.staff_id)throw new Error('Not staff: '+email);
   await db.query('BEGIN');
   try{
    await db.query('UPDATE platform_admin_staff SET disabled_at=now() WHERE id=$1::uuid',[found.staff_id]);
    await db.query('UPDATE platform_admin_sessions SET revoked_at=now() WHERE staff_id=$1::uuid AND revoked_at IS NULL',[found.staff_id]);
    await db.query('COMMIT');
   }catch(error){await db.query('ROLLBACK');throw error;}
   console.log('Disabled '+email+' and revoked its admin sessions.');
   return;
  }
  usage();
 }finally{await db.end();}
}

if(/admin-staff\.[jt]s$/.test(process.argv[1]??""))
 main().catch(error=>{console.error(error instanceof Error?error.message:error);process.exitCode=1;});
