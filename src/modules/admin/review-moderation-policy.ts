import {BadRequestException,ConflictException,UnauthorizedException} from '@nestjs/common';
import {canPerformAdminOperation,type VerifiedAdminPrincipal} from './admin-authorization.policy.js';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type ReviewState='SUBMITTED'|'UNDER_REVIEW'|'PUBLISHED'|'HIDDEN'|'REMOVED';
type Action='START_REVIEW'|'PUBLISH'|'HIDE'|'REMOVE';
const transitions:Readonly<Record<Action,Readonly<{from:readonly ReviewState[];to:ReviewState}>>>={
 START_REVIEW:{from:['SUBMITTED'],to:'UNDER_REVIEW'},
 PUBLISH:{from:['UNDER_REVIEW'],to:'PUBLISHED'},
 HIDE:{from:['UNDER_REVIEW','PUBLISHED'],to:'HIDDEN'},
 REMOVE:{from:['HIDDEN'],to:'REMOVED'},
};
export type ReviewModerationCommand=Readonly<{reviewId:string;action:Action;expectedState:ReviewState}>;

/** Proposed first-instance policy. No appeal, restoration or HTTP exposure. */
export function parseReviewModerationCommand(id:unknown,body:unknown):ReviewModerationCommand{
 if(typeof id!=='string'||!UUID.test(id)||!body||typeof body!=='object'||Object.getPrototypeOf(body)!==Object.prototype)
  throw new BadRequestException('Invalid review moderation command');
 const fields=Object.getOwnPropertyDescriptors(body);
 if(Reflect.ownKeys(body).length!==2||Object.keys(fields).sort().join(',')!=='action,expected_state'||
  Object.values(fields).some(d=>!d.enumerable||!Object.hasOwn(d,'value')))
  throw new BadRequestException('Invalid review moderation command');
 const action=fields.action.value,expectedState=fields.expected_state.value;
 if(typeof action!=='string'||!Object.hasOwn(transitions,action)||
  !['SUBMITTED','UNDER_REVIEW','PUBLISHED','HIDDEN','REMOVED'].includes(expectedState))
  throw new BadRequestException('Invalid review moderation command');
 return {reviewId:id.toLowerCase(),action:action as Action,expectedState};
}

/** Pure policy only. Mutation callers must lock and recheck live authority,
 * review state and eligibility, and append immutable evidence atomically. */
export function authorizeReviewModeration(principal:VerifiedAdminPrincipal|null,command:ReviewModerationCommand,actualState:ReviewState,now=Date.now()):ReviewState{
 if(!canPerformAdminOperation(principal,'moderation.decide','review:'+command.reviewId,now))
  throw new UnauthorizedException('Authentication required');
 const transition=transitions[command.action];
 if(actualState!==command.expectedState||!transition.from.includes(actualState))
  throw new ConflictException('Review moderation state conflict');
 return transition.to;
}
