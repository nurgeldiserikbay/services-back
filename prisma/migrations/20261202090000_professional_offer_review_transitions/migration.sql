-- Append-only evidence for sequential offer review transitions.
ALTER TABLE professional_offer_moderation_submissions
 ADD CONSTRAINT offer_submission_identity_unique UNIQUE(case_id,offer_id,offer_revision);

CREATE TABLE professional_offer_review_transitions (
 case_id UUID NOT NULL,
 offer_id UUID NOT NULL,
 offer_revision INTEGER NOT NULL CHECK (offer_revision >= 1),
 actor_staff_id UUID NOT NULL REFERENCES platform_admin_staff(id) ON DELETE RESTRICT,
 from_state VARCHAR(16) NOT NULL,
 to_state VARCHAR(16) NOT NULL,
 transitioned_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 PRIMARY KEY(case_id,to_state),
 FOREIGN KEY(case_id,offer_id,offer_revision)
  REFERENCES professional_offer_moderation_submissions(case_id,offer_id,offer_revision) ON DELETE RESTRICT,
 CHECK ((from_state='triage' AND to_state='in_review') OR
        (from_state='in_review' AND to_state='decision'))
);

CREATE FUNCTION enforce_offer_review_transition_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE offer_row RECORD;
DECLARE case_row RECORD;
BEGIN
 SELECT professional_id,organization_id,revision,status INTO offer_row
 FROM service_offers WHERE id=NEW.offer_id FOR SHARE;
 IF NOT FOUND OR offer_row.professional_id IS NULL OR offer_row.organization_id IS NOT NULL
 OR offer_row.revision<>NEW.offer_revision OR offer_row.status NOT IN ('DRAFT','PAUSED') THEN
  RAISE EXCEPTION 'Transition requires current personal offer revision' USING ERRCODE='23514';
 END IF;
 SELECT resource_scope,subject_kind,state INTO case_row
 FROM platform_moderation_cases WHERE id=NEW.case_id FOR SHARE;
 IF NOT FOUND OR case_row.resource_scope<>('offer:'||NEW.offer_id::text)
 OR case_row.subject_kind<>'offer' OR case_row.state<>NEW.to_state THEN
  RAISE EXCEPTION 'Transition requires matching case state' USING ERRCODE='23514';
 END IF;
 IF NEW.to_state='decision' AND NOT EXISTS (
  SELECT 1 FROM professional_offer_review_transitions
  WHERE case_id=NEW.case_id AND to_state='in_review'
 ) THEN
  RAISE EXCEPTION 'Transition requires preceding review evidence' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$$;

CREATE TRIGGER offer_review_transition_insert_guard
 BEFORE INSERT ON professional_offer_review_transitions
 FOR EACH ROW EXECUTE FUNCTION enforce_offer_review_transition_insert();

CREATE TRIGGER offer_review_transition_immutable
 BEFORE UPDATE OR DELETE ON professional_offer_review_transitions
 FOR EACH ROW EXECUTE FUNCTION prevent_offer_moderation_submission_mutation();
