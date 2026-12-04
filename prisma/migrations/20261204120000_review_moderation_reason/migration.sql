ALTER TABLE review_moderation_events ADD COLUMN reason_code text;
-- Historical events remain immutable and explicitly have no recorded reason.
ALTER TABLE review_moderation_events ADD CONSTRAINT review_moderation_reason_code
 CHECK (reason_code IS NULL OR (
  (to_state='HIDDEN' AND reason_code IN ('PERSONAL_DATA','ABUSE','SPAM','UNVERIFIED_EXPERIENCE','IRRELEVANT_CONTENT')) OR
  (to_state='PUBLISHED' AND reason_code='POLICY_COMPLIANT')
 ));
