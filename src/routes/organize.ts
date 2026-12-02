import { Hono } from 'hono';
import { fixWithPatterns } from '../services/patterns';
import { checkSections, organizeSections, normaliseSection, type SectionGuideInput } from '../services/organizer';
import { resolveVisuals } from '../services/visuals';
import { organizeWithBot, sectionKeyOf, type BotBlock } from '../services/bot-organizer';
import { userAuthMiddleware } from '../middleware/user-auth';
import type { Bindings } from '../types';

const organize = new Hono<{ Bindings: Bindings }>();
organize.use('*', userAuthMiddleware);

const VISUAL_TYPES = new Set(['image', 'icon', 'chart', 'diagram', 'svg']);
const EXPECTATIONS = new Set(['amount', 'dates', 'steps', 'facts', 'obligations', 'names']);

function stringList(value: unknown, max: number, itemMax: number): string[] {
  if (!Array.isArray(value)) return [];
  return value
    .slice(0, max)
    .map((entry) => String(entry ?? '').slice(0, itemMax).trim())
    .filter(Boolean);
}

/**
 * The template's section guidance, validated like any other client input. A
 * malformed guide is dropped rather than trusted, and the writer falls back to
 * the deterministic patterns it already had.
 */
function readGuides(input: unknown): SectionGuideInput[] {
  if (!Array.isArray(input)) return [];
  const guides: SectionGuideInput[] = [];
  for (const raw of input.slice(0, 30)) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const key = String(record.key ?? '').slice(0, 100).trim();
    if (!key) continue;
    const requires = Array.isArray(record.requires)
      ? record.requires
          .slice(0, 6)
          .map((entry) => {
            const item = (entry ?? {}) as Record<string, unknown>;
            return {
              field: String(item.field ?? '').slice(0, 40).trim(),
              label: String(item.label ?? '').slice(0, 80).trim(),
            };
          })
          .filter((entry) => entry.field && entry.label)
      : [];
    guides.push({
      key,
      title: record.title ? String(record.title).slice(0, 200) : undefined,
      purpose: record.purpose ? String(record.purpose).slice(0, 400) : undefined,
      objective: record.objective ? String(record.objective).slice(0, 600) : undefined,
      include: stringList(record.include, 8, 160),
      avoid: stringList(record.avoid, 8, 160),
      expects: stringList(record.expects, 6, 24).filter((entry) => EXPECTATIONS.has(entry)),
      never_invent: stringList(record.never_invent, 8, 120),
      min_length: Number.isFinite(Number(record.min_length))
        ? Math.max(0, Math.min(4000, Number(record.min_length)))
        : undefined,
      requires,
      visual_allowed: stringList(record.visual_allowed, 5, 12).filter((entry) => VISUAL_TYPES.has(entry)),
      visual_preferred: VISUAL_TYPES.has(String(record.visual_preferred))
        ? String(record.visual_preferred)
        : undefined,
    });
  }
  return guides;
}

/**
 * The document's editable blocks, with the section each one belongs to. The
 * section key is derived from the nearest real heading (an h1 is the cover
 * title, not a section), so a visual plan can anchor to a block that exists.
 */
function readBlocks(input: unknown): BotBlock[] {
  if (!Array.isArray(input)) return [];
  const blocks: BotBlock[] = [];
  let sectionKey = '';
  for (const raw of input.slice(0, 200)) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const id = String(record.id ?? '').slice(0, 120).trim();
    const type = String(record.type ?? '').slice(0, 40).trim();
    if (!id || !type) continue;
    const text = String(record.text ?? '').slice(0, 800);
    const level = String(record.level ?? '').slice(0, 4);
    if (type === 'heading' && level !== 'h1') sectionKey = sectionKeyOf(text);
    blocks.push({ id, type, text, level, sectionKey });
  }
  return blocks;
}

/** Section archetypes the frontend derived from the template's guidance. */
function readArchetypes(input: unknown): Record<string, string> {
  const archetypes: Record<string, string> = {};
  if (!Array.isArray(input)) return archetypes;
  for (const raw of input.slice(0, 40)) {
    if (!raw || typeof raw !== 'object') continue;
    const record = raw as Record<string, unknown>;
    const key = sectionKeyOf(String(record.key ?? ''));
    const archetype = String(record.archetype ?? '')
      .toLowerCase()
      .slice(0, 24);
    if (key && /^[a-z]+$/.test(archetype)) archetypes[key] = archetype;
  }
  return archetypes;
}

function readImageUrls(input: unknown): string[] {
  if (!Array.isArray(input)) return [];
  const urls: string[] = [];
  for (const raw of input.slice(0, 12)) {
    const value = String(raw ?? '').trim();
    if (!/^https?:\/\//i.test(value)) continue;
    try {
      const parsed = new URL(value);
      if (parsed.protocol === 'https:' || parsed.protocol === 'http:') urls.push(parsed.toString());
    } catch {
      continue;
    }
  }
  return Array.from(new Set(urls));
}

organize.post('/', async (c) => {
  const uid = (c.get('user' as never) as any).sub;
  const body = await c.req.json().catch(() => ({}));
  const industry = body.industry ? String(body.industry).trim().slice(0, 160) : '';
  const service = body.service ? String(body.service).trim().slice(0, 160) : '';
  const research = body.research ?? body.layer2 ?? {};
  const rawNotes = Array.isArray(research.notes)
    ? research.notes
    : Array.isArray(body.notes)
      ? body.notes
      : [];
  const notes = rawNotes.slice(0, 40).map((note: any) => ({
    title: String(note?.title ?? '').slice(0, 200),
    body: String(note?.body ?? '').slice(0, 1200),
    source: String(note?.source ?? '').slice(0, 200),
    kind: ['client', 'web', 'background'].includes(String(note?.kind)) ? note.kind : undefined,
  })).filter((note: any) => note.title || note.body);
  const rawFacts = research.facts ?? body.facts ?? {};
  const facts = {
    business_name: String(rawFacts?.business_name ?? '').slice(0, 200) || undefined,
    value_prop: String(rawFacts?.value_prop ?? '').slice(0, 600) || undefined,
    key_points: Array.isArray(rawFacts?.key_points) ? rawFacts.key_points.slice(0, 8).map((item: unknown) => String(item).slice(0, 240)) : [],
    location: String(rawFacts?.location ?? '').slice(0, 200) || undefined,
  };
  const brief = body.brief && typeof body.brief === 'object' ? body.brief : {};
  const packages = (Array.isArray(brief.packages) ? brief.packages : Array.isArray(body.packages) ? body.packages : [])
    .slice(0, 20)
    .map((item: any) => ({
      name: String(item?.name ?? '').slice(0, 120),
      price: item?.price === undefined || item?.price === null || item?.price === '' ? undefined : Number.isFinite(Number(item.price)) ? Number(item.price) : undefined,
      deliverables: String(item?.deliverables ?? item?.description ?? '').slice(0, 1200),
    }));
  const requested: string[] = Array.isArray(body.sections)
    ? body.sections.slice(0, 24).map((section: unknown) => String(section).trim().slice(0, 100)).filter(Boolean)
    : [];
  // The chosen template's own guidance: what each section must achieve, the
  // information it needs, and what it may never invent.
  const sectionGuides = readGuides(body.template?.section_guides ?? body.section_guides);

  try {
    // Patterns are optional context. If the learner fails, the section copy
    // below is still returned instead of failing the whole draft.
    let fixed: any = {};
    try {
      fixed = await fixWithPatterns(
        c.env,
        {
          user_id: uid,
          client_id: body.client_id ?? null,
          industry,
          service,
          tone: String(body.tone ?? 'formal'),
          sections: requested,
        },
        {
          ...research,
          notes,
          sections: requested.map((section) => ({ id: normaliseSection(section) })),
        }
      );
    } catch (error) {
      console.error('ORGANIZE_PATTERNS_FAILED', (error as Error)?.message ?? error);
      fixed = { tone: String(body.tone ?? 'formal') };
    }

    const organizerInput = {
      client_name: body.client_name ? String(body.client_name).slice(0, 200) : undefined,
      business_name: body.business_name ? String(body.business_name).slice(0, 200) : undefined,
      business_website: body.business_website ? String(body.business_website).slice(0, 500) : undefined,
      business_description: body.business_description ? String(body.business_description).slice(0, 600) : undefined,
      industry,
      service,
      tone: String(body.tone ?? 'formal'),
      sections: requested,
      notes,
      facts,
      problem: brief.problem ? String(brief.problem).slice(0, 1200) : body.problem ? String(body.problem).slice(0, 1200) : undefined,
      target_audience: brief.target_audience
        ? String(brief.target_audience).slice(0, 300)
        : body.target_audience
          ? String(body.target_audience).slice(0, 300)
          : undefined,
      timeline: brief.timeline ? String(brief.timeline).slice(0, 600) : body.timeline ? String(body.timeline).slice(0, 600) : undefined,
      cta: brief.cta ? String(brief.cta).slice(0, 400) : body.cta ? String(body.cta).slice(0, 400) : undefined,
      scope: brief.scope ? String(brief.scope).slice(0, 4000) : body.scope ? String(body.scope).slice(0, 4000) : undefined,
      payment_terms: brief.payment_terms ? String(brief.payment_terms).slice(0, 1200) : undefined,
      parties: brief.parties ? String(brief.parties).slice(0, 600) : undefined,
      jurisdiction: brief.jurisdiction ? String(brief.jurisdiction).slice(0, 200) : undefined,
      revisions: brief.revisions ? String(brief.revisions).slice(0, 600) : undefined,
      cancellation: brief.cancellation ? String(brief.cancellation).slice(0, 800) : undefined,
      packages,
      document_type: (
        body.document_type === 'contract' || body.template?.type === 'contract'
          ? 'contract'
          : 'proposal'
      ) as 'proposal' | 'contract',
      template_name:
        typeof body.template?.name === 'string' ? body.template.name.slice(0, 200) : undefined,
      section_guides: sectionGuides,
    };
    const deterministicSections = organizeSections(organizerInput);
    // Revercue Bot decides where the researched material belongs. It is an
    // organizer: it may restructure supplied facts, never add new ones, and
    // the deterministic copy remains the fallback for every section it skips.
    const bot = await organizeWithBot({
      env: c.env,
      userId: uid,
      documentType: organizerInput.document_type === 'contract' ? 'contract' : 'proposal',
      templateName: organizerInput.template_name,
      templatePurpose:
        typeof body.template?.use_case === 'string'
          ? body.template.use_case.slice(0, 400)
          : typeof body.template?.category === 'string'
            ? body.template.category.slice(0, 400)
            : undefined,
      industry,
      service,
      tone: organizerInput.tone,
      sections: requested,
      guides: sectionGuides,
      archetypes: readArchetypes(body.template?.sections_meta),
      organizer: organizerInput,
      deterministic: deterministicSections,
      blocks: readBlocks(body.document?.blocks),
      images: readImageUrls(body.research?.images ?? body.images),
      timeline: organizerInput.timeline,
      packages,
    });
    const sections = bot.sections;
    const sectionChecks = checkSections(organizerInput, sections);

    // Keep the organised copy on the result as well, so a caller that only
    // reads `result` still gets the writing and not just the pattern fixes.
    const clientSpecificNotes = notes.filter((note: any) => note.kind === 'client' || (!note.kind && !['wikipedia', 'duckduckgo'].includes(String(note.source ?? '').toLowerCase())));
    const backgroundNotes = notes.filter((note: any) => note.kind === 'background' || note.kind === 'web' || ['wikipedia', 'duckduckgo'].includes(String(note.source ?? '').toLowerCase()));
    const includesSection = (key: string) => requested.some((section) => normaliseSection(section) === key);
    const missingInformationFromBrief = [
      !body.client_name ? 'client name' : null,
      includesSection('introduction') && !body.service ? 'service description' : null,
      includesSection('introduction') && !brief.problem ? 'client problem or goal' : null,
      includesSection('timeline') && !brief.timeline ? 'agreed timeline' : null,
      includesSection('scope') && !brief.scope && !packages.some((item: any) => String(item.deliverables ?? '').trim()) ? 'confirmed scope' : null,
      includesSection('pricing') && packages.length === 0 ? 'confirmed packages or pricing' : null,
    ].filter(Boolean);
    const warnings = [
      clientSpecificNotes.length === 0 ? 'No client-specific research was available; generated copy relies on the supplied brief and deterministic patterns.' : null,
      backgroundNotes.length > 0 ? 'Industry/background research is treated as context and is not presented as a verified fact about the client.' : null,
      sectionChecks.some((check) => check.status === 'needs_information')
        ? 'Some sections need information the brief did not supply; they are listed in section_checks and were not filled with invented content.'
        : null,
      bot.fallbackReason === 'ai_not_configured'
        ? 'Cloud organization is not configured on this deployment (ZAI_API_KEY is missing), so deterministic organization was used.'
        : null,
      bot.fallbackReason === 'ai_unavailable' || bot.fallbackReason === 'invalid_output'
        ? 'The cloud organizer could not be used for this draft, so deterministic organization was used instead.'
        : null,
      ...bot.notes,
    ].filter(Boolean);
    // The template's own requirements are reported alongside the brief-level
    // gaps, so the author sees everything that is still missing in one place.
    const missingInformation = Array.from(
      new Set([
        ...missingInformationFromBrief,
        ...sectionChecks.flatMap((check) => check.missing),
      ]),
    );
    const quality = {
      complete: sectionChecks.filter((check) => check.status === 'complete').length,
      needs_information: sectionChecks.filter((check) => check.status === 'needs_information').length,
      review: sectionChecks.filter((check) => check.status === 'review').length,
      repeated: sectionChecks
        .filter((check) => check.notes.some((note) => note.startsWith('Repeats')))
        .map((check) => check.title),
    };

    return c.json({
      success: true,
      result: { ...fixed, organized_sections: sections },
      sections,
      notes_used: notes.length,
      tone: String(body.tone ?? fixed?.tone ?? 'formal'),
      // The visual plan the organizer produced. The frontend resolves these
      // through the existing asset service; charts and diagrams already carry
      // the only real data there is, and images are existing research assets.
      visual_requests: bot.visualRequests,
      provenance: {
        source: bot.usedGlm ? 'glm_organized' : 'deterministic_patterns',
        bot: {
          used_glm: bot.usedGlm,
          model: bot.model ?? null,
          fallback_reason: bot.fallbackReason ?? null,
          placements: bot.placements,
          removed_claims: bot.removedClaims.slice(0, 5),
          missing: bot.missing.slice(0, 8),
          queue_waited_ms: bot.queueWaitedMs ?? null,
          notes: bot.notes,
        },
        client_specific_notes: clientSpecificNotes.length,
        background_notes: backgroundNotes.length,
        warnings,
        missing_information: missingInformation,
        section_checks: sectionChecks,
        quality,
        template:
          body.template && typeof body.template === 'object'
            ? {
                id: String(body.template.id ?? '').slice(0, 160) || null,
                name: String(body.template.name ?? '').slice(0, 200) || null,
                type:
                  body.template.type === 'contract' || body.document_type === 'contract'
                    ? 'contract'
                    : 'proposal',
              }
            : null,
      },
    });
  } catch (err: any) {
    return c.json({ error: 'organize_failed', message: err.message ?? 'Unknown' }, 500);
  }
});

organize.post('/visuals', async (c) => {
  const body = await c.req.json().catch(() => ({}));
  if (!Array.isArray(body.requests)) {
    return c.json({ error: 'invalid_payload', message: 'requests must be an array.' }, 400);
  }
  if (body.requests.length > 8) {
    return c.json({ error: 'invalid_payload', message: 'At most 8 visual requests per document.' }, 400);
  }
  try {
    // Each request resolves on its own, so one unavailable source never
    // prevents the rest of the document's visuals (or the document) from
    // being produced. `items` keeps the request identity that `assets` alone
    // could not: two visuals in one section used to overwrite each other.
    const { assets, items, rejected } = await resolveVisuals(body.requests);
    return c.json({ success: true, assets, items, rejected });
  } catch (err: any) {
    console.error('VISUALS_FAILED', err?.message ?? err);
    return c.json({ error: 'visuals_failed', message: 'Visual assets could not be resolved.' }, 500);
  }
});

export default organize;
