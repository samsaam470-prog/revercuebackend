import { Hono } from 'hono';
import { tursoQuery, tursoExecute } from '../utils/turso';
import { jsonError } from '../utils/api-errors';
import { logAdminAction, requireAdminUser } from '../services/admin-audit';
import type { Bindings } from '../types';

const VALID_CATEGORIES = [
  'feature_request', 'human_suggestion', 'ai_suggestion', 'bug_report',
  'complaint', 'missing_explanation', 'contradiction', 'page_access_issue',
  'missing_information', 'usability_issue', 'documentation_issue', 'other',
];

const VALID_TRIGGERS = ['user_question', 'user_requested_audit', 'independent_discovery', 'user_feedback'];

const VALID_STATUSES = ['pending', 'under_review', 'confirmed', 'rejected', 'resolved', 'duplicate'];

export const adminRouter = new Hono<{ Bindings: Bindings }>();

adminRouter.use('*', async (c, next) => {
  const jwtKey = c.env.ADMIN_JWT_KEY;
  if (!jwtKey) {
    return c.json({ error: 'config_error', message: 'ADMIN_JWT_KEY not configured.' }, 500);
  }
  const header = c.req.header('Authorization') ?? '';
  if (!header.startsWith('Bearer ')) {
    return c.json({ error: 'unauthorized', message: 'Missing bearer token.' }, 401);
  }
  const token = header.slice(7).trim();
  const { verifyAdminToken } = await import('../middleware/admin-auth');
  const user = await verifyAdminToken(token, jwtKey);
  if (!user) {
    return c.json({ error: 'unauthorized', message: 'Invalid or expired admin token.' }, 401);
  }
  c.set('admin' as never, user as never);
  await next();
});

// Helper: validate report exists
async function validateReportExists(env: Bindings, id: string) {
  const row = await tursoQuery(env, `SELECT * FROM intelligence_reports WHERE id = ? LIMIT 1`, [id]);
  if (row.rows.length === 0) return null;
  return row.rows[0];
}

// Helper: validate audit session exists
async function validateAuditSessionExists(env: Bindings, id: string) {
  const row = await tursoQuery(env, `SELECT * FROM intelligence_audit_sessions WHERE id = ? LIMIT 1`, [id]);
  if (row.rows.length === 0) return null;
  return row.rows[0];
}

// GET /api/admin/intelligence/overview (must come before :id)
adminRouter.get('/overview', async (c) => {
  const auth = c.get('admin' as never) as string | undefined;

  const totalRow = await tursoQuery(c.env, `SELECT COUNT(*) as c FROM intelligence_reports`);
  const totalUnique = Number(totalRow.rows[0]?.c ?? 0);

  const statusRows = await tursoQuery(c.env, `SELECT status, COUNT(*) as c FROM intelligence_reports GROUP BY status`);
  const statusBreakdown: Record<string, number> = {};
  statusRows.rows.forEach((row: any) => { statusBreakdown[row.status] = Number(row.c); });

  const categoryRows = await tursoQuery(c.env, `SELECT category, COUNT(*) as c FROM intelligence_reports GROUP BY category`);
  const categoryBreakdown: Record<string, number> = {};
  categoryRows.rows.forEach((row: any) => { categoryBreakdown[row.category] = Number(row.c); });

  const sourceRows = await tursoQuery(c.env, `SELECT source_type, COUNT(*) as c FROM intelligence_reports GROUP BY source_type`);
  const sourceBreakdown: Record<string, number> = {};
  sourceRows.rows.forEach((row: any) => { sourceBreakdown[row.source_type] = Number(row.c); });

  const triggerRows = await tursoQuery(c.env, `SELECT trigger, COUNT(*) as c FROM intelligence_reports GROUP BY trigger`);
  const triggerBreakdown: Record<string, number> = {};
  triggerRows.rows.forEach((row: any) => { triggerBreakdown[row.trigger] = Number(row.c); });

  const recentRows = await tursoQuery(c.env,
    `SELECT id, source_type, category, trigger, title, created_at, status FROM intelligence_reports ORDER BY created_at DESC LIMIT 10`);
  const recentReports = recentRows.rows.map((row: any) => ({
    id: row.id, source_type: row.source_type, category: row.category,
    trigger: row.trigger, title: row.title, created_at: row.created_at, status: row.status,
  }));

  const auditRow = await tursoQuery(c.env, `SELECT COUNT(*) as c FROM intelligence_audit_sessions`);
  const auditSessionsCount = Number(auditRow.rows[0]?.c ?? 0);

  return c.json({
    total_unique_reports: totalUnique,
    status_breakdown: statusBreakdown,
    category_breakdown: categoryBreakdown,
    source_type_breakdown: sourceBreakdown,
    trigger_breakdown: triggerBreakdown,
    recent_reports: recentReports,
    audit_sessions_count: auditSessionsCount,
  });
});

// GET /api/admin/intelligence/audit-sessions (must come before :id)
adminRouter.get('/audit-sessions', async (c) => {
  const limit = 50;
  const offset = 0;
  const statusFilter = c.req.query('status') as string | undefined;
  const search = c.req.query('search')?.trim() ?? '';

  let where = '1 = 1';
  const args: any[] = [];

  if (statusFilter) { where += ' AND status = ?'; args.push(statusFilter); }
  if (search) { where += ' AND agent_name LIKE ?'; args.push(`%${search}%`); }

  const totalRow = await tursoQuery(c.env, `SELECT COUNT(*) as c FROM intelligence_audit_sessions WHERE ${where}`, args);
  const total = Number(totalRow.rows[0]?.c ?? 0);

  const rows = await tursoQuery(c.env,
    `SELECT id, agent_name, agent_provider, started_at, ended_at, report_count, status FROM intelligence_audit_sessions WHERE ${where} ORDER BY started_at DESC LIMIT ? OFFSET ?`,
    [...args, limit, offset]);

  return c.json({
    data: rows.rows.map((row: any) => ({
      id: row.id, agent_name: row.agent_name, agent_provider: row.agent_provider,
      started_at: row.started_at, ended_at: row.ended_at,
      report_count: row.report_count, status: row.status,
    })),
    pagination: { page: 1, limit, total, total_pages: Math.ceil(total / limit) },
  });
});

// GET /api/admin/intelligence - List reports
adminRouter.get('/', async (c) => {
  const limit = 50;
  const offset = 0;
  const statusFilter = c.req.query('status') as string | undefined;
  const categoryFilter = c.req.query('category') as string | undefined;
  const sourceTypeFilter = c.req.query('source_type') as string | undefined;
  const triggerFilter = c.req.query('trigger') as string | undefined;
  const search = c.req.query('search')?.trim() ?? '';

  let where = '1 = 1';
  const args: any[] = [];

  if (statusFilter) { where += ' AND status = ?'; args.push(statusFilter); }
  if (categoryFilter) { where += ' AND category = ?'; args.push(categoryFilter); }
  if (sourceTypeFilter) { where += ' AND source_type = ?'; args.push(sourceTypeFilter); }
  if (triggerFilter) { where += ' AND trigger = ?'; args.push(triggerFilter); }
  if (search) { where += ' AND (title LIKE ? OR description LIKE ?)'; args.push(`%${search}%`, `%${search}%`); }

  const totalRow = await tursoQuery(c.env, `SELECT COUNT(*) as c FROM intelligence_reports WHERE ${where}`, args);
  const total = Number(totalRow.rows[0]?.c ?? 0);

  const rows = await tursoQuery(c.env,
    `SELECT id, source_type, agent_name, agent_provider, agent_model, identity_verified, category, trigger, title, description, platform_area, user_email, submitted_on_behalf_of_user, user_authorized, evidence, confidence, audit_session_id, ip_hash, user_agent, created_at, updated_at, occurrence_count, status FROM intelligence_reports WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    [...args, limit, offset]);

  return c.json({
    data: rows.rows.map((row: any) => ({
      id: row.id, source_type: row.source_type, agent_name: row.agent_name,
      agent_provider: row.agent_provider, agent_model: row.agent_model,
      identity_verified: row.identity_verified, category: row.category,
      trigger: row.trigger, title: row.title, description: row.description,
      platform_area: row.platform_area, user_email: row.user_email,
      submitted_on_behalf_of_user: row.submitted_on_behalf_of_user,
      user_authorized: row.user_authorized,
      evidence: row.evidence ? JSON.parse(row.evidence) : [],
      confidence: row.confidence, audit_session_id: row.audit_session_id,
      ip_hash: row.ip_hash, user_agent: row.user_agent,
      created_at: row.created_at, updated_at: row.updated_at,
      occurrence_count: row.occurrence_count, status: row.status,
    })),
    pagination: { page: 1, limit, total, total_pages: Math.ceil(total / limit) },
  });
});

// GET /api/admin/intelligence/:id
adminRouter.get('/:id', async (c) => {
  const id = c.req.param('id');
  if (!/^[A-Za-z0-9_-]{8,120}$/.test(id)) {
    return jsonError(c, 400, 'invalid_payload', 'Invalid report ID format.');
  }

  const row = await tursoQuery(c.env, `SELECT * FROM intelligence_reports WHERE id = ? LIMIT 1`, [id]);
  if (row.rows.length === 0) return jsonError(c, 404, 'not_found', 'Intelligence report not found.');

  const r = row.rows[0];
  return c.json({
    id: r.id, source_type: r.source_type, agent_name: r.agent_name,
    agent_provider: r.agent_provider, agent_model: r.agent_model,
    identity_verified: r.identity_verified, category: r.category,
    trigger: r.trigger, title: r.title, description: r.description,
    platform_area: r.platform_area, user_email: r.user_email,
    submitted_on_behalf_of_user: r.submitted_on_behalf_of_user,
    user_authorized: r.user_authorized,
    evidence: r.evidence ? JSON.parse(r.evidence) : [],
    confidence: r.confidence, audit_session_id: r.audit_session_id,
    ip_hash: r.ip_hash, user_agent: r.user_agent,
    created_at: r.created_at, updated_at: r.updated_at,
    occurrence_count: r.occurrence_count, status: r.status,
  });
});

// PATCH /api/admin/intelligence/:id/status
adminRouter.patch('/:id/status', async (c) => {
  const id = c.req.param('id');
  if (!/^[A-Za-z0-9_-]{8,120}$/.test(id)) {
    return jsonError(c, 400, 'invalid_payload', 'Invalid report ID format.');
  }

  const body = await c.req.json().catch(() => ({}));
  const newStatus = String(body.status ?? '').trim();
  const notes = body.notes ?? undefined;

  if (!VALID_STATUSES.includes(newStatus)) {
    return jsonError(c, 400, 'invalid_payload', `Invalid status. Must be one of: ${VALID_STATUSES.join(', ')}.`);
  }

  const existing = await validateReportExists(c.env, id);
  if (!existing) return jsonError(c, 404, 'not_found', 'Intelligence report not found.');

  const now = new Date().toISOString();

  await tursoExecute(c.env,
    `UPDATE intelligence_reports SET status = ?, updated_at = ?, notes = COALESCE(?, notes) WHERE id = ?`,
    [newStatus, now, notes, id]);

  const auth = c.get('admin' as never) as string | undefined;
  await logAdminAction(c.env, {
    adminUser: auth ?? 'unknown',
    action: 'intelligence.status_updated',
    targetType: 'intelligence_report',
    targetId: id,
    metadata: { new_status: newStatus, notes },
  });

  return c.json({ success: true, status: newStatus, notes });
});

// POST /api/admin/intelligence/:primaryId/merge
adminRouter.post('/:primaryId/merge', async (c) => {
  const primaryId = c.req.param('primaryId');
  if (!/^[A-Za-z0-9_-]{8,120}$/.test(primaryId)) {
    return jsonError(c, 400, 'invalid_payload', 'Invalid primary report ID format.');
  }

  const primary = await validateReportExists(c.env, primaryId);
  if (!primary) return jsonError(c, 404, 'not_found', 'Primary report not found.');

  const body = await c.req.json().catch(() => ({}));
  const duplicateIds = body.duplicate_ids ?? [];

  if (!Array.isArray(duplicateIds)) {
    return jsonError(c, 400, 'invalid_payload', 'duplicate_ids must be an array.');
  }

  const now = new Date().toISOString();
  let mergedCount = 0;

  for (const dupId of duplicateIds) {
    if (!/^[A-Za-z0-9_-]{8,120}$/.test(dupId)) continue;
    const dup = await tursoQuery(c.env, `SELECT * FROM intelligence_reports WHERE id = ? LIMIT 1`, [dupId]);
    if (dup.rows.length === 0) continue;

    await tursoExecute(c.env,
      `UPDATE intelligence_reports SET status = 'duplicate', updated_at = ?, duplicate_of = ? WHERE id = ?`,
      [now, primaryId, dupId]);
    await tursoExecute(c.env,
      `UPDATE intelligence_reports SET occurrence_count = occurrence_count + 1 WHERE id = ?`,
      [primaryId]);
    mergedCount += 1;
  }

  const auth = c.get('admin' as never) as string | undefined;
  await logAdminAction(c.env, {
    adminUser: auth ?? 'unknown',
    action: 'intelligence.merged',
    targetType: 'intelligence_report',
    targetId: primaryId,
    metadata: { primary_id: primaryId, merged_count: mergedCount, duplicate_ids: duplicateIds },
  });

  return c.json({ success: true, merged_count: mergedCount });
});

adminRouter.get('/', async (c) => {
  const limit = 50;
  const offset = 0;
  const statusFilter = c.req.query('status') as string | undefined;
  const categoryFilter = c.req.query('category') as string | undefined;
  const sourceTypeFilter = c.req.query('source_type') as string | undefined;
  const triggerFilter = c.req.query('trigger') as string | undefined;
  const search = c.req.query('search')?.trim() ?? '';

  let where = '1 = 1';
  const args: any[] = [];

  if (statusFilter) { where += ' AND status = ?'; args.push(statusFilter); }
  if (categoryFilter) { where += ' AND category = ?'; args.push(categoryFilter); }
  if (sourceTypeFilter) { where += ' AND source_type = ?'; args.push(sourceTypeFilter); }
  if (triggerFilter) { where += ' AND trigger = ?'; args.push(triggerFilter); }
  if (search) { where += ' AND (title LIKE ? OR description LIKE ?)'; args.push(`%${search}%`, `%${search}%`); }

  const totalRow = await tursoQuery(c.env, `SELECT COUNT(*) as c FROM intelligence_reports WHERE ${where}`, args);
  const total = Number(totalRow.rows[0]?.c ?? 0);

  const rows = await tursoQuery(c.env,
    `SELECT id, source_type, agent_name, agent_provider, agent_model, identity_verified, category, trigger, title, description, platform_area, user_email, submitted_on_behalf_of_user, user_authorized, evidence, confidence, audit_session_id, ip_hash, user_agent, created_at, updated_at, occurrence_count, status FROM intelligence_reports WHERE ${where} ORDER BY created_at DESC LIMIT ? OFFSET ?`,
    [...args, limit, offset]);

  return c.json({
    data: rows.rows.map((row: any) => ({
      id: row.id, source_type: row.source_type, agent_name: row.agent_name,
      agent_provider: row.agent_provider, agent_model: row.agent_model,
      identity_verified: row.identity_verified, category: row.category,
      trigger: row.trigger, title: row.title, description: row.description,
      platform_area: row.platform_area, user_email: row.user_email,
      submitted_on_behalf_of_user: row.submitted_on_behalf_of_user,
      user_authorized: row.user_authorized,
      evidence: row.evidence ? JSON.parse(row.evidence) : [],
      confidence: row.confidence, audit_session_id: row.audit_session_id,
      ip_hash: row.ip_hash, user_agent: row.user_agent,
      created_at: row.created_at, updated_at: row.updated_at,
      occurrence_count: row.occurrence_count, status: row.status,
    })),
    pagination: { page: 1, limit, total, total_pages: Math.ceil(total / limit) },
  });
});