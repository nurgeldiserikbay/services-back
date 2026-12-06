-- First-instance moderation intake for professional profiles.
-- Publication already required an APPROVE decision, but nothing could open a
-- professional case for a new profile, so no specialist could ever publish.
CREATE TABLE professional_profile_moderation_submissions (
 case_id UUID PRIMARY KEY REFERENCES platform_moderation_cases(id) ON DELETE RESTRICT,
 profile_id UUID NOT NULL REFERENCES professional_profiles(id) ON DELETE RESTRICT,
 profile_version INTEGER NOT NULL CHECK (profile_version >= 1),
 submitted_at TIMESTAMPTZ(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT profile_submission_version_unique UNIQUE(profile_id,profile_version)
);

CREATE FUNCTION prevent_profile_moderation_submission_mutation()
RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'Profile moderation submission is immutable' USING ERRCODE='23514';
END;
$$;

CREATE TRIGGER profile_moderation_submission_immutable
 BEFORE UPDATE OR DELETE ON professional_profile_moderation_submissions
 FOR EACH ROW EXECUTE FUNCTION prevent_profile_moderation_submission_mutation();
