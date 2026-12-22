-- Deleting or hiding the newest floor used to leave the thread's last activity where it was. It is
-- when the newest of the floors everyone sees was written, and by whom.
UPDATE threads SET last_post_at = last.created_at, last_poster_id = last.author_id
FROM (
  SELECT DISTINCT ON (thread_id) thread_id, created_at, author_id FROM posts
  WHERE status = 'visible' AND deleted_at IS NULL
  ORDER BY thread_id, created_at DESC, id DESC
) last
WHERE last.thread_id = threads.id AND (last.created_at, last.author_id)
  IS DISTINCT FROM (threads.last_post_at, threads.last_poster_id);
