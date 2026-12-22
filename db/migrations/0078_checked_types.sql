-- Like every other column that takes one of a few values, so the code knows them too.
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check
  CHECK (type IN ('reply', 'thread_reply', 'mention', 'like', 'boost', 'watching', 'following',
    'solved', 'moderation', 'suggestion', 'level', 'lottery', 'badge', 'sponsor'));
-- No longer written; events are kept a week, so only a database left alone since still has it.
DELETE FROM events WHERE type = 'notification.created';
ALTER TABLE events ADD CONSTRAINT events_type_check
  CHECK (type IN ('thread.created', 'post.created', 'post.updated', 'post.deleted',
    'thread.solved', 'thread.merged', 'content.pending', 'member.activated', 'report.created',
    'lottery.drawn', 'badge.granted'));
