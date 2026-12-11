-- Allow an Apple Mail account, served by the Mac bridge (src/applemail). Existing rows stay valid.
ALTER TABLE accounts DROP CONSTRAINT accounts_kind_check, ADD CONSTRAINT accounts_kind_check CHECK (kind IN ('gmail', 'imap', 'microsoft', 'applemail'));
