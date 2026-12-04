CREATE TABLE review_reports (
 id uuid PRIMARY KEY,
 review_id uuid NOT NULL REFERENCES reviews(id) ON DELETE RESTRICT ON UPDATE CASCADE,
 reporter_person_id uuid REFERENCES persons(id) ON DELETE SET NULL ON UPDATE CASCADE,
 reason_code text NOT NULL,
 created_at timestamptz(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
 CONSTRAINT review_report_reason CHECK (reason_code IN ('PERSONAL_DATA','ABUSE','SPAM','UNVERIFIED_EXPERIENCE','IRRELEVANT_CONTENT')),
 CONSTRAINT review_report_once UNIQUE (review_id,reporter_person_id)
);
CREATE INDEX review_report_review_created_idx ON review_reports(review_id,created_at);
