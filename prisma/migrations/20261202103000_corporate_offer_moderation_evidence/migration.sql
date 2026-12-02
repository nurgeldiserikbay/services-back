-- Forward-only extension: both personal and corporate offers use the same revision-bound evidence.
-- Preserve historical rows and the existing trigger identities.

CREATE OR REPLACE FUNCTION enforce_offer_moderation_submission_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE offer_row RECORD;
DECLARE case_row RECORD;
BEGIN
 SELECT professional_id,organization_id,revision,status INTO offer_row
 FROM service_offers WHERE id=NEW.offer_id FOR SHARE;
 IF NOT FOUND OR (offer_row.professional_id IS NULL) = (offer_row.organization_id IS NULL)
 OR offer_row.revision<>NEW.offer_revision OR offer_row.status NOT IN ('DRAFT','PAUSED') THEN
  RAISE EXCEPTION 'Submission requires current single-owner offer revision' USING ERRCODE='23514';
 END IF;
 SELECT resource_scope,subject_kind,state INTO case_row
 FROM platform_moderation_cases WHERE id=NEW.case_id FOR SHARE;
 IF NOT FOUND OR case_row.resource_scope<>('offer:'||NEW.offer_id::text)
 OR case_row.subject_kind<>'offer' OR case_row.state<>'triage' THEN
  RAISE EXCEPTION 'Submission requires matching triage case' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION enforce_offer_moderation_decision_insert()
 RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE offer_row RECORD;
DECLARE case_row RECORD;
BEGIN
 -- Offer before case: callers must use the same locking order.
 SELECT professional_id,organization_id,revision,status INTO offer_row
 FROM service_offers WHERE id=NEW.offer_id FOR SHARE;
 IF NOT FOUND OR (offer_row.professional_id IS NULL) = (offer_row.organization_id IS NULL) OR
    offer_row.revision<>NEW.offer_revision OR
    offer_row.status NOT IN ('DRAFT','PAUSED') THEN
  RAISE EXCEPTION 'Offer decision requires current single-owner offer revision'
   USING ERRCODE='23514';
 END IF;
 SELECT resource_scope,subject_kind,state INTO case_row
 FROM platform_moderation_cases WHERE id=NEW.case_id FOR SHARE;
 IF NOT FOUND OR case_row.subject_kind<>'offer' OR
    case_row.resource_scope<>('offer:'||NEW.offer_id::text) OR
    case_row.state<>'closed' THEN
  RAISE EXCEPTION 'Offer decision requires closed matching offer case'
   USING ERRCODE='23514';
 END IF;
 -- Corporate decisions must always have matching intake and both review steps.
 IF offer_row.organization_id IS NOT NULL AND (
  NOT EXISTS (SELECT 1 FROM professional_offer_moderation_submissions s
   WHERE s.case_id=NEW.case_id AND s.offer_id=NEW.offer_id AND s.offer_revision=NEW.offer_revision)
  OR NOT EXISTS (SELECT 1 FROM professional_offer_review_transitions t
   WHERE t.case_id=NEW.case_id AND t.offer_id=NEW.offer_id AND t.offer_revision=NEW.offer_revision AND t.to_state='decision')
 ) THEN
  RAISE EXCEPTION 'Corporate decision requires completed review evidence' USING ERRCODE='23514';
 END IF;
 RETURN NEW;
END;
$$;

CREATE OR REPLACE FUNCTION enforce_offer_review_transition_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE offer_row RECORD;
DECLARE case_row RECORD;
BEGIN
 SELECT professional_id,organization_id,revision,status INTO offer_row
 FROM service_offers WHERE id=NEW.offer_id FOR SHARE;
 IF NOT FOUND OR (offer_row.professional_id IS NULL) = (offer_row.organization_id IS NULL)
 OR offer_row.revision<>NEW.offer_revision OR offer_row.status NOT IN ('DRAFT','PAUSED') THEN
  RAISE EXCEPTION 'Transition requires current single-owner offer revision' USING ERRCODE='23514';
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
