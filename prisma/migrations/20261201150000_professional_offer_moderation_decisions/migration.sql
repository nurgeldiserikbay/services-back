-- Forward-only preparation of offer-specific moderation evidence.
-- No HTTP authorization or release switch is introduced by this migration.
ALTER TABLE platform_moderation_cases
 DROP CONSTRAINT platform_moderation_cases_subject_kind_check;
ALTER TABLE platform_moderation_cases
 ADD CONSTRAINT platform_moderation_cases_subject_kind_check
 CHECK (subject_kind IN ('professional','organization','review','affiliation','offer'));

CREATE TABLE professional_offer_moderation_decisions (
 id UUID PRIMARY KEY,
 case_id UUID NOT NULL UNIQUE REFERENCES platform_moderation_cases(id) ON DELETE RESTRICT,
 offer_id UUID NOT NULL REFERENCES service_offers(id) ON DELETE RESTRICT,
 offer_revision INTEGER NOT NULL CHECK (offer_revision >= 1),
 actor_staff_id UUID NOT NULL REFERENCES platform_admin_staff(id) ON DELETE RESTRICT,
 decision VARCHAR(16) NOT NULL CHECK (decision IN ('APPROVE','REJECT')),
 decided_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX offer_moderation_revision_idx
 ON professional_offer_moderation_decisions(offer_id,offer_revision,decided_at);

CREATE FUNCTION enforce_offer_moderation_decision_insert()
 RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE offer_row RECORD;
DECLARE case_row RECORD;
BEGIN
 -- Offer before case: callers must use the same locking order.
 SELECT professional_id,organization_id,revision,status INTO offer_row
 FROM service_offers WHERE id=NEW.offer_id FOR SHARE;
 IF NOT FOUND OR offer_row.professional_id IS NULL OR
    offer_row.organization_id IS NOT NULL OR
    offer_row.revision<>NEW.offer_revision OR
    offer_row.status NOT IN ('DRAFT','PAUSED') THEN
  RAISE EXCEPTION 'Offer decision requires current personal offer revision'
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
 RETURN NEW;
END;
$$;
CREATE TRIGGER offer_moderation_decision_insert_guard
 BEFORE INSERT ON professional_offer_moderation_decisions
 FOR EACH ROW EXECUTE FUNCTION enforce_offer_moderation_decision_insert();

CREATE FUNCTION prevent_offer_moderation_decision_mutation()
 RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'Offer moderation evidence is immutable'
  USING ERRCODE='23514';
END;
$$;
CREATE TRIGGER offer_moderation_decision_immutable
 BEFORE UPDATE OR DELETE ON professional_offer_moderation_decisions
 FOR EACH ROW EXECUTE FUNCTION prevent_offer_moderation_decision_mutation();
