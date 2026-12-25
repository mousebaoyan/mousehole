-- What 鼠兜 tells of itself (design §6.8): a day of one version of it on a phone, in numbers. Never
-- what someone read, planned or searched for. Kept 90 days.
CREATE TABLE app_days (
  user_id    integer NOT NULL REFERENCES users (id),
  -- The login on that phone. Not a reference: signing out ends it.
  session_id integer NOT NULL,
  day        date    NOT NULL,
  version    text    NOT NULL,
  android    text    NOT NULL,
  phone      text    NOT NULL,
  -- How often each thing happened, by its name in the app, e.g. {"page.thread": 12, "use.reply": 1}.
  counts     jsonb   NOT NULL,
  -- How long each one took, e.g. {"start": [812, 640]} in milliseconds.
  times      jsonb   NOT NULL,
  -- What was on last: the phone's switches the reminders hang on, and choices made in the app.
  switches   text[]  NOT NULL,
  -- Where the app ended by itself or stopped answering: [{ at, frozen, trace }].
  crashes    jsonb   NOT NULL,
  PRIMARY KEY (user_id, session_id, day, version)
);
CREATE INDEX app_days_day ON app_days (day);
