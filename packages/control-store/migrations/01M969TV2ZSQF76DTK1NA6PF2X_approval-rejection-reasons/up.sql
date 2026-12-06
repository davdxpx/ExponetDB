-- A rejection's reason in words (UXT-5 N2). Written by serve with the
-- decision (the table grants serve SELECT and INSERT only, so the reason is
-- never changed afterwards); text a person typed, which every interface
-- renders as untrusted data. At most 1000 characters, only on a rejection,
-- and none of the characters MCP escapes in foreign text (control characters
-- other than tabs and line breaks, C1, bidirectional, zero-width and other
-- invisible format characters, line and paragraph separators, tags). It is
-- permanent (also in the audit), so it holds no personal data or secret.
ALTER TABLE approvals.plan_approvals
  ADD COLUMN reason text NULL,
  ADD CONSTRAINT plan_approvals_reason_check CHECK (
    reason IS NULL
    OR (decision = 'rejected'
        AND char_length(reason) BETWEEN 1 AND 1000
        AND reason !~ '[\x01-\x08\x0B\x0C\x0E-\x1F\x7F-\x9F\u00AD\u061C\u180E\u200B-\u200F\u2028-\u202E\u2060-\u206F\uFEFF\uFFF9-\uFFFB\U000E0000-\U000E007F]'
        AND btrim(reason) <> '')
  );
