import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import {Client} from 'pg';

test('offer moderation evidence is scoped, revision-bound and immutable',{timeout:30000},async()=>{
 const db=new Client({connectionString:process.env.DATABASE_URL});
 await db.connect();
 try{
  await db.query('BEGIN');
  await db.query("SET LOCAL statement_timeout='10s'");
  const user=randomUUID(),staff=randomUUID(),person=randomUUID(),profession=randomUUID(),definition=randomUUID(),profile=randomUUID(),offer=randomUUID(),decision=randomUUID();
  await db.query('INSERT INTO users(id) VALUES($1)',[user]);
  await db.query('INSERT INTO persons(id,user_id) VALUES($1,$2)',[person,user]);
  await db.query('INSERT INTO professions(id,code,name) VALUES($1::uuid,$1::uuid::text,$1::uuid::text)',[profession]);
  await db.query('INSERT INTO service_definitions(id,code,name) VALUES($1::uuid,$1::uuid::text,$1::uuid::text)',[definition]);
  await db.query('INSERT INTO profession_services(profession_id,service_id) VALUES($1,$2)',[profession,definition]);
  await db.query("INSERT INTO professional_profiles(id,person_id,profession_id,slug,status) VALUES($1,$2,$3,$4,'DRAFT')",[profile,person,profession,profile]);
  await db.query("INSERT INTO service_offers(id,definition_id,professional_id,title,status,delivery_mode,contacts) VALUES($1,$2,$3,'Test offer','DRAFT','online','{}'::jsonb)",[offer,definition,profile]);
  await db.query("INSERT INTO platform_admin_staff(id,user_id,role) VALUES($1,$2,'admin')",[staff,user]);
  const makeCase=async(scope:string,kind='offer',state='closed')=>{
   const id=randomUUID();
   await db.query('INSERT INTO platform_moderation_cases(id,resource_scope,subject_kind,state) VALUES($1,$2,$3,$4)',[id,scope,kind,state]);
   return id;
  };
  const insert=(caseId:string,revision:number,outcome='APPROVE',id=decision)=>db.query(
   'INSERT INTO professional_offer_moderation_decisions(id,case_id,offer_id,offer_revision,actor_staff_id,decision) VALUES($1,$2,$3,$4,$5,$6)',[id,caseId,offer,revision,staff,outcome]);
  const rejected=async(work:()=>Promise<unknown>,code='23514')=>{
   await db.query('SAVEPOINT rejected');
   await assert.rejects(work(),(e:unknown)=>(e as {code?:string}).code===code);
   await db.query('ROLLBACK TO SAVEPOINT rejected');
   await db.query('RELEASE SAVEPOINT rejected');
  };
  const scope='offer:'+offer;
  const pending=await makeCase(scope,'offer','triage'),foreign=await makeCase('offer:'+randomUUID()),wrongKind=await makeCase(scope,'professional'),valid=await makeCase(scope);
  await rejected(()=>insert(pending,1));
  await rejected(()=>insert(foreign,1));
  await rejected(()=>insert(wrongKind,1));
  await rejected(()=>insert(valid,2));
  await rejected(()=>insert(valid,0));
  await rejected(()=>insert(valid,1,'INVALID'));
  await insert(valid,1);
  assert.deepEqual((await db.query('SELECT offer_revision,decision,actor_staff_id::text FROM professional_offer_moderation_decisions WHERE id=$1',[decision])).rows,[{offer_revision:1,decision:'APPROVE',actor_staff_id:staff}]);
  await rejected(()=>insert(valid,1,'REJECT',randomUUID()),'23505');
  await rejected(()=>db.query("UPDATE professional_offer_moderation_decisions SET decision='REJECT' WHERE id=$1",[decision]));
  await rejected(()=>db.query('DELETE FROM professional_offer_moderation_decisions WHERE id=$1',[decision]));
  await db.query("UPDATE service_offers SET title='Edited offer',revision=2 WHERE id=$1",[offer]);
  const next=await makeCase(scope);
  await rejected(()=>insert(next,1,'APPROVE',randomUUID()));
  await insert(next,2,'REJECT',randomUUID());
  assert.deepEqual((await db.query('SELECT offer_revision,decision FROM professional_offer_moderation_decisions WHERE offer_id=$1 ORDER BY offer_revision',[offer])).rows,[{offer_revision:1,decision:'APPROVE'},{offer_revision:2,decision:'REJECT'}]);
  await db.query("UPDATE service_offers SET status='ARCHIVED',revision=3 WHERE id=$1",[offer]);
  const archived=await makeCase(scope);
  await rejected(()=>insert(archived,3,'APPROVE',randomUUID()));
 }finally{try{await db.query('ROLLBACK');}finally{await db.end();}}
});
