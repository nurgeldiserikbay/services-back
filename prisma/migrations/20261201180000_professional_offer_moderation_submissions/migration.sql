-- Immutable intake binds a case to exactly one submitted offer revision.
-- Existing decisions are preserved; new intake remains internal until HTTP gates are added.
CREATE TABLE professional_offer_moderation_submissions (
 case_id UUID PRIMARY KEY REFERENCES platform_moderation_cases(id) ON DELETE RESTRICT,
 offer_id UUID NOT NULL REFERENCES service_offers(id) ON DELETE RESTRICT,
 offer_revision INTEGER NOT NULL CHECK (offer_revision >= 1),
 submitted_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT offer_submission_revision_unique UNIQUE(offer_id,offer_revision)
);

CREATE FUNCTION enforce_offer_moderation_submission_insert()
RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE offer_row RECORD;
DECLARE case_row RECORD;
BEGIN
 SELECT professional_id,organization_id,revision,status INTO offer_row
 FROM service_offers WHERE id=NEW.offer_id FOR SHARE;
 IF NOT FOUND OR offer_row.professional_id IS NULL OR offer_row.organization_id IS NOT NULL
 OR offer_row.revision<>NEW.offer_revision OR offer_row.status NOT IN ('DRAFT','PAUSED') THEN
  RAISE EXCEPTION 'Submission requires current personal offer revision' USING ERRCODE='23514';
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

CREATE TRIGGER offer_moderation_submission_insert_guard
 BEFORE INSERT ON professional_offer_moderation_submissions
 FOR EACH ROW EXECUTE FUNCTION enforce_offer_moderation_submission_insert();

CREATE FUNCTION prevent_offer_moderation_submission_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'Offer moderation submission is immutable' USING ERRCODE='23514';
END;
$$;

CREATE TRIGGER offer_moderation_submission_immutable
 BEFORE UPDATE OR DELETE ON professional_offer_moderation_submissions
 FOR EACH ROW EXECUTE FUNCTION prevent_offer_moderation_submission_mutation();
