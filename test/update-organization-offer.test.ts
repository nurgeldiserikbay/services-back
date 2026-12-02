import assert from 'node:assert/strict';
import {test} from 'node:test';
import {randomUUID} from 'node:crypto';
import type {PoolClient} from 'pg';
import {ConflictException,NotFoundException,UnauthorizedException} from '@nestjs/common';
import {updateOwnOrganizationOfferDraft} from '../src/modules/identity/update-organization-offer.js';
import {issueSessionToken} from '../src/modules/identity/session-proof.js';
const org=randomUUID(),offer=randomUUID(),person=randomUUID(),user=randomUUID(),definition=randomUUID();
const pepper=Buffer.alloc(32,8),{token}=issueSessionToken(pepper);
type Step={sql:RegExp;rows:unknown[];check?:(args:unknown[])=>void};
function fixture(steps:Step[]){
 const queue=[...steps];
 const db={query:async(sql:string,args:unknown[])=>{
  const step=queue.shift();assert.ok(step,'unexpected SQL');assert.match(sql,step.sql);step.check?.(args);return {rows:step.rows};
 }} as unknown as Pick<PoolClient,'query'>;
 return {db,done:()=>assert.equal(queue.length,0)};
}
const identity=():Step[]=>[
 {sql:/FROM sessions session/,rows:[{session_id:randomUUID(),user_id:user}]},
 {sql:/FROM persons/,rows:[{person_id:person}]},
];
const organization=():Step=>({sql:/FROM organizations.*FOR UPDATE/,rows:[{id:org,status:'ACTIVE'}],check:args=>assert.deepEqual(args,[org])});
const membership=():Step=>({sql:/FROM organization_members[\s\S]*revoked_at IS NULL[\s\S]*role IN \('OWNER','ADMIN'\)[\s\S]*FOR SHARE/,rows:[{id:randomUUID()}],check:args=>assert.deepEqual(args,[org,user])});
const locked=(status='DRAFT',revision=1):Step=>({sql:/FROM service_offers.*organization_id=\$2::uuid AND professional_id IS NULL FOR UPDATE/,rows:[{status,revision}],check:args=>assert.deepEqual(args,[offer,org])});
const activity=(blocked:boolean):Step=>({sql:/platform_moderation_cases[\s\S]*service_requests[\s\S]*service_assignments/,rows:[{blocked}],check:args=>assert.deepEqual(args,[offer])});
const edit=(db:Pick<PoolClient,'query'>,proof=token)=>updateOwnOrganizationOfferDraft(db,proof,pepper,org,offer,'"1"',{title:' Updated lesson ',price_label:null});
test('invalid bearer never reaches SQL',async()=>{const f=fixture([]);await assert.rejects(edit(f.db,'bad'),UnauthorizedException);f.done();});
test('foreign organization, missing unrestricted membership or foreign offer is concealed',async()=>{
 for(const steps of [[...identity(),{...organization(),rows:[]}],[...identity(),organization(),{...membership(),rows:[]}],[...identity(),organization(),membership(),{...locked(),rows:[]}]]){const f=fixture(steps);await assert.rejects(edit(f.db),NotFoundException);f.done();}
});
test('stale, published and archived offers cannot be edited',async()=>{
 for(const row of [locked('DRAFT',2),locked('PUBLISHED'),locked('ARCHIVED')]){const f=fixture([...identity(),organization(),membership(),row]);await assert.rejects(edit(f.db),ConflictException);f.done();}
});
test('active moderation or obligations block draft and paused edits',async()=>{
 for(const status of ['DRAFT','PAUSED']){const f=fixture([...identity(),organization(),membership(),locked(status),activity(true)]);await assert.rejects(edit(f.db),ConflictException);f.done();}
});
test('unpublished edits preserve lifecycle and increment exact revision',async()=>{
 for(const status of ['DRAFT','PAUSED']){
  const row={id:offer,definition_id:definition,title:'Updated lesson',status:status.toLowerCase(),revision:2,delivery_mode:'online',price_label:null};
  const f=fixture([...identity(),organization(),membership(),locked(status),activity(false),{sql:/UPDATE service_offers.*revision=revision\+1.*status::text=\$8/,rows:[row],check:args=>assert.deepEqual(args,[offer,org,1,true,'Updated lesson',true,null,status])}]);
  assert.deepEqual(await edit(f.db),row);f.done();
 }
});
test('guarded write failure is conflict',async()=>{const f=fixture([...identity(),organization(),membership(),locked(),activity(false),{sql:/UPDATE service_offers/,rows:[]}]);await assert.rejects(edit(f.db),ConflictException);f.done();});
