import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomBytes,randomUUID} from 'node:crypto';
import {revokeAdminTotpFactorAndSessions} from '../src/modules/admin/admin-totp-factor-revocation.js';

const staffId=randomUUID();
const auditId=randomUUID();
const now=1763000000000;
const pepper=randomBytes(32);
const token=randomBytes(32).toString('base64url');
function fixture(mode:'active'|'already-disabled'|'revoke-fails'|'audit-fails'|'audit-missing'|'revoke-unconfirmed'|'wrong-target'|'unauthorized'='active'){
 const events:string[]=[];
 const client={
  query:async(sql:string,params?:unknown[])=>{
   if(['BEGIN','COMMIT','ROLLBACK'].includes(sql)){
    events.push(sql);return {rows:[]};
   }
   if(sql.startsWith('SET LOCAL ')){
    assert.ok(["SET LOCAL lock_timeout = '3s'","SET LOCAL statement_timeout = '8s'"].includes(sql));
    events.push(sql.includes('lock_timeout')?'lock-timeout':'statement-timeout');
    return {rows:[]};
   }
   if(sql.includes('pg_advisory_xact_lock')){
    assert.deepEqual(params?.[0],staffId);
    events.push('lock');return {rows:[{}]};
   }
   if(sql.includes('FROM platform_admin_sessions session')){
    events.push('authorize');
    assert.deepEqual(params?.slice(1),[now,300000,staffId]);
    assert.ok(sql.includes('JOIN platform_admin_grants security_grant'));
    assert.ok(sql.includes("security_grant.scope=('admin_security:' || $4::uuid::text)"));
    assert.match(sql,/session\.created_at<=to_timestamp/);
    assert.match(sql,/session\.created_at<=session\.mfa_verified_at/);
    assert.match(sql,/actor_factor\.activated_at<=session\.mfa_verified_at/);
    assert.match(sql,/actor_factor\.disabled_at IS NULL/);
    assert.ok(sql.includes('FOR SHARE OF session,actor,security_grant'));
    return {rows:mode==='unauthorized'?[]:[{staff_id:staffId}]};
   }
   if(sql.includes('INSERT INTO platform_admin_security_events')){
    events.push('audit');
    assert.deepEqual(params,[staffId,staffId,now]);
    if(mode==='audit-fails')throw Error('audit unavailable');
    return {rows:mode==='audit-missing'?[]:[{id:auditId}],rowCount:1};
   }
   assert.deepEqual(params,[staffId,now]);
   if(sql.includes('UPDATE platform_admin_totp_factors')){
    events.push('disable');
    return {rows:mode==='already-disabled'?[]:[{staff_id:mode==='wrong-target'?randomUUID():staffId}]};
   }
   if(sql.includes('UPDATE platform_admin_sessions')){
    events.push('revoke-sessions');
    if(mode==='revoke-fails')throw Error('session revoke failed');
    return mode==='revoke-unconfirmed'?{rows:[],rowCount:null}:{rows:[],rowCount:1};
   }
   throw Error('unexpected query');
  },
  release:()=>events.push('release'),
 };
 return {pool:{connect:async()=>client} as never,events};
}
test('revocation disables factor and all sessions before commit',async()=>{
 const f=fixture();
 assert.equal(await revokeAdminTotpFactorAndSessions(f.pool,staffId,token,pepper,now),true);
 assert.deepEqual(f.events,['BEGIN','lock-timeout','statement-timeout','lock','authorize','disable','revoke-sessions','audit','COMMIT','release']);
});
test('already disabled factor still revokes remaining sessions',async()=>{
 const f=fixture('already-disabled');
 assert.equal(await revokeAdminTotpFactorAndSessions(f.pool,staffId,token,pepper,now),false);
 assert.deepEqual(f.events,['BEGIN','lock-timeout','statement-timeout','lock','authorize','disable','revoke-sessions','audit','COMMIT','release']);
});
test('session revocation failure rolls back factor disable',async()=>{
 const f=fixture('revoke-fails');
 await assert.rejects(revokeAdminTotpFactorAndSessions(f.pool,staffId,token,pepper,now),/session revoke failed/);
 assert.deepEqual(f.events,['BEGIN','lock-timeout','statement-timeout','lock','authorize','disable','revoke-sessions','ROLLBACK','release']);
});
test('malformed identity does not connect to database',async()=>{
 let connected=false;
 const pool={connect:async()=>{connected=true;throw Error('unexpected connect');}} as never;
 assert.equal(await revokeAdminTotpFactorAndSessions(pool,'invalid',token,pepper,now),false);
 assert.equal(connected,false);
});

test('missing security grant or expired actor session rejects revocation',async()=>{
 const f=fixture('unauthorized');
 assert.equal(await revokeAdminTotpFactorAndSessions(f.pool,staffId,token,pepper,now),false);
 assert.deepEqual(f.events,['BEGIN','lock-timeout','statement-timeout','lock','authorize','ROLLBACK','release']);
});
test('invalid actor bearer is rejected before connecting',async()=>{
 let connections=0;
 const pool={connect:async()=>{connections++;throw Error('unexpected');}} as never;
 assert.equal(await revokeAdminTotpFactorAndSessions(pool,staffId,'invalid',pepper,now),false);
 assert.equal(connections,0);
});

test('audit failure rolls back factor and session revocation',async()=>{
 const f=fixture('audit-fails');
 await assert.rejects(revokeAdminTotpFactorAndSessions(
  f.pool,staffId,token,pepper,now,
 ),/audit unavailable/);
 assert.deepEqual(f.events,[
  'BEGIN','lock-timeout','statement-timeout','lock','authorize','disable','revoke-sessions','audit','ROLLBACK','release',
 ]);
});

test('missing audit confirmation rolls back security operation',async()=>{
 const f=fixture('audit-missing');
 await assert.rejects(revokeAdminTotpFactorAndSessions(
  f.pool,staffId,token,pepper,now,
 ),/admin_totp_revocation_audit_unavailable/);
 assert.deepEqual(f.events,[
  'BEGIN','lock-timeout','statement-timeout','lock','authorize','disable','revoke-sessions','audit','ROLLBACK','release',
 ]);
});
test('unconfirmed session revocation prevents audit and commit',async()=>{
 const f=fixture('revoke-unconfirmed');
 await assert.rejects(revokeAdminTotpFactorAndSessions(
  f.pool,staffId,token,pepper,now,
 ),/admin_totp_session_revocation_unavailable/);
 assert.deepEqual(f.events,[
  'BEGIN','lock-timeout','statement-timeout','lock','authorize','disable','revoke-sessions','ROLLBACK','release',
 ]);
});

test('revocation query requires MFA freshness in addition to session validity',async()=>{
 const f=fixture();
 assert.equal(await revokeAdminTotpFactorAndSessions(
  f.pool,staffId,token,pepper,now,
 ),true);
 // The fixture checks the three authorization parameters; also assert
 // the SQL's temporal guard to prevent a future refactor dropping it.
 const {readFileSync}=await import('node:fs');
 const source=readFileSync('src/modules/admin/admin-totp-factor-revocation.ts','utf8');
 assert.ok(source.includes('session.mfa_verified_at>to_timestamp('));
 assert.ok(source.includes('RECENT_MFA_MS=5*60*1000'));
});

test('factor revocation rejects invalid pool before opening a connection',async()=>{
 for(const pool of [null,undefined,{}, {connect:null}, {connect:'invalid'}]){
  assert.equal(await revokeAdminTotpFactorAndSessions(
   pool as never,staffId,token,pepper,now,
  ),false);
 }
});

test('factor revocation rejects malformed acquired connections before BEGIN',async()=>{
 for(const client of [null,undefined,{}, {query:null,release:()=>{}}, {query:async()=>{},release:null}]){
  await assert.rejects(
   revokeAdminTotpFactorAndSessions(
    {connect:async()=>client} as never,staffId,token,pepper,now,
   ),
   /admin_totp_revocation_connection_unavailable/,
  );
 }
});

test('malformed checked-out revocation client is released as broken',async()=>{
 const releases:unknown[]=[];
 const client={query:null,release:(broken?:boolean)=>{releases.push(broken);}};
 await assert.rejects(
  revokeAdminTotpFactorAndSessions(
   {connect:async()=>client} as never,staffId,token,pepper,now,
  ),
  /admin_totp_revocation_connection_unavailable/,
 );
 assert.deepEqual(releases,[true]);
});

test('failed rollback discards revocation connection and preserves original error',async()=>{
 const events:string[]=[];
 const client={
  query:async(sql:string)=>{
   if(sql==='BEGIN'){events.push('BEGIN');return {rows:[]};}
   if(sql.startsWith('SET LOCAL ')){
    events.push(sql.includes('lock_timeout')?'lock-timeout':'statement-timeout');
    return {rows:[]};
   }
   if(sql==='ROLLBACK'){events.push('ROLLBACK');throw Error('rollback failed');}
   if(sql.includes('pg_advisory_xact_lock')){
    events.push('lock');throw Error('lock failed');
   }
   throw Error('unexpected SQL');
  },
  release:(broken?:boolean)=>events.push('release:'+String(broken)),
 };
 await assert.rejects(
  revokeAdminTotpFactorAndSessions(
   {connect:async()=>client} as never,staffId,token,pepper,now,
  ),
  /lock failed/,
 );
 assert.deepEqual(events,['BEGIN','lock-timeout','statement-timeout','lock','ROLLBACK','release:true']);
});

test('successful rollback returns revocation connection to pool normally',async()=>{
 const events:string[]=[];
 const client={
  query:async(sql:string)=>{
   if(sql==='BEGIN'){events.push('BEGIN');return {rows:[]};}
   if(sql.startsWith('SET LOCAL ')){
    events.push(sql.includes('lock_timeout')?'lock-timeout':'statement-timeout');
    return {rows:[]};
   }
   if(sql==='ROLLBACK'){events.push('ROLLBACK');return {rows:[]};}
   if(sql.includes('pg_advisory_xact_lock')){
    events.push('lock');throw Error('lock failed');
   }
   throw Error('unexpected SQL');
  },
  release:(broken?:boolean)=>events.push('release:'+String(broken)),
 };
 await assert.rejects(
  revokeAdminTotpFactorAndSessions(
   {connect:async()=>client} as never,staffId,token,pepper,now,
  ),
  /lock failed/,
 );
 assert.deepEqual(events,['BEGIN','lock-timeout','statement-timeout','lock','ROLLBACK','release:false']);
});

test('failed BEGIN discards uncertain revocation connection',async()=>{
 const events:string[]=[];
 const client={
  query:async(sql:string)=>{
   events.push(sql);
   if(sql==='BEGIN')throw Error('begin failed');
   throw Error('unexpected SQL');
  },
  release:(broken?:boolean)=>events.push('release:'+String(broken)),
 };
 await assert.rejects(
  revokeAdminTotpFactorAndSessions(
   {connect:async()=>client} as never,staffId,token,pepper,now,
  ),/begin failed/,
 );
 assert.deepEqual(events,['BEGIN','release:true']);
});

test('failed COMMIT discards revocation connection without attempting rollback',async()=>{
 const events:string[]=[];
 const client={
  query:async(sql:string,params?:unknown[])=>{
   if(sql==='COMMIT'){events.push('COMMIT');throw Error('commit failed');}
   if(sql==='BEGIN'||sql.startsWith('SET LOCAL ')){
    events.push(sql);return {rows:[]};
   }
   if(sql.includes('pg_advisory_xact_lock'))return {rows:[{}]};
   if(sql.includes('FROM platform_admin_sessions session'))return {rows:[{staff_id:staffId}]};
   if(sql.includes('UPDATE platform_admin_totp_factors'))return {rows:[{staff_id:staffId}]};
   if(sql.includes('UPDATE platform_admin_sessions'))return {rows:[],rowCount:1};
   if(sql.includes('INSERT INTO platform_admin_security_events'))return {rows:[{id:auditId}]};
   throw Error('unexpected SQL');
  },
  release:(broken?:boolean)=>events.push('release:'+String(broken)),
 };
 await assert.rejects(
  revokeAdminTotpFactorAndSessions(
   {connect:async()=>client} as never,staffId,token,pepper,now,
  ),/commit failed/,
 );
 assert.deepEqual(events,[
  'BEGIN',"SET LOCAL lock_timeout = '3s'","SET LOCAL statement_timeout = '8s'",
  'COMMIT','release:true',
 ]);
});

test('revocation rejects mismatched factor target and rolls back',async()=>{
 const f=fixture('wrong-target');
 await assert.rejects(
  revokeAdminTotpFactorAndSessions(f.pool,staffId,token,pepper,now),
  /admin_totp_revocation_unavailable/,
 );
 assert.deepEqual(f.events,[
  'BEGIN','lock-timeout','statement-timeout','lock','authorize','disable','ROLLBACK','release',
 ]);
});

test('failed transaction timeout setup rolls back and releases connection',async()=>{
 const events:string[]=[];
 const client={
  query:async(sql:string)=>{
   if(sql==='BEGIN'){events.push('BEGIN');return {rows:[]};}
   if(sql==="SET LOCAL lock_timeout = '3s'"){
    events.push('lock-timeout');throw Error('timeout setup failed');
   }
   if(sql==='ROLLBACK'){events.push('ROLLBACK');return {rows:[]};}
   throw Error('unexpected SQL');
  },
  release:(broken?:boolean)=>events.push('release:'+String(broken)),
 };
 await assert.rejects(
  revokeAdminTotpFactorAndSessions(
   {connect:async()=>client} as never,staffId,token,pepper,now,
  ),/timeout setup failed/,
 );
 assert.deepEqual(events,['BEGIN','lock-timeout','ROLLBACK','release:false']);
});

test('out-of-range revocation timestamps are rejected before connecting',async()=>{
 let connections=0;
 const pool={connect:async()=>{connections++;throw Error('unexpected connect');}} as never;
 for(const invalidNow of [-1,NaN,Infinity,8_640_000_000_000_001]){
  assert.equal(await revokeAdminTotpFactorAndSessions(
   pool,staffId,token,pepper,invalidNow,
  ),false);
 }
 assert.equal(connections,0);
});
