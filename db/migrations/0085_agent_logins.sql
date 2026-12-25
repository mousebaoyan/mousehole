-- Who is at a login (design §6.7, §10.2): an Agent, when the browser says so or whoever is there
-- does. `asked`: they read as no person does, and are shown nothing more until they say which.
ALTER TABLE sessions
  ADD COLUMN reader text NOT NULL DEFAULT 'unasked'
    CHECK (reader IN ('unasked', 'asked', 'person', 'agent')),
  -- Since when; a person's word is good for a day.
  ADD COLUMN reader_since timestamptz NOT NULL DEFAULT now();

-- Asked for by an Agent, with a token or in a browser, which has limits of its own.
ALTER TABLE access_log ADD COLUMN agent boolean NOT NULL DEFAULT false;
UPDATE access_log SET agent = true WHERE token_id IS NOT NULL;
