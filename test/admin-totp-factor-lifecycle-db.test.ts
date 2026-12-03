import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {issueAdminSessionToken} from '../src/modules/admin/admin-session-token.js';
import {revokeAdminTotpFactorAndSessions} from '../src/modules/admin/admin-totp-factor-revocation.js';
import {resolvePlatformAdminSession} from '../src/modules/admin/admin-session-resolver.js';
import {provisionAdminTotpFactor,loadActiveAdminTotpFactor} from '../src/modules/admin/admin-totp-factor-store.js';
import {activateAdminTotpInTransaction} from '../src/modules/admin/admin-totp-activation-transaction.js';
import {consumeAdminTotpCounter,consumeAdminTotpEnrollmentCounter} from '../src/modules/admin/admin-totp-replay.js';

test('real PostgreSQL factor provisioning, activation and enrollment replay denial',async()=>{
 const pool=new Pool({connectionString:process.env.DATABASE_URL,max:2});
 const user=randomUUID(),staff=randomUUID(),scope='offer:'+randomUUID();
 const secret=randomBytes(32),key=randomBytes(32);
 const resolver=async(version:string)=>version==='test-v1'?key:null;
 try{
  await pool.query('INSERT INTO users(id) VALUES($1)',[user]);
  await pool.query("INSERT INTO platform_admin_staff(id,user_id,role) VALUES($1,$2,'operator')",[staff,user]);
  assert.equal(await provisionAdminTotpFactor(pool,staff,secret,'test-v1',key),false,'no grant');
  await pool.query('INSERT INTO platform_admin_grants(id,staff_id,scope) VALUES($1,$2,$3)',[randomUUID(),staff,scope]);
  assert.equal(await provisionAdminTotpFactor(pool,staff,secret,'test-v1',key),true);
  assert.equal(await provisionAdminTotpFactor(pool,staff,randomBytes(32),'test-v1',key),false,'duplicate cannot replace factor');
  assert.equal(await loadActiveAdminTotpFactor(pool,staff,resolver),null,'pending factor is unusable');
  const now=Date.now(),counter=Math.floor(now/30000);
  assert.equal(await consumeAdminTotpCounter(pool,staff,counter),false,'login cannot consume a pending factor proof');
  const bytes=Buffer.alloc(8);bytes.writeBigUInt64BE(BigInt(counter));
  const digest=createHmac('sha1',secret).update(bytes).digest();
  const code=String((digest.readUInt32BE(digest[digest.length-1]!&15)&0x7fffffff)%1000000).padStart(6,'0');
  const wrongCode=Array.from({length:4},(_,i)=>String(i).padStart(6,'0')).find(candidate=>{
   return ![counter-1,counter,counter+1].some(step=>{
    const input=Buffer.alloc(8);input.writeBigUInt64BE(BigInt(step));
    const mac=createHmac('sha1',secret).update(input).digest();
    return String((mac.readUInt32BE(mac[mac.length-1]!&15)&0x7fffffff)%1000000).padStart(6,'0')===candidate;
   });
  })!;
  assert.equal(await activateAdminTotpInTransaction(pool,{staffId:staff,authenticatedAt:now-1000},wrongCode,resolver,now),false);
  assert.equal(await loadActiveAdminTotpFactor(pool,staff,resolver),null);
  const failed=await pool.query('SELECT failed_attempts FROM platform_admin_mfa_attempts WHERE staff_id=$1',[staff]);
  assert.equal(failed.rows[0]?.failed_attempts,1,'pending enrollment failure persists');
  assert.equal(await activateAdminTotpInTransaction(pool,{staffId:staff,authenticatedAt:now-1000},code,resolver,now),true);
  assert.equal((await pool.query('SELECT staff_id FROM platform_admin_mfa_attempts WHERE staff_id=$1',[staff])).rowCount,0,'successful activation clears failure budget');
  const loaded=await loadActiveAdminTotpFactor(pool,staff,resolver);
  assert.deepEqual(loaded,secret);loaded?.fill(0);
  assert.equal(await consumeAdminTotpCounter(pool,staff,counter),false,'enrollment counter cannot be reused');
  assert.equal(await consumeAdminTotpEnrollmentCounter(pool,staff,counter+1),false,'enrollment path cannot advance an active factor');
  assert.equal(await activateAdminTotpInTransaction(pool,{staffId:staff,authenticatedAt:now-1000},code,resolver,now),false,'already active cannot reenroll');
  await pool.query('UPDATE platform_admin_totp_factors SET disabled_at=now() WHERE staff_id=$1',[staff]);
  assert.equal(await loadActiveAdminTotpFactor(pool,staff,resolver),null);
  assert.equal(await consumeAdminTotpCounter(pool,staff,counter+1),false,'disabled factor denies login replay advancement');
  assert.equal(await consumeAdminTotpEnrollmentCounter(pool,staff,counter+1),false,'disabled factor denies enrollment replay advancement');
  const audit=await pool.query('SELECT action,actor_staff_id,target_staff_id FROM platform_admin_security_events WHERE target_staff_id=$1 ORDER BY action',[staff]);
  assert.deepEqual(audit.rows,[{action:'totp_activation_failed',actor_staff_id:staff,target_staff_id:staff},{action:'totp_factor_activated',actor_staff_id:staff,target_staff_id:staff}]);
 }finally{
  // Immutable audit fixtures are retained in the disposable CI database.
  secret.fill(0);key.fill(0);await pool.end();
 }
});

/** Immutable security audit fixtures intentionally remain in the disposable CI database. */
test('real PostgreSQL owner factor revocation invalidates every target session and records audit',async()=>{
 const pool=new Pool({connectionString:process.env.DATABASE_URL,max:2});
 const pepper=randomBytes(32),secret=randomBytes(32),key=randomBytes(32);
 const ownerUser=randomUUID(),owner=randomUUID(),targetUser=randomUUID(),target=randomUUID();
 const scope='offer:'+randomUUID();
 try{
  for(const [user,staff,role,grant] of [[ownerUser,owner,'owner','admin_security:'+target],[targetUser,target,'operator',scope]]){
   await pool.query('INSERT INTO users(id) VALUES($1)',[user]);
   await pool.query('INSERT INTO platform_admin_staff(id,user_id,role) VALUES($1,$2,$3)',[staff,user,role]);
   await pool.query('INSERT INTO platform_admin_grants(id,staff_id,scope) VALUES($1,$2,$3)',[randomUUID(),staff,grant]);
   assert.equal(await provisionAdminTotpFactor(pool,staff!,secret,'test-v1',key),true);
   await pool.query('UPDATE platform_admin_totp_factors SET activated_at=created_at WHERE staff_id=$1',[staff]);
  }
  const actor=issueAdminSessionToken(pepper),one=issueAdminSessionToken(pepper),two=issueAdminSessionToken(pepper);
  const now=Date.now();
  for(const [staff,hash] of [[owner,actor.tokenHash],[target,one.tokenHash],[target,two.tokenHash]]){
   await pool.query('INSERT INTO platform_admin_sessions(id,staff_id,token_hash,created_at,mfa_verified_at,expires_at) VALUES($1,$2,$3,$4,$4,$5)',[randomUUID(),staff,hash,new Date(now),new Date(now+600000)]);
  }
  assert.ok(await resolvePlatformAdminSession(pool,one.token,pepper,now));
  assert.ok(await resolvePlatformAdminSession(pool,two.token,pepper,now));
  assert.equal(await revokeAdminTotpFactorAndSessions(pool,target,one.token,pepper,now),false,'operator cannot revoke');
  assert.ok(await resolvePlatformAdminSession(pool,one.token,pepper,now));
  // Owner status alone must not confer access to a different staff identity.
  assert.equal(await revokeAdminTotpFactorAndSessions(pool,owner,actor.token,pepper,now),false,'owner has no grant for own factor');
  assert.ok(await resolvePlatformAdminSession(pool,actor.token,pepper,now));
  await pool.query('DELETE FROM platform_admin_grants WHERE staff_id=$1 AND scope=$2',[owner,'admin_security:'+target]);
  assert.equal(await revokeAdminTotpFactorAndSessions(pool,target,actor.token,pepper,now),false,'removed grant denies revocation');
  assert.ok(await resolvePlatformAdminSession(pool,one.token,pepper,now));
  const deniedAudit=await pool.query('SELECT id FROM platform_admin_security_events WHERE target_staff_id IN ($1,$2)',[owner,target]);
  assert.equal(deniedAudit.rowCount,0,'denied operations must not write successful audit');
  await pool.query('INSERT INTO platform_admin_grants(id,staff_id,scope) VALUES($1,$2,$3)',[randomUUID(),owner,'admin_security:'+target]);
  assert.equal(await revokeAdminTotpFactorAndSessions(pool,target,actor.token,pepper,now),true);
  assert.equal(await resolvePlatformAdminSession(pool,one.token,pepper,now),null);
  assert.equal(await resolvePlatformAdminSession(pool,two.token,pepper,now),null);
  assert.ok(await resolvePlatformAdminSession(pool,actor.token,pepper,now));
  const factor=await pool.query('SELECT disabled_at FROM platform_admin_totp_factors WHERE staff_id=$1',[target]);
  assert.ok(factor.rows[0]?.disabled_at);
  const sessions=await pool.query('SELECT revoked_at FROM platform_admin_sessions WHERE staff_id=$1',[target]);
  assert.equal(sessions.rows.length,2);assert.ok(sessions.rows.every(row=>row.revoked_at));
  const audit=await pool.query("SELECT actor_staff_id,target_staff_id FROM platform_admin_security_events WHERE target_staff_id=$1 AND action='totp_factor_revoked'",[target]);
  assert.deepEqual(audit.rows,[{actor_staff_id:owner,target_staff_id:target}]);
 }finally{pepper.fill(0);secret.fill(0);key.fill(0);await pool.end();}
});
