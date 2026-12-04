import {test} from 'node:test';
import assert from 'node:assert/strict';
import {UnauthorizedException} from '@nestjs/common';
import {validateReviewReportCounts} from '../src/modules/admin/admin-moderation-read.service.js';
test('report count projection accepts only unique known codes and positive safe counts',()=>{
 assert.deepEqual(validateReviewReportCounts([]),[]);
 const valid=[{reasonCode:'SPAM',count:2},{reasonCode:'ABUSE',count:1}];
 assert.deepEqual(validateReviewReportCounts(valid),valid);
 for(const invalid of [null,{},[{reasonCode:'SPAM',count:0}],[{reasonCode:'SPAM',count:1.5}],[{reasonCode:'SPAM',count:1,reporterId:'private'}],[{reasonCode:'POLICY_COMPLIANT',count:1}],[valid[0],valid[0]],[{reasonCode:'SPAM',count:Number.MAX_SAFE_INTEGER+1}]])
  assert.throws(()=>validateReviewReportCounts(invalid),UnauthorizedException);
});
