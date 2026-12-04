import {test} from 'node:test';
import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {BadRequestException,ConflictException,UnauthorizedException} from '@nestjs/common';
import {authorizeReviewModeration,parseReviewModerationCommand} from '../src/modules/admin/review-moderation-policy.js';
import type {VerifiedAdminPrincipal} from '../src/modules/admin/admin-authorization.policy.js';
const now=1800000000000,id=randomUUID();
const principal:VerifiedAdminPrincipal={userId:randomUUID(),role:'operator',sessionExpiresAt:now+1000,mfaVerifiedAt:now-1000,resourceScopes:['review:'+id]};
test('review moderation requires explicit scoped current MFA authority',()=>{
 const cmd=parseReviewModerationCommand(id,{action:'START_REVIEW',expected_state:'SUBMITTED'});
 for(const role of ['owner','admin','operator'] as const)
  assert.equal(authorizeReviewModeration({...principal,role},cmd,'SUBMITTED',now),'UNDER_REVIEW');
 for(const p of [null,{...principal,role:'auditor' as const},{...principal,resourceScopes:['professional:'+id]},{...principal,sessionExpiresAt:now},{...principal,mfaVerifiedAt:now-900001}])
  assert.throws(()=>authorizeReviewModeration(p,cmd,'SUBMITTED',now),UnauthorizedException);
});
test('review state machine rejects skipped, stale and terminal transitions',()=>{
 for(const [action,from,to] of [['START_REVIEW','SUBMITTED','UNDER_REVIEW'],['PUBLISH','UNDER_REVIEW','PUBLISHED'],['HIDE','PUBLISHED','HIDDEN'],['HIDE','UNDER_REVIEW','HIDDEN'],['REMOVE','HIDDEN','REMOVED']] as const)
  assert.equal(authorizeReviewModeration(principal,parseReviewModerationCommand(id,{action,expected_state:from}),from,now),to);
 for(const [action,from] of [['PUBLISH','SUBMITTED'],['REMOVE','PUBLISHED'],['PUBLISH','REMOVED'],['PUBLISH','HIDDEN']] as const)
  assert.throws(()=>authorizeReviewModeration(principal,parseReviewModerationCommand(id,{action,expected_state:from}),from,now),ConflictException);
 assert.throws(()=>authorizeReviewModeration(principal,parseReviewModerationCommand(id,{action:'PUBLISH',expected_state:'UNDER_REVIEW'}),'HIDDEN',now),ConflictException);
});
test('review moderation command rejects extra fields and malformed payloads',()=>{
 for(const body of [null,[],{action:'PUBLISH',expected_state:'UNDER_REVIEW',actor_id:id},{action:'__proto__',expected_state:'SUBMITTED'},{action:'PUBLISH',expected_state:'invalid'}])
  assert.throws(()=>parseReviewModerationCommand(id,body),BadRequestException);
 assert.throws(()=>parseReviewModerationCommand('bad',{action:'PUBLISH',expected_state:'UNDER_REVIEW'}),BadRequestException);
});

test('review moderation reasons are action-specific and reject arbitrary strings',()=>{
 for(const reason_code of ['PERSONAL_DATA','ABUSE','SPAM','UNVERIFIED_EXPERIENCE','IRRELEVANT_CONTENT'])assert.equal(parseReviewModerationCommand(id,{action:'HIDE',expected_state:'PUBLISHED',reason_code}).reasonCode,reason_code);
 assert.equal(parseReviewModerationCommand(id,{action:'PUBLISH',expected_state:'UNDER_REVIEW',reason_code:'POLICY_COMPLIANT'}).reasonCode,'POLICY_COMPLIANT');
 for(const [action,reason_code] of [['HIDE','POLICY_COMPLIANT'],['PUBLISH','SPAM'],['START_REVIEW','SPAM'],['REMOVE','ABUSE'],['HIDE',null],['HIDE','arbitrary']])assert.throws(()=>parseReviewModerationCommand(id,{action,expected_state:'PUBLISHED',reason_code}),BadRequestException);
});
