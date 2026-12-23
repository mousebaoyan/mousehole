-- The phone app (design §6.8).

-- A session whose phone shows notifications: reminder emails wait for it to say it has.
ALTER TABLE sessions ADD COLUMN notifies boolean NOT NULL DEFAULT false;
-- The notification a waiting reminder tells of, and how many it had merged by then: a phone says
-- which it has shown, and with how many. NULL for mail that waits for no phone.
ALTER TABLE mail_queue
  ADD COLUMN notification_id bigint REFERENCES notifications (id) ON DELETE SET NULL,
  ADD COLUMN notification_count integer;

-- Keys of people signed in as well, for an app that sends again after losing the connection.
ALTER TABLE idempotency_keys
  DROP CONSTRAINT idempotency_keys_pkey,
  ALTER COLUMN token_id DROP NOT NULL,
  ADD COLUMN user_id integer REFERENCES users (id),
  ADD CHECK (num_nonnulls(token_id, user_id) = 1),
  ADD UNIQUE NULLS NOT DISTINCT (token_id, user_id, key);
