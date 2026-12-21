-- One Orbit ticket that the bridge created. Several Owlee issues can point to it.
CREATE TABLE tickets (
  task_id TEXT PRIMARY KEY,
  identifier TEXT NOT NULL,
  url TEXT NOT NULL,
  app_slug TEXT NOT NULL,
  title_key TEXT NOT NULL,
  -- open: being worked on. fixed: a PR merged (or the ticket went to Done), 3-day watch running.
  -- verified: no recurrence in 3 days. closed: cancelled, duplicate or deleted in Orbit.
  state TEXT NOT NULL,
  fixed_at INTEGER,
  fix_url TEXT,
  owlee_resolved INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE UNIQUE INDEX tickets_identifier ON tickets (identifier);
CREATE INDEX tickets_match ON tickets (app_slug, title_key, state);
CREATE INDEX tickets_state ON tickets (state);

-- One Owlee error issue that alerted.
CREATE TABLE issues (
  owlee_issue_id TEXT PRIMARY KEY,
  short_id TEXT NOT NULL,
  app_slug TEXT NOT NULL,
  title TEXT NOT NULL,
  title_key TEXT NOT NULL,
  owlee_url TEXT NOT NULL,
  -- offered: waiting for a click. linked: tracked by task_id. ignored: ignored in Owlee.
  status TEXT NOT NULL,
  task_id TEXT REFERENCES tickets (task_id),
  chat_message_id TEXT,
  -- The Owlee event count already reported on the ticket.
  event_count INTEGER NOT NULL DEFAULT 0,
  last_comment_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX issues_task ON issues (task_id);

-- Deliveries already handled, so a retried webhook does nothing twice.
CREATE TABLE processed (
  key TEXT PRIMARY KEY,
  at INTEGER NOT NULL
);
