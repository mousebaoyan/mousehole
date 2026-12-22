-- Where a vote came from, as for reactions and boosts (design §10.1). The audit log tells for the
-- votes already there: the last one someone cast in a poll is the one that stands.
ALTER TABLE poll_votes
  ADD COLUMN via text NOT NULL DEFAULT 'web' CHECK (via IN ('web', 'bot', 'agent'));

UPDATE poll_votes v
SET via = CASE users.role WHEN 'bot' THEN 'bot' ELSE 'agent' END
FROM (
  SELECT DISTINCT ON (actor_id, target_id) actor_id, target_id, token_id
  FROM audit_logs WHERE action = 'poll.vote'
  ORDER BY actor_id, target_id, id DESC
) last
JOIN api_tokens ON api_tokens.id = last.token_id
JOIN users ON users.id = api_tokens.user_id
WHERE v.user_id = last.actor_id AND v.thread_id = last.target_id;
