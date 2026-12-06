-- A rejection's reason in words (UXT-5 N2). Written by serve with the
-- decision (the table grants serve SELECT and INSERT only, so the reason is
-- never changed afterwards); text a person typed, which every interface
-- renders as untrusted data. At most 1000 characters, no control characters
-- other than line breaks and tabs, and only on a rejection.
ALTER TABLE approvals.plan_approvals
  ADD COLUMN reason text NULL,
  ADD CONSTRAINT plan_approvals_reason_check CHECK (
    reason IS NULL
    OR (decision = 'rejected'
        AND char_length(reason) BETWEEN 1 AND 1000
        AND reason !~ '[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]'
        AND btrim(reason) <> '')
  );
