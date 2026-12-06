-- Companies: moderation intake for organizations and the relation type of an affiliation.

-- docs/ru/03: kind of relationship, worded without legal claims.
ALTER TABLE affiliations ADD COLUMN relation_type VARCHAR(16);
ALTER TABLE affiliations ADD CONSTRAINT affiliations_relation_type_check
  CHECK (relation_type IS NULL OR relation_type IN ('employee','contractor','renter','partner'));
-- At most one open invitation per company/profile pair (ACTIVE is already unique).
CREATE UNIQUE INDEX affiliations_one_open_invite
  ON affiliations (organization_id, professional_id) WHERE status = 'INVITED';

-- One submission row per organization moderation case; the case is the audit anchor.
CREATE TABLE organization_moderation_submissions (
  case_id UUID PRIMARY KEY REFERENCES platform_moderation_cases(id) ON DELETE RESTRICT,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  submitted_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX organization_moderation_submissions_org_idx
  ON organization_moderation_submissions (organization_id, submitted_at);

CREATE TABLE organization_moderation_decisions (
  id UUID PRIMARY KEY,
  case_id UUID NOT NULL UNIQUE REFERENCES platform_moderation_cases(id) ON DELETE RESTRICT,
  organization_id UUID NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  actor_staff_id UUID NOT NULL REFERENCES platform_admin_staff(id) ON DELETE RESTRICT,
  decision VARCHAR(8) NOT NULL CHECK (decision IN ('APPROVE','REJECT')),
  decided_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE OR REPLACE FUNCTION organization_moderation_rows_immutable() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'Organization moderation records are append-only' USING ERRCODE='23514';
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER organization_moderation_submissions_immutable
  BEFORE UPDATE OR DELETE ON organization_moderation_submissions
  FOR EACH ROW EXECUTE FUNCTION organization_moderation_rows_immutable();
CREATE TRIGGER organization_moderation_decisions_immutable
  BEFORE UPDATE OR DELETE ON organization_moderation_decisions
  FOR EACH ROW EXECUTE FUNCTION organization_moderation_rows_immutable();
