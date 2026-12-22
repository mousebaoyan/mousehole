-- Never used: no thread was made with it, and the archives became threads and replies.
ALTER TABLE threads DROP CONSTRAINT threads_kind_check;
ALTER TABLE threads ADD CONSTRAINT threads_kind_check
  CHECK (kind IN ('discussion', 'question', 'poll', 'lottery'));
