/**
 * LOCAL DEMO ONLY. Lists open moderation cases and decides them through the
 * same decision functions the admin API uses, so every invariant (exact
 * revision/version, case state, audit rows) still applies.
 *
 * There is no admin login UI yet, so this script stands in for a moderator:
 * it creates a dedicated demo operator, a per-resource grant, a TOTP factor
 * placeholder and a fresh MFA-verified admin session, then calls the decision
 * function inside one transaction. It refuses to run unless
 * NODE_ENV=development and SERVICES_LOCAL_DEMO=explicit-opt-in.
 *
 *   npx tsx scripts/demo-moderation.ts list
 *   npx tsx scripts/demo-moderation.ts approve <case_id>
 *   npx tsx scripts/demo-moderation.ts reject <case_id>
 *   npx tsx scripts/demo-moderation.ts approve-all
 */
import 'reflect-metadata';
import {randomBytes,randomUUID} from 'node:crypto';
import {Client} from 'pg';
import {issueAdminSessionToken} from '../src/modules/admin/admin-session-token.js';
import {decideProfessionalModerationCase} from '../src/modules/admin/admin-professional-decision.js';
import {advanceOfferModerationCase,decideOfferModerationCase} from '../src/modules/admin/admin-offer-decision.js';
import {decideOrganizationModerationCase} from '../src/modules/admin/admin-organization-decision.js';

if(process.env.NODE_ENV!=='development'||process.env.SERVICES_LOCAL_DEMO!=='explicit-opt-in'){
 console.error('demo-moderation: refused. Set NODE_ENV=development and SERVICES_LOCAL_DEMO=explicit-opt-in (local demo only).');
 process.exit(2);
}
const url=process.env.DATABASE_URL;
if(!url){console.error('demo-moderation: DATABASE_URL is required');process.exit(2);}
const host=new URL(url).hostname;
if(!['localhost','127.0.0.1','::1','postgres','db'].includes(host)){
 console.error('demo-moderation: refused, database host '+host+' is not a local demo host');
 process.exit(2);
}

// Fixed ids make the demo operator idempotent across runs.
const DEMO_USER='00000000-0000-4000-8000-00000000d0d0';
const DEMO_STAFF='00000000-0000-4000-8000-00000000d0d1';
const DECISION=new Set(['APPROVE','REJECT']);

type OpenCase={id:string;resource_scope:string;subject_kind:string;state:string;version:number|null};

async function openCases(db:Client):Promise<OpenCase[]>{
 const rows=await db.query<OpenCase>(`
  SELECT c.id::text,c.resource_scope,c.subject_kind,c.state,
   COALESCE(p.profile_version,o.offer_revision) AS version
  FROM platform_moderation_cases c
  LEFT JOIN professional_profile_moderation_submissions p ON p.case_id=c.id
  LEFT JOIN professional_offer_moderation_submissions o ON o.case_id=c.id
  WHERE c.state<>'closed' AND c.subject_kind IN ('professional','offer','organization')
  ORDER BY c.created_at`);
 return rows.rows;
}

async function demoOperator(db:Client,scope:string):Promise<{token:string;pepper:Buffer}>{
 const pepper=randomBytes(32);
 const session=issueAdminSessionToken(pepper);
 await db.query("INSERT INTO users(id,email) VALUES($1,'demo-moderator@example.test') ON CONFLICT(id) DO NOTHING",[DEMO_USER]);
 await db.query("INSERT INTO platform_admin_staff(id,user_id,role) VALUES($1,$2,'operator') ON CONFLICT(id) DO NOTHING",[DEMO_STAFF,DEMO_USER]);
 await db.query("INSERT INTO platform_admin_totp_factors(staff_id,encrypted_secret,key_version,created_at,activated_at) SELECT $1::uuid,'local-demo-placeholder-not-a-real-encrypted-totp-secret','demo-v1',now()-interval '2 minutes',now()-interval '1 minute' WHERE NOT EXISTS(SELECT 1 FROM platform_admin_totp_factors WHERE staff_id=$1::uuid)",[DEMO_STAFF]);
 await db.query('INSERT INTO platform_admin_grants(id,staff_id,scope) SELECT $1::uuid,$2::uuid,$3::text WHERE NOT EXISTS(SELECT 1 FROM platform_admin_grants WHERE staff_id=$2::uuid AND scope=$3::text)',[randomUUID(),DEMO_STAFF,scope]);
 await db.query("INSERT INTO platform_admin_sessions(id,staff_id,token_hash,mfa_verified_at,expires_at) VALUES($1,$2,$3,now(),now()+interval '10 minutes')",[randomUUID(),DEMO_STAFF,session.tokenHash]);
 return {token:session.token,pepper};
}

async function decide(db:Client,item:OpenCase,decision:'APPROVE'|'REJECT'){
 if(item.version===null&&item.subject_kind!=='organization')throw new Error('case '+item.id+' has no submission row');
 const [kind,resourceId]=item.resource_scope.split(':');
 await db.query('BEGIN');
 try{
  const {token,pepper}=await demoOperator(db,item.resource_scope);
  if(kind==='organization'){
   await decideOrganizationModerationCase(db as never,token,pepper,item.id,{organization_id:resourceId,decision});
  }else if(kind==='professional'){
   await decideProfessionalModerationCase(db as never,token,pepper,item.id,{profile_id:resourceId,profile_version:item.version!,decision});
  }else if(kind==='offer'){
   const states=item.state==='triage'?['in_review','decision']:item.state==='in_review'?['decision']:[];
   for(const state of states)await advanceOfferModerationCase(db as never,token,pepper,item.id,{offer_id:resourceId,offer_revision:item.version!,state});
   await decideOfferModerationCase(db as never,token,pepper,item.id,{offer_id:resourceId,offer_revision:item.version!,decision});
  }else throw new Error('unsupported scope '+item.resource_scope);
  await db.query('COMMIT');
  console.log(decision+' '+item.resource_scope+(item.version===null?'':' v'+item.version)+' (case '+item.id+')');
 }catch(error){
  await db.query('ROLLBACK');
  throw error;
 }
}

async function main(){
 const [command,caseId]=process.argv.slice(2);
 const db=new Client({connectionString:url});
 await db.connect();
 try{
  const cases=await openCases(db);
  if(command==='list'||!command){
   if(!cases.length)console.log('No open moderation cases.');
   for(const c of cases)console.log(c.id+'  '+c.subject_kind.padEnd(12)+' '+c.state.padEnd(9)+' '+c.resource_scope+(c.version===null?'':' v'+c.version));
  }else if(command==='approve-all'){
   for(const c of cases)await decide(db,c,'APPROVE');
  }else if(DECISION.has(command.toUpperCase())&&caseId){
   const item=cases.find(c=>c.id===caseId.toLowerCase());
   if(!item)throw new Error('No open case '+caseId);
   await decide(db,item,command.toUpperCase() as 'APPROVE'|'REJECT');
  }else{
   console.error('usage: demo-moderation.ts list | approve <case_id> | reject <case_id> | approve-all');
   process.exitCode=2;
  }
 }finally{await db.end();}
}
main().catch(error=>{console.error(error instanceof Error?error.message:error);process.exitCode=1;});
