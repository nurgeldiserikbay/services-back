import {test} from 'node:test';
import assert from 'node:assert/strict';
import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import {Pool} from 'pg';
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
  assert.equal(await activateAdminTotpInTransaction(pool,{staffId:staff,authenticatedAt:now-1000},code,resolver,now),true);
  const loaded=await loadActiveAdminTotpFactor(pool,staff,resolver);
  assert.deepEqual(loaded,secret);loaded?.fill(0);
  assert.equal(await consumeAdminTotpCounter(pool,staff,counter),false,'enrollment counter cannot be reused');
  assert.equal(await consumeAdminTotpEnrollmentCounter(pool,staff,counter+1),false,'enrollment path cannot advance an active factor');
  assert.equal(await activateAdminTotpInTransaction(pool,{staffId:staff,authenticatedAt:now-1000},code,resolver,now),false,'already active cannot reenroll');
  await pool.query('UPDATE platform_admin_totp_factors SET disabled_at=now() WHERE staff_id=$1',[staff]);
  assert.equal(await loadActiveAdminTotpFactor(pool,staff,resolver),null);
  assert.equal(await consumeAdminTotpCounter(pool,staff,counter+1),false,'disabled factor denies login replay advancement');
  assert.equal(await consumeAdminTotpEnrollmentCounter(pool,staff,counter+1),false,'disabled factor denies enrollment replay advancement');
 }finally{
  try{
   await pool.query('DELETE FROM platform_admin_grants WHERE staff_id=$1',[staff]);
   await pool.query('DELETE FROM platform_admin_staff WHERE id=$1',[staff]);
   await pool.query('DELETE FROM users WHERE id=$1',[user]);
  }finally{secret.fill(0);key.fill(0);await pool.end();}
 }
});
