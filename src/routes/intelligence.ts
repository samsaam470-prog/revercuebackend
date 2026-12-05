import { Hono } from 'hono';
import { tursoQuery, tursoExecute } from '../utils/turso';
import { generateId } from '../utils/ids';
import { jsonError } from '../utils/api-errors';
import { checkRateLimit } from '../services/rate-limit';
import { hashIp, clientIp, clientUserAgent } from '../utils/http';
import { logAdminAction, requireAdminUser } from '../services/admin-audit';
import type { Bindings } from '../types';

const VALID_CATEGORIES = [
  'feature_request', 'human_suggestion', 'ai_suggestion', 'bug_report',
  'complaint', 'missing_explanation', 'contradiction', 'page_access_issue',
  'missing_information', 'usability_issue', 'documentation_issue', 'other',
];

const VALID_TRIGGERS = ['user_question', 'user_requested_audit', 'independent_discovery', 'user_feedback'];

const VALID_STATUSES = ['pending', 'under_review', 'confirmed', 'rejected', 'resolved', 'duplicate'];

const VALID_AUDIT_STATUSES = ['active', 'completed', 'abandoned'];

// ---------------------------------------------------------------------------
// Public router: mounted at /api/intelligence
// ---------------------------------------------------------------------------

export const publicRouter = new Hono<{ Bindings: Bindings }>();

publicRouter.post('/report', async (c) => {
  const ip = clientIp(c);
  const limit = await checkRateLimit(c.env, 'intelligence_report:ip', 20, 86400000);
  if (!limit.allowed) return jsonError(c, 429, 'rate_limited', 'Too many submissions. Try again later.', { retry_after: Math.ceil(limit.retryAfter / 1000) });

  const body = await c.req.json().catch(() => ({}));
  const source_type = String(body.source_type ?? '').trim();
  if (!source_type || (source_type !== 'human' && source_type !== 'ai_agent')) {
    return jsonError(c, 400, 'invalid_payload', 'source_type must be "human" or "ai_agent".');
  }

  if (!VALID_CATEGORIES.includes(String(body.category ?? '').trim())) {
    return jsonError(c, 400, 'invalid_payload', `Invalid category.`);
  }

  if (!VALID_TRIGGERS.includes(String(body.trigger ?? '').trim())) {
    return jsonError(c, 400, 'invalid_payload', `Invalid trigger.`);
  }

  const title = String(body.title ?? '').trim();
  const description = String(body.description ?? '').trim();
  if (!title) return jsonError(c, 400, 'invalid_payload', 'Title is required.');
  if (!description) return jsonError(c, 400, 'invalid_payload', 'Description is required.');

  let agentName: string | undefined;
  let agentProvider: string | undefined;
  let agentModel: string | undefined;
  let identityVerified = false;

  if (source_type === 'ai_agent') {
    const agent = body.agent;
    if (agent && typeof agent === 'object') {
      agentName = String(agent.name ?? '').trim();
      agentProvider = String(agent.provider ?? '').trim();
      agentModel = String(agent.model ?? '').trim() || undefined;
      identityVerified = Boolean(agent.identity_verified);
    }
    if (!agentName) return jsonError(c, 400, 'invalid_payload', 'Agent name is required for ai_agent source_type.');
    if (!agentProvider) return jsonError(c, 400, 'invalid_payload', 'Agent provider is required for ai_agent source_type.');
  }

  let userEmail: string | null = null;
  if (body.user_email !== undefined && body.user_email !== null) {
    const email = String(body.user_email).trim();
    if (email) {
      if (!body.submitted_on_behalf_of_user || !body.user_authorized) {
        return jsonError(c, 400, 'invalid_payload', 'user_email requires submitted_on_behalf_of_user=true and user_authorized=true.');
      }
      userEmail = email;
    }
  }

  let evidenceJson: string | null = null;
  if (body.evidence && Array.isArray(body.evidence)) {
    const evidenceRows = body.evidence.map((ev: any) => ({
      url: String(ev.url ?? '').trim() || undefined,
      observation: String(ev.observation ?? '').trim() || undefined,
      http_status: ev.http_status !== undefined ? Number(ev.http_status) : undefined,
    })).filter((ev: any) => ev.url || ev.observation);
    if (evidenceRows.length > 0) {
      evidenceJson = JSON.stringify(evidenceRows);
    }
  }

  const platformArea = body.platform_area !== undefined ? String(body.platform_area).trim() || undefined : undefined;

  let confidence: number | undefined;
  if (body.confidence !== undefined) {
    const c = Number(body.confidence);
    if (Number.isFinite(c) && c >= 0 && c <= 100) {
      confidence = c;
    }
  }

  const auditSessionId = body.audit_session_id ?? undefined;
  const now = new Date().toISOString();
  const id = generateId('intel');
  const ipHash = await hashIp(ip ?? 'unknown', c.env.USER_JWT_KEY);
  const userAgent = clientUserAgent(c)?.slice(0, 200) ?? '';

  try {
    await tursoExecute(c.env,
      `INSERT INTO intelligence_reports (id, source_type, agent_name, agent_provider, agent_model, identity_verified, category, trigger, title, description, platform_area, user_email, submitted_on_behalf_of_user, user_authorized, evidence, confidence, audit_session_id, ip_hash, user_agent, created_at, updated_at, occurrence_count, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?)`,
      [id, source_type, agentName, agentProvider, agentModel, identityVerified,
      String(body.category), String(body.trigger), title, description, platformArea, userEmail,
      Boolean(body.submitted_on_behalf_of_user), Boolean(body.user_authorized),
      evidenceJson, confidence, auditSessionId, ipHash, userAgent, now, now, 'pending']);

    return c.json({
      success: true,
      report_id: id,
      message: 'Intelligence report submitted successfully.',
      status: 'pending',
    });
  } catch (error) {
    console.error('INTELLIGENCE_REPORT_SAVE_FAILED', error);
    return jsonError(c, 500, 'save_failed', 'The intelligence report could not be saved. Please try again.');
  }
});

publicRouter.post('/audit-session', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  const agentName = String(body.agent_name ?? '').trim();
  const agentProvider = String(body.agent_provider ?? '').trim();

  if (!agentName) return jsonError(c, 400, 'invalid_payload', 'agent_name is required.');
  if (!agentProvider) return jsonError(c, 400, 'invalid_payload', 'agent_provider is required.');

  const now = new Date().toISOString();
  const id = generateId('audit');

  try {
    await tursoExecute(c.env,
      `INSERT INTO intelligence_audit_sessions (id, agent_name, agent_provider, started_at, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, 'active', ?, ?)`,
      [id, agentName, agentProvider, now, now, now]);

    return c.json({
      success: true,
      session_id: id,
      message: 'Audit session created successfully.',
    });
  } catch (error) {
    console.error('AUDIT_SESSION_CREATE_FAILED', error);
    return jsonError(c, 500, 'save_failed', 'The audit session could not be created. Please try again.');
  }
});

publicRouter.post('/audit-session/:id/complete', async (c) => {
  const id = c.req.param('id');
  if (!/^[A-Za-z0-9_-]{8,120}$/.test(id)) {
    return jsonError(c, 400, 'invalid_payload', 'Invalid audit session ID format.');
  }

  const body = await c.req.json().catch(() => ({}));
  const status = String(body.status ?? 'completed').trim();
  const reportIds = body.report_ids ?? [];

  if (!VALID_AUDIT_STATUSES.includes(status)) {
    return jsonError(c, 400, 'invalid_payload', `Invalid status. Must be one of: ${VALID_AUDIT_STATUSES.join(', ')}.`);
  }

  const existing = await tursoQuery(c.env, `SELECT * FROM intelligence_audit_sessions WHERE id = ? LIMIT 1`, [id]);
  if (existing.rows.length === 0) return jsonError(c, 404, 'not_found', 'Audit session not found.');

  const now = new Date().toISOString();

  await tursoExecute(c.env,
    `UPDATE intelligence_audit_sessions SET status = ?, ended_at = ?, updated_at = ? WHERE id = ?`,
    [status, now, now, id]);

  if (Array.isArray(reportIds)) {
    for (const reportId of reportIds) {
      if (!/^[A-Za-z0-9_-]{8,120}$/.test(reportId)) continue;
      await tursoExecute(c.env,
        `UPDATE intelligence_reports SET audit_session_id = ? WHERE id = ?`,
        [id, reportId]);
    }
  }

  return c.json({ success: true, status });
});