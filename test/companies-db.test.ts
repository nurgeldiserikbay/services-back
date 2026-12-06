import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID,randomBytes} from 'node:crypto';
import {Client} from 'pg';
import {BadRequestException,ConflictException,NotFoundException} from '@nestjs/common';
import {issueSessionToken} from '../src/modules/identity/session-proof.js';
import {issueAdminSessionToken} from '../src/modules/admin/admin-session-token.js';
import {decideOrganizationModerationCase} from '../src/modules/admin/admin-organization-decision.js';
import {
 createOwnOrganization,submitOrganizationModeration,inviteProfessional,listCompanyAffiliations,listOwnAffiliations,
 respondToAffiliation,setMasterAllowedFields,setCompanyProfessionalView,readPublicCompanyTeam,endCompanyAffiliation,
} from '../src/modules/companies/companies.js';

/** Savepoint helper: expected failures must not abort the outer test transaction. */
async function rejects(db:Client,run:()=>Promise<unknown>,error:new(...args:never[])=>Error){
 await db.query('SAVEPOINT expected_failure');
 await assert.rejects(run,error);
 await db.query('ROLLBACK TO SAVEPOINT expected_failure');
}

test('company: create, verify, invite a master, two-sided card fields, end the link',{timeout:30000},async()=>{
 const db=new Client({connectionString:process.env.DATABASE_URL});
 const id=()=>randomUUID();
 const pepper=randomBytes(32),adminPepper=randomBytes(32);
 const owner=issueSessionToken(pepper),master=issueSessionToken(pepper),stranger=issueSessionToken(pepper);
 const admin=issueAdminSessionToken(adminPepper);
 const [ownerUser,ownerPerson,masterUser,masterPerson,strangerUser,strangerPerson]=[id(),id(),id(),id(),id(),id()];
 const profession=id(),profile=id(),staff=id();
 const slug='test-studio-'+id().slice(0,8);
 await db.connect();
 try{
  await db.query('BEGIN');
  for(const [user,person,name,session] of [[ownerUser,ownerPerson,'Owner',owner],[masterUser,masterPerson,'Айгерим',master],[strangerUser,strangerPerson,'Stranger',stranger]] as const){
   await db.query('INSERT INTO users(id) VALUES($1)',[user]);
   await db.query('INSERT INTO persons(id,user_id,display_name) VALUES($1,$2,$3)',[person,user,name]);
   await db.query("INSERT INTO sessions(id,user_id,token_hash,family_id,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 day')",[id(),user,session.hash,id()]);
  }
  await db.query('INSERT INTO professions(id,code,name) VALUES($1,$2,$3)',[profession,profession,'Парикмахер']);
  await db.query(
   "INSERT INTO professional_profiles(id,person_id,profession_id,slug,status,title,about,published_title,published_about,published_version) VALUES($1,$2,$3,$4,'PUBLISHED','Barber','Classic cuts','Barber','Classic cuts',1)",
   [profile,masterPerson,profession,'pro-'+profile]);

  // Creation: DRAFT, owner membership, idempotent replay, slug conflict.
  const key=id();
  const created=await createOwnOrganization(db,owner.token,pepper,{name:'Test Studio',slug},key);
  assert.equal(created.status,'draft');
  assert.deepEqual(await createOwnOrganization(db,owner.token,pepper,{name:'Test Studio',slug},key),created);
  await rejects(db,()=>createOwnOrganization(db,stranger.token,pepper,{name:'Other',slug},id()),ConflictException);
  await rejects(db,()=>createOwnOrganization(db,owner.token,pepper,{name:'Bad',slug:'Bad Slug'},id()),BadRequestException);
  const org=created.id;
  assert.deepEqual((await db.query("SELECT role::text FROM organization_members WHERE organization_id=$1 AND user_id=$2",[org,ownerUser])).rows,[{role:'OWNER'}]);

  // Strangers cannot act for the company.
  await rejects(db,()=>submitOrganizationModeration(db,stranger.token,pepper,org),NotFoundException);
  await rejects(db,()=>inviteProfessional(db,stranger.token,pepper,org,{professional_profile_id:profile,relation_type:'employee'}),NotFoundException);

  // Verification: submit (idempotent), approve through the admin decision.
  const submitted=await submitOrganizationModeration(db,owner.token,pepper,org);
  assert.equal((await submitOrganizationModeration(db,owner.token,pepper,org)).case_id,submitted.case_id);
  await db.query("INSERT INTO platform_admin_staff(id,user_id,role) VALUES($1,$2,'operator')",[staff,strangerUser]);
  await db.query('INSERT INTO platform_admin_grants(id,staff_id,scope) VALUES($1,$2,$3)',[id(),staff,'organization:'+org]);
  await db.query("INSERT INTO platform_admin_sessions(id,staff_id,token_hash,mfa_verified_at,expires_at) VALUES($1,$2,$3,now()-interval '1 minute',now()+interval '1 hour')",[id(),staff,admin.tokenHash]);
  await db.query("INSERT INTO platform_admin_totp_factors(staff_id,encrypted_secret,key_version,created_at,activated_at) VALUES($1,'integration-test-placeholder-encrypted-envelope','test-v1',now()-interval '4 minutes',now()-interval '3 minutes')",[staff]);
  await decideOrganizationModerationCase(db as never,admin.token,adminPepper,submitted.case_id,{organization_id:org,decision:'APPROVE'});
  assert.deepEqual((await db.query('SELECT status::text FROM organizations WHERE id=$1',[org])).rows,[{status:'ACTIVE'}]);

  // Invitation is pending until the page owner accepts; no public card yet.
  const invite=await inviteProfessional(db,owner.token,pepper,org,{professional_profile_id:profile,relation_type:'employee'});
  assert.equal(invite.status,'pending');
  assert.equal((await inviteProfessional(db,owner.token,pepper,org,{professional_profile_id:profile,relation_type:'employee'})).id,invite.id);
  await rejects(db,()=>inviteProfessional(db,owner.token,pepper,org,{professional_profile_id:id(),relation_type:'employee'}),NotFoundException);
  await rejects(db,()=>respondToAffiliation(db,stranger.token,pepper,invite.id,'accept'),NotFoundException);
  const inbox=await listOwnAffiliations(db,master.token,pepper);
  assert.deepEqual(inbox.items.map(i=>[i.id,i.status,i.organization_name]),[[invite.id,'pending','Test Studio']]);
  assert.deepEqual(await readPublicCompanyTeam(db,org),[]);

  await respondToAffiliation(db,master.token,pepper,invite.id,'accept');
  let company=(await listCompanyAffiliations(db,owner.token,pepper,org)).items[0];
  assert.equal(company.status,'active');
  assert.deepEqual(company.master_allowed_fields,[]);

  // Company cannot select a field the master did not allow.
  await rejects(db,()=>setCompanyProfessionalView(db,owner.token,pepper,org,profile,'"1"',{selected_fields:['title']}),ConflictException);
  const allowed=await setMasterAllowedFields(db,master.token,pepper,profile,org,'"1"',{allowed_fields:['about','display_name','title']});
  assert.deepEqual(allowed.allowed_fields,['display_name','title','about']);
  await rejects(db,()=>setMasterAllowedFields(db,master.token,pepper,profile,org,'"1"',{allowed_fields:[]}),ConflictException);
  await rejects(db,()=>setMasterAllowedFields(db,master.token,pepper,profile,org,'"2"',{allowed_fields:['phone']}),BadRequestException);
  await rejects(db,()=>setMasterAllowedFields(db,owner.token,pepper,profile,org,'"2"',{allowed_fields:['title']}),NotFoundException);
  const view=await setCompanyProfessionalView(db,owner.token,pepper,org,profile,'"2"',{selected_fields:['title','display_name'],corporate_role:'Старший мастер'});
  assert.equal(view.revision,3);

  // Public card: only the intersection, plus the link to the personal page.
  assert.deepEqual(await readPublicCompanyTeam(db,org),[{
   organization_id:org,professional_id:profile,slug:'pro-'+profile,corporate_role:'Старший мастер',display_name:'Айгерим',title:'Barber',
  }]);
  // Master withdraws "title": it disappears and the company selection narrows.
  await setMasterAllowedFields(db,master.token,pepper,profile,org,'"3"',{allowed_fields:['display_name']});
  const [card]=await readPublicCompanyTeam(db,org,profile);
  assert.equal(card.title,undefined);
  assert.equal(card.display_name,'Айгерим');
  company=(await listCompanyAffiliations(db,owner.token,pepper,org)).items[0];
  assert.deepEqual(company.selected_fields,['display_name']);

  // Ending the link removes the card; the personal page is untouched.
  await endCompanyAffiliation(db,owner.token,pepper,org,invite.id);
  assert.deepEqual(await readPublicCompanyTeam(db,org),[]);
  assert.deepEqual((await db.query('SELECT status::text FROM professional_profiles WHERE id=$1',[profile])).rows,[{status:'PUBLISHED'}]);
  // A new invitation is possible after the link ended.
  const again=await inviteProfessional(db,owner.token,pepper,org,{professional_profile_id:profile,relation_type:'partner'});
  assert.notEqual(again.id,invite.id);
  await respondToAffiliation(db,master.token,pepper,again.id,'decline');
  assert.deepEqual((await listOwnAffiliations(db,master.token,pepper)).items,[]);
 }finally{
  await db.query('ROLLBACK').catch(()=>{});await db.end();
 }
});
