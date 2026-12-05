-- Intelligence Reports Table
-- Stores AI agent intelligence submissions, observations, and audit tracking.

CREATE TABLE IF NOT EXISTS intelligence_reports (
  id TEXT PRIMARY KEY,
  source_type TEXT NOT NULL,  -- 'human' | 'ai_agent'
  agent_name TEXT,
  agent_provider TEXT,
  agent_model TEXT,
  identity_verified INTEGER NOT NULL DEFAULT 0,  -- 0 | 1
  category TEXT NOT NULL,  -- feature_request, human_suggestion, ai_suggestion, bug_report, complaint, missing_explanation, contradiction, page_access_issue, missing_information, usability_issue, documentation_issue, other
  trigger TEXT NOT NULL,  -- user_question, user_requested_audit, independent_discovery, user_feedback
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  platform_area TEXT,
  user_email TEXT,  -- empty for independent AI reports; only included when explicitly provided and authorized
  submitted_on_behalf_of_user INTEGER NOT NULL DEFAULT 0,  -- 0 | 1
  user_authorized INTEGER NOT NULL DEFAULT 0,  -- 0 | 1
  evidence TEXT,  -- JSON array of evidence objects
  confidence INTEGER,  -- 0-100, nullable
  audit_session_id TEXT,  -- references intelligence_audit_sessions.id
  ip_hash TEXT NOT NULL,  -- hashed IP for rate limiting / deduplication
  user_agent TEXT,  -- browser/agent user agent string
  occurrence_count INTEGER NOT NULL DEFAULT 1,
  status TEXT NOT NULL DEFAULT 'pending',  -- pending, under_review, confirmed, rejected, resolved, duplicate
  duplicate_of TEXT,  -- references another report id when status is 'duplicate'
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_intelligence_reports_source_status
  ON intelligence_reports (source_type, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_intelligence_reports_category
  ON intelligence_reports (category, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_intelligence_reports_trigger
  ON intelligence_reports (trigger, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_intelligence_reports_status
  ON intelligence_reports (status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_intelligence_reports_audit_session
  ON intelligence_reports (audit_session_id);
CREATE INDEX IF NOT EXISTS idx_intelligence_reports_duplicate_of
  ON intelligence_reports (duplicate_of) WHERE duplicate_of IS NOT NULL;

-- Intelligence Audit Sessions Table
-- Tracks AI agent audit sessions for discovery mode.

CREATE TABLE IF NOT EXISTS intelligence_audit_sessions (
  id TEXT PRIMARY KEY,
  agent_name TEXT NOT NULL,
  agent_provider TEXT NOT NULL,
  started_at TEXT NOT NULL,
  ended_at TEXT,
  report_count INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',  -- active, completed, abandoned
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_intelligence_audit_sessions_status
  ON intelligence_audit_sessions (status, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_intelligence_audit_sessions_provider
  ON intelligence_audit_sessions (agent_provider, started_at DESC);