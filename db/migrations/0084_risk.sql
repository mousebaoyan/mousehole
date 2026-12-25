-- 风控 (design §10.2): what signed-in people read, the rules that watch it, and what a ban made by
-- them rests on.

-- Someone whose reading went over a limit. One case at a time is open for a person: watched while
-- only lower limits were passed, banned past a higher one or by an admin. Cleared once lifted or
-- found fine; what they read before that no longer counts.
CREATE TABLE risk_cases (
  id         integer     GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    integer     NOT NULL REFERENCES users (id),
  status     text        NOT NULL CHECK (status IN ('watched', 'banned', 'cleared')),
  -- The limits passed: [{ rule, level, value, limit }], each with the highest value it reached.
  tripped    jsonb       NOT NULL DEFAULT '[]',
  opened_at  timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  cleared_at timestamptz,
  -- When an admin first opened it; until then it is counted in the menu.
  seen_at    timestamptz,
  -- Set as it is cleared: the rules may still watch this person but not ban them.
  trusted    boolean     NOT NULL DEFAULT false,
  CHECK ((status = 'cleared') = (cleared_at IS NOT NULL))
);
CREATE UNIQUE INDEX risk_cases_open ON risk_cases (user_id) WHERE status <> 'cleared';
CREATE INDEX risk_cases_user ON risk_cases (user_id);

-- What was done about a case and what was said when they appealed, in order. No author: the forum
-- itself.
CREATE TABLE risk_notes (
  id         integer     GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  case_id    integer     NOT NULL REFERENCES risk_cases (id) ON DELETE CASCADE,
  author_id  integer     REFERENCES users (id),
  action     text        NOT NULL CHECK (action IN ('watch', 'ban', 'clear', 'note')),
  text       text        NOT NULL DEFAULT '',
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX risk_notes_case ON risk_notes (case_id);

-- A row for each page and API request of someone signed in or their Agent, which the rules count.
-- Those of a person's case are the ones since the case before it was cleared, until it was itself:
-- by the time alone, so that each belongs to one, whenever it is written. Kept 30 days; those of a
-- case as long as it needs them.
CREATE TABLE access_log (
  id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  user_id    integer     NOT NULL REFERENCES users (id),
  at         timestamptz NOT NULL,
  ip         inet,
  user_agent text        NOT NULL,
  -- The login or the token it came with. Not references: a ban ends both.
  session_id integer,
  token_id   integer,
  method     text        NOT NULL,
  -- Without the query, which may hold what was searched for.
  path       text        NOT NULL,
  status     smallint    NOT NULL,
  -- What it gave to read, or `read` for a thread reported read (modules/risk/reads.ts).
  kind       text        CHECK (kind IN ('thread', 'post', 'user', 'list', 'lookup', 'read')),
  -- Of which thread, floor or person, as asked for.
  target     text,
  -- The thread read, also by a single floor, and whether nobody had replied to it for a week by
  -- then.
  thread_id  integer,
  old        boolean     NOT NULL DEFAULT false,
  -- Fetched by the phone app for a row in sight, not opened.
  ahead      boolean     NOT NULL DEFAULT false
);
CREATE INDEX access_log_user ON access_log (user_id, at);
CREATE INDEX access_log_at ON access_log (at);
