CREATE TABLE review_moderation_events (
 id uuid PRIMARY KEY,
 review_id uuid NOT NULL REFERENCES reviews(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 actor_staff_id uuid NOT NULL REFERENCES platform_admin_staff(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 from_state "ReviewStatus" NOT NULL,
 to_state "ReviewStatus" NOT NULL,
 occurred_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT review_moderation_transition CHECK (
 (from_state='SUBMITTED' AND to_state='UNDER_REVIEW') OR
 (from_state='UNDER_REVIEW' AND to_state IN ('PUBLISHED','HIDDEN')) OR
 (from_state='PUBLISHED' AND to_state='HIDDEN')
 )
);
CREATE INDEX review_moderation_event_review_idx ON review_moderation_events(review_id,occurred_at);
CREATE FUNCTION reject_review_moderation_event_mutation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
 RAISE EXCEPTION 'Review moderation evidence is append-only';
END;
$$;
CREATE TRIGGER review_moderation_events_immutable BEFORE UPDATE OR DELETE ON review_moderation_events
 FOR EACH ROW EXECUTE FUNCTION reject_review_moderation_event_mutation();
CREATE TRIGGER review_moderation_events_no_truncate BEFORE TRUNCATE ON review_moderation_events
 FOR EACH STATEMENT EXECUTE FUNCTION reject_review_moderation_event_mutation();
