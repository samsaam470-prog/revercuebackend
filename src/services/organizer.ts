//
// The helper (the in-browser model) is optional; this is the deterministic
// fallback the API can always answer with. It never invents a fact: every
// sentence it writes comes from the notes, the facts the extract returned, or
// the freelancer's own brief. A generic encyclopedia definition is not used as
// the client's value proposition, because that is what made drafts read as
// filler.

export interface OrganizerNote {
  title?: string;
  body?: string;
  source?: string;
  kind?: 'client' | 'web' | 'background';
}

export interface OrganizerFacts {
  business_name?: string;
  value_prop?: string;
  key_points?: string[];
  location?: string;
}

export interface OrganizerPackage {
  name?: string;
  price?: number;
  deliverables?: string;
  description?: string;
}

import {
  draftFromGuide,
  draftSectionCopy,
  type GuideCopyInput,
  type SectionCopyContext,
} from './section-copy';

/**
 * One section's guidance, exactly as the template sent it. The writer follows
 * it, and the quality checks below use the same object, so the copy and the
 * review can never disagree about what the section was meant to contain.
 */
export interface SectionGuideInput {
  key: string;
  title?: string;
  purpose?: string;
  objective?: string;
  include?: string[];
  avoid?: string[];
  expects?: string[];
  never_invent?: string[];
  min_length?: number;
  requires?: { field?: string; label?: string }[];
  visual_allowed?: string[];
  visual_preferred?: string;
}

export interface SectionCheck {
  key: string;
  title: string;
  status: 'complete' | 'needs_information' | 'review';
  missing: string[];
  notes: string[];
}

export interface OrganizerInput {
  client_name?: string;
  business_name?: string;
  business_website?: string;
  business_description?: string;
  industry?: string;
  service?: string;
  tone?: string;
  sections: string[];
  notes: OrganizerNote[];
  facts?: OrganizerFacts;
  /** The brief's own content, which is first-hand and therefore preferred. */
  problem?: string;
  target_audience?: string;
  timeline?: string;
  cta?: string;
  packages?: OrganizerPackage[];
  /** The contract's own scope clause. It is first-hand wording, not research. */
  scope?: string;
  /** First-hand commercial and legal details, when the author supplied them. */
  payment_terms?: string;
  parties?: string;
  jurisdiction?: string;
  revisions?: string;
  cancellation?: string;
  /** Which library the template came from, so clause copy is framed correctly. */
  document_type?: 'proposal' | 'contract';
  template_name?: string;
  /** The selected template's own section guidance. */
  section_guides?: SectionGuideInput[];
}

/** Guides keyed by normalised section key, tolerating the section title. */
function guideMap(guides?: SectionGuideInput[]): Map<string, SectionGuideInput> {
  const map = new Map<string, SectionGuideInput>();
  for (const guide of guides ?? []) {
    const key = normaliseSection(String(guide?.key ?? guide?.title ?? ''));
    if (!key) continue;
    map.set(key, guide);
    const title = guide?.title ? normaliseSection(String(guide.title)) : '';
    if (title && !map.has(title)) map.set(title, guide);
  }
  return map;
}

/** What the author supplied, so a section is only marked complete when it can be. */
export function suppliedInformation(input: OrganizerInput): Record<string, boolean> {
  const packages = input.packages ?? [];
  const withPrice = packages.some((item) => typeof item.price === 'number' && Number.isFinite(item.price));
  return {
    client_name: Boolean(clean(input.client_name ?? '')) && input.client_name !== 'the client',
    business_name: Boolean(clean(input.business_name ?? '')),
    problem: Boolean(clean(input.problem ?? '')),
    service: Boolean(clean(input.service ?? '')),
    industry: Boolean(clean(input.industry ?? '')),
    target_audience: Boolean(clean(input.target_audience ?? '')),
    scope: Boolean(String(input.scope ?? '').trim()) || deliverableLines(packages).length > 0,
    deliverables: deliverableLines(packages).length > 0,
    timeline: Boolean(clean(input.timeline ?? '')),
    cta: Boolean(clean(input.cta ?? '')),
    pricing: withPrice,
    payment_terms: Boolean(clean(input.payment_terms ?? '')),
    parties: Boolean(clean(input.parties ?? '')) || (Boolean(clean(input.client_name ?? '')) && Boolean(clean(input.business_name ?? ''))),
    jurisdiction: Boolean(clean(input.jurisdiction ?? '')),
    revisions: Boolean(clean(input.revisions ?? '')),
    cancellation: Boolean(clean(input.cancellation ?? '')),
  };
}

const ALIASES: Record<string, string> = {
  intro: 'introduction',
  opening: 'introduction',
  about_you: 'about',
  about_us: 'about',
  who_we_are: 'about',
  deliverables: 'what_is_included',
  included: 'what_is_included',
  what_s_included: 'what_is_included',
  how_it_works: 'process',
  approach: 'process',
  schedule: 'timeline',
  hero: 'hero_image',
  heroimage: 'hero_image',
  price: 'pricing',
  fees: 'payment_terms',
  fee: 'payment_terms',
  payment: 'payment_terms',
  nextstep: 'next_step',
  scope_of_work: 'scope',
};

const STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'that', 'this', 'from', 'your', 'you', 'our',
  'are', 'was', 'were', 'will', 'can', 'has', 'have', 'had', 'about', 'into',
  'over', 'their', 'they', 'them', 'its', 'not', 'but', 'all', 'any', 'more',
  'when', 'what', 'who', 'how', 'why', 'new', 'use', 'using', 'get', 'one',
]);

/** Background notes, not facts about this client. */
const BACKGROUND_SOURCES = new Set(['wikipedia', 'duckduckgo']);

export function normaliseSection(value: string): string {
  const flat = value.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '');
  return ALIASES[flat] ?? flat;
}

function words(value: string): string[] {
  return (value.toLowerCase().match(/[a-z0-9]+/g) ?? []).filter(
    (word) => word.length > 2 && !STOPWORDS.has(word),
  );
}

function clean(value: string): string {
  return String(value ?? '')
    .replace(/https?:\/\/\S+/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function sentences(value: string, limit = 2): string {
  const text = clean(value);
  if (!text) return '';
  const parts = text.match(/[^.!?]+[.!?]+/g) ?? [text];
  const joined = parts
    .slice(0, limit)
    .map((part) => part.trim())
    .join(' ')
    .trim();
  return /[.!?]$/.test(joined) ? joined : `${joined}.`;
}

function capitalise(value: string): string {
  return value ? value.charAt(0).toUpperCase() + value.slice(1) : value;
}

function list(values: string[]): string {
  const cleanValues = values.map((value) => clean(value).replace(/[.]+$/, '')).filter(Boolean);
  if (cleanValues.length === 0) return '';
  if (cleanValues.length === 1) return capitalise(cleanValues[0]);
  return capitalise(`${cleanValues.slice(0, -1).join(', ')} and ${cleanValues[cleanValues.length - 1]}`);
}

function isBackground(note: OrganizerNote): boolean {
  return BACKGROUND_SOURCES.has(String(note.source ?? '').trim().toLowerCase());
}

/**
 * A search snippet cut with ellipses is not usable prose: quoting it produces
 * fragments like "… fully remote team … here at Buffer." on the page.
 */
function usableBody(value: string): boolean {
  const body = clean(value);
  if (!body) return false;
  if (body.includes('…') || /\s\.\.\.\s/.test(body)) return false;
  if (!/[.!?]/.test(body)) return false;
  return body.split(/\s+/).length >= 8;
}

/** Notes that describe this client, not the industry or another company. */
function clientNotes(notes: OrganizerNote[]): OrganizerNote[] {
  return notes.filter((note) => {
    if (!usableBody(note.body ?? '')) return false;
    if (note.kind) return note.kind === 'client';
    return !isBackground(note);
  });
}

/** Drops sentences that are already on the page, including near duplicates. */
function uniqueSentences(value: string): string {
  const seen = new Set<string>();
  const parts = clean(value).match(/[^.!?]+[.!?]+/g) ?? [clean(value)];
  const kept: string[] = [];
  for (const part of parts) {
    const sentence = part.trim();
    const key = sentence.toLowerCase().replace(/[^a-z0-9]+/g, '');
    if (!key || seen.has(key)) continue;
    seen.add(key);
    kept.push(sentence);
  }
  return kept.join(' ');
}

function scoreNote(note: OrganizerNote, section: string): number {
  const key = normaliseSection(section);
  const haystack = `${note.title ?? ''} ${note.body ?? ''}`.toLowerCase();
  let score = 0;
  for (const word of words(section)) {
    if (haystack.includes(word)) score += 2;
  }
  if (key === 'introduction' || key === 'about') score += 1;
  if (key === 'scope' && /service|work|project|design|market/i.test(haystack)) score += 1;
  return score;
}

function pickNote(notes: OrganizerNote[], section: string): OrganizerNote | null {
  let best: OrganizerNote | null = null;
  let bestScore = 0;
  for (const note of notes) {
    if (!usableBody(note.body ?? '')) continue;
    const score = scoreNote(note, section);
    if (score > bestScore) {
      best = note;
      bestScore = score;
    }
  }
  return best;
}

function deliverableLines(packages: OrganizerPackage[]): string[] {
  const lines: string[] = [];
  for (const item of packages) {
    // Split before cleaning: clean() collapses newlines into spaces.
    const text = String(item.deliverables ?? item.description ?? '');
    if (!text.trim()) continue;
    for (const line of text.split(/\r?\n|;|•/)) {
      const value = clean(line);
      if (value) lines.push(value);
    }
  }
  return Array.from(new Set(lines)).slice(0, 6);
}

/**
 * The organised copy for each requested section. Sections that need a real
 * business decision (price, dates, signature) are deliberately left to the
 * document itself rather than filled with invented text.
 */
export function organizeSections(input: OrganizerInput): Record<string, string> {
  const notes = (input.notes ?? []).filter((note) => clean(note.body ?? ''));
  const specific = clientNotes(notes);
  const facts = input.facts ?? {};
  const client = clean(input.client_name ?? '') || 'The client';
  const businessName = clean(input.business_name ?? '');
  const businessWebsite = String(input.business_website ?? '').trim().slice(0, 500);
  const businessDescription = clean(input.business_description ?? '');
  const authorLine = [
    businessName ? `Prepared by ${businessName}${businessWebsite ? ` (${businessWebsite})` : ''}.` : '',
    businessDescription ? `The business website describes its work as: ${sentences(businessDescription, 1)}` : '',
  ].filter(Boolean).join(' ');
  const industry = clean(input.industry ?? '');
  const service = clean(input.service ?? '');
  const problem = clean(input.problem ?? '');
  const audience = clean(input.target_audience ?? '');
  const timeline = clean(input.timeline ?? '');
  const cta = clean(input.cta ?? '');
  const scopeClause = String(input.scope ?? '').trim();
  const valueProp = clean(facts.value_prop ?? '');
  const keyPoints = (facts.key_points ?? []).map(clean).filter(Boolean).slice(0, 6);
  const deliverables = deliverableLines(input.packages ?? []);
  // The positioning note is the client's own description, quoted once in the
  // About section with attribution. Using it again as body copy repeats their
  // marketing line in the freelancer's voice.
  const valuePropKey = clean(valueProp).toLowerCase().slice(0, 40);
  const narrativeNotes = valuePropKey
    ? specific.filter((note) => !clean(note.body ?? '').toLowerCase().startsWith(valuePropKey))
    : specific;
  const sections = Array.isArray(input.sections) ? input.sections : [];
  const output: Record<string, string> = {};
  const guides = guideMap(input.section_guides);

  for (const section of sections) {
    const key = normaliseSection(section);
    const guide = guides.get(key);
    const note = pickNote(narrativeNotes, section);
    const noteCopy = note ? sentences(note.body ?? '', 2) : '';
    let copy = '';

    if (key === 'introduction') {
      const lead = `${client}${industry ? ` works in ${industry}` : ''}${service ? ` and is looking for ${service}` : ''}.`;
      copy = [
        lead,
        authorLine,
        problem ? sentences(problem, 1) : '',
        audience ? `The work is aimed at ${audience.replace(/[.]+$/, '')}.` : '',
        noteCopy ? `The client's public materials state: ${noteCopy}` : '',
      ].filter(Boolean).join(' ');
    } else if (key === 'about') {
      const lead = `${client}${facts.location ? ` is based in ${clean(facts.location)}` : ''}.`;
      copy = [
        lead,
        authorLine,
        valueProp ? `Its own site describes it as: ${sentences(valueProp, 1)}` : '',
        keyPoints.length ? `The pages emphasise ${list(keyPoints.slice(0, 3))}.` : '',
        noteCopy ? `The client's public materials state: ${noteCopy}` : '',
      ].filter(Boolean).join(' ');
    } else if (key === 'scope') {
      if (scopeClause) {
        // Keep the user's actual scope wording intact; do not append new obligations.
        copy = scopeClause;
      } else if (deliverables.length) {
        copy = `Scope details supplied: ${list(deliverables.slice(0, 4))}. Confirm the complete scope before sharing.`;
      }
    } else if (key === 'what_is_included') {
      if (deliverables.length) copy = `The deliverables supplied are ${list(deliverables)}. Confirm the final list before sharing.`;
    } else if (key === 'process') {
      // Section headings are not evidence of a real delivery process or approval sequence.
      copy = '';
    } else if (key === 'timeline') {
      if (timeline) copy = `The timeline provided for this project is ${timeline.replace(/[.]+$/, '')}. Confirm dates and milestones before sharing.`;
    } else if (key === 'next_step') {
      copy = cta
        ? sentences(cta, 1)
        : `Confirm the next step with ${client} and record the approval in writing.`;
    } else if (key === 'pricing') {
      // The document's own package data carries pricing; never infer an amount.
      copy = '';
    } else {
      // Template-specific sections: drafted from the brief, with anything that
      // needs a commercial or legal decision left for the author to complete.
      // Client research is never repurposed as a clause.
      const context: SectionCopyContext = {
        client,
        businessName,
        businessWebsite,
        businessDescription,
        industry,
        service,
        problem,
        audience,
        timeline,
        cta,
        scopeClause,
        deliverables,
        packagesNote: (input.packages ?? [])
          .map((item) => {
            const name = clean(item.name ?? '');
            if (!name) return '';
            return item.price === undefined ? name : `${name} (${item.price})`;
          })
          .filter(Boolean)
          .join(', '),
        documentType: input.document_type === 'contract' ? 'contract' : 'proposal',
        templateName: input.template_name,
      };
      // A bespoke writer first. When the template introduced a section name the
      // writers do not know, the section's own guidance selects the supplied
      // facts it needs rather than leaving the author with a placeholder.
      copy = draftSectionCopy(key, context) || draftFromGuide(guide, context, section);
    }

    const finalCopy = uniqueSentences(copy).trim();
    if (finalCopy.length > 20) output[key] = finalCopy;
  }

  return output;
}

const MONEY = /[$£€]\s?\d[\d,.]*/;

/**
 * The content quality check for a finished draft.
 *
 * It never rewrites anything: it reports which sections are complete, which
 * need information the author has not supplied, and which need a human read.
 * A section is only "complete" when its guidance says its information is
 * present, so a missing price or an undecided jurisdiction is visible before
 * the document is shared.
 */
export function checkSections(input: OrganizerInput, copy: Record<string, string>): SectionCheck[] {
  const guides = guideMap(input.section_guides);
  const available = suppliedInformation(input);
  const sections = Array.isArray(input.sections) ? input.sections : [];
  const checks: SectionCheck[] = [];
  const seenCopy = new Map<string, string>();

  for (const title of sections) {
    const key = normaliseSection(title);
    const guide = guides.get(key);
    const text = String(copy[key] ?? '').trim();
    const missing: string[] = [];
    const notes: string[] = [];
    let status: SectionCheck['status'] = 'complete';

    for (const requirement of guide?.requires ?? []) {
      const field = String(requirement.field ?? '').trim();
      const label = clean(requirement.label ?? field);
      if (field && label && available[field] === false) missing.push(label);
    }

    // Every reason is recorded, then the status is the most serious one.
    const needsInformation: string[] = [];
    const forReview: string[] = [];

    if (!text) needsInformation.push('No copy could be written from the supplied brief.');
    if (missing.length) {
      needsInformation.push(`The brief does not yet supply the ${missing.join(', ')} this section needs.`);
    }
    if (text) {
      // A bracketed decision is deliberate: the author still has to fill it in.
      const bracketed = (text.match(/\[[^\]]{2,60}\]/g) ?? []).length;
      if (bracketed > 0) needsInformation.push(`${bracketed} decision(s) still marked in square brackets.`);

      const expects = (guide?.expects ?? []).map((entry) => String(entry).toLowerCase());
      if (expects.includes('amount') && !available.pricing && MONEY.test(text)) {
        forReview.push('Contains an amount that does not match any price in the brief.');
      }
      if (expects.includes('dates') && !available.timeline) {
        forReview.push('No timeline was supplied, so the dates must be confirmed.');
      }
      const minLength = Number(guide?.min_length ?? 0);
      if (Number.isFinite(minLength) && minLength > 0 && text.length < minLength) {
        forReview.push(`Shorter than the ${minLength}-character guidance for this section.`);
      }
      const fingerprint = text.toLowerCase().replace(/[^a-z0-9]+/g, ' ').slice(0, 100);
      const previous = fingerprint ? seenCopy.get(fingerprint) : undefined;
      if (fingerprint && previous) {
        forReview.push(`Repeats the copy written for "${previous}".`);
      } else if (fingerprint) {
        seenCopy.set(fingerprint, title);
      }
    }

    if (needsInformation.length) {
      status = 'needs_information';
      notes.push(...needsInformation);
    }
    if (forReview.length) {
      if (status !== 'needs_information') status = 'review';
      notes.push(...forReview);
    }

    checks.push({ key, title, status, missing, notes });
  }

  return checks;
}
