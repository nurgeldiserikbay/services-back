import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID,randomBytes} from 'node:crypto';
import {Client} from 'pg';
import {ConflictException} from '@nestjs/common';
import {issueSessionToken} from '../src/modules/identity/session-proof.js';
import {createProfessionalOfferDraft} from '../src/modules/identity/create-professional-offer.js';
import {submitOwnOfferModeration} from '../src/modules/identity/submit-professional-offer-moderation.js';
import {publishedContactMethods} from '../src/modules/offers/public-offer.contract.js';
import {activateOwnProfessionalOffer} from '../src/modules/identity/offer-activation-readiness.js';

test('in-person offer in a city can be drafted, moderated and published; unknown city is refused',{timeout:30000},async()=>{
 const db=new Client({connectionString:process.env.DATABASE_URL});
 const id=()=>randomUUID();
 const pepper=randomBytes(32),auth=issueSessionToken(pepper);
 const user=id(),person=id(),profession=id(),definition=id(),profile=id(),city=id(),staff=id();
 await db.connect();
 try{
  await db.query('BEGIN');
  await db.query('INSERT INTO users(id) VALUES($1)',[user]);
  await db.query('INSERT INTO persons(id,user_id) VALUES($1,$2)',[person,user]);
  await db.query("INSERT INTO sessions(id,user_id,token_hash,family_id,expires_at) VALUES($1,$2,$3,$4,now()+interval '1 day')",[id(),user,auth.hash,id()]);
  // CI seeds the starter geography (KZ); reuse its country for an isolated city.
  const kz=await db.query("SELECT id::text FROM countries WHERE iso2='KZ'");
  assert.equal(kz.rows.length,1,'starter geography seed required');
  const country=kz.rows[0].id as string;
  await db.query("INSERT INTO cities(id,country_id,name,timezone) VALUES($1,$2,'Test city','Asia/Almaty')",[city,country]);
  await db.query('INSERT INTO professions(id,code,name) VALUES($1,$2,$2)',[profession,profession]);
  await db.query('INSERT INTO service_definitions(id,code,name) VALUES($1,$2,$2)',[definition,definition]);
  await db.query('INSERT INTO profession_services(profession_id,service_id) VALUES($1,$2)',[profession,definition]);
  await db.query("INSERT INTO professional_profiles(id,person_id,profession_id,slug,status) VALUES($1,$2,$3,$4,'DRAFT')",[profile,person,profession,profile]);
  await db.query('SAVEPOINT unknown_city');
  await assert.rejects(createProfessionalOfferDraft(db,auth.token,pepper,profile,
   {definition_id:definition,title:'Haircut',delivery_mode:'at_location',city_id:id()},'in-person-key-unknown'),ConflictException);
  await db.query('ROLLBACK TO SAVEPOINT unknown_city');
  const draft=await createProfessionalOfferDraft(db,auth.token,pepper,profile,
   {definition_id:definition,title:'Haircut',delivery_mode:'at_location',city_id:city},'in-person-key-1');
  assert.deepEqual((await db.query('SELECT delivery_mode,city_id::text FROM service_offers WHERE id=$1',[draft.id])).rows,
   [{delivery_mode:'at_location',city_id:city}]);
  const submitted=await submitOwnOfferModeration(db,auth.token,pepper,profile,draft.id,'"1"',{});
  assert.equal(submitted.state,'triage');
  // Simulate the reviewed approval path for this revision.
  await db.query("INSERT INTO platform_admin_staff(id,user_id,role) VALUES($1,$2,'operator')",[staff,user]);
  await db.query("UPDATE platform_moderation_cases SET state='closed' WHERE id=$1",[submitted.case_id]);
  await db.query("INSERT INTO professional_offer_moderation_decisions(id,case_id,offer_id,offer_revision,actor_staff_id,decision) VALUES($1,$2,$3,1,$4,'APPROVE')",[id(),submitted.case_id,draft.id,staff]);
  const published=await activateOwnProfessionalOffer(db,auth.token,pepper,profile,draft.id,'"1"',{},'publish');
  assert.equal(published.status,'published');
  assert.deepEqual((await db.query('SELECT status::text FROM service_offers WHERE id=$1',[draft.id])).rows,[{status:'PUBLISHED'}]);
  // At least one public contact channel (docs/ru/04): requests through Services.
  const contacts=(await db.query('SELECT contacts FROM service_offers WHERE id=$1',[draft.id])).rows[0].contacts;
  assert.deepEqual(publishedContactMethods(contacts),['guest_request']);
 }finally{
  await db.query('ROLLBACK').catch(()=>{});await db.end();
 }
});
