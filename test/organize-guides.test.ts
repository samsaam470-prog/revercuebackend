import { describe, expect, it } from 'vitest';
import {
  checkSections,
  organizeSections,
  suppliedInformation,
  type OrganizerInput,
} from '../src/services/organizer';
import { draftFromGuide } from '../src/services/section-copy';

const CONTEXT = {
  client: 'Northwind Trading',
  businessName: 'Revercue Studio',
  businessWebsite: 'https://studio.example',
  businessDescription: 'A design and development studio.',
  industry: 'Construction',
  service: 'a kitchen renovation',
  problem: 'The current kitchen is unsafe.',
  audience: 'the site team',
  timeline: 'Survey, Strip-out, Fit, Handover',
  cta: 'Approve the proposal to book the survey.',
  scopeClause: 'Strip out and refit the kitchen to the agreed specification.',
  deliverables: ['Site survey report', 'Fitted kitchen'],
  packagesNote: 'Essential (1200), Growth (2400)',
  documentType: 'proposal' as const,
  templateName: 'Kitchen Renovation Proposal',
};

const baseInput = (overrides: Partial<OrganizerInput> = {}): OrganizerInput => ({
  client_name: 'Northwind Trading',
  business_name: 'Revercue Studio',
  industry: 'Construction',
  service: 'a kitchen renovation',
  tone: 'formal',
  sections: [],
  notes: [],
  problem: 'The current kitchen is unsafe.',
  timeline: 'Survey, Strip-out, Fit, Handover',
  cta: 'Approve the proposal to book the survey.',
  scope: 'Strip out and refit the kitchen to the agreed specification.',
  packages: [{ name: 'Essential', price: 1200, deliverables: 'Site survey report; Fitted kitchen' }],
  document_type: 'proposal',
  ...overrides,
});

describe('guidance-driven copy', () => {
  it('writes nothing rather than filler when no information was supplied', () => {
    const empty = draftFromGuide(
      { key: 'programme', title: 'Programme', objective: 'State the timeline and the stages.' },
      { ...CONTEXT, timeline: '', deliverables: [], scopeClause: '', packagesNote: '', problem: '', service: '', audience: '' },
    );
    expect(empty).toBe('');
    expect(draftFromGuide(undefined, CONTEXT)).toBe('');
  });

  it('selects the supplied facts the section actually needs', () => {
    const timeline = draftFromGuide(
      { key: 'programme', title: 'Programme', objective: 'State the timeline and the stages.' },
      CONTEXT,
    );
    expect(timeline).toContain('Survey');

    const deliverables = draftFromGuide(
      { key: 'outputs', title: 'Outputs', objective: 'List the outputs the client receives.', expects: ['facts'] },
      CONTEXT,
    );
    expect(deliverables).toContain('Site survey report');
  });

  it('never invents a price for a commercial section', () => {
    const copy = draftFromGuide(
      { key: 'budget', title: 'Budget', objective: 'State the price and the payment cycle.', expects: ['amount'] },
      { ...CONTEXT, packagesNote: '' },
    );
    expect(copy).not.toMatch(/[$£€]\s?\d/);
  });

  it('uses the guidance for a section name the writer library does not know', () => {
    const sections = organizeSections(
      baseInput({
        sections: ['Programme of works'],
        section_guides: [
          {
            key: 'programme_of_works',
            title: 'Programme of works',
            objective: 'State the timeline, the stages and the dates agreed with the client.',
            requires: [{ field: 'timeline', label: 'agreed timeline' }],
          },
        ],
      }),
    );
    expect(sections.programme_of_works).toContain('Survey');
    expect(sections.programme_of_works).toContain('agreed timeline');
  });

  it('keeps the bespoke writer when one exists', () => {
    const withWriter = organizeSections(baseInput({ sections: ['Governing law'] }));
    expect(withWriter.governing_law).toContain('[jurisdiction]');
  });
});

describe('section quality checks', () => {
  const guides = [
    {
      key: 'pricing',
      title: 'Pricing',
      expects: ['amount'],
      min_length: 40,
      requires: [{ field: 'pricing', label: 'confirmed pricing' }],
    },
    {
      key: 'governing_law',
      title: 'Governing law',
      expects: ['obligations'],
      min_length: 20,
      requires: [{ field: 'jurisdiction', label: 'governing law and jurisdiction' }],
    },
  ];

  it('reports information the brief did not supply', () => {
    const input = baseInput({ sections: ['Pricing', 'Governing law'], packages: [], section_guides: guides });
    const checks = checkSections(input, {
      pricing: 'Pricing for this engagement is confirmed in the schedule below.',
      governing_law: 'The parties agree that the governing law is [jurisdiction] and the courts are [courts].',
    });

    const pricing = checks.find((check) => check.key === 'pricing');
    expect(pricing?.status).toBe('needs_information');
    expect(pricing?.missing).toContain('confirmed pricing');

    const governing = checks.find((check) => check.key === 'governing_law');
    expect(governing?.status).toBe('needs_information');
    expect(governing?.missing).toContain('governing law and jurisdiction');
    expect(governing?.notes.join(' ')).toContain('square brackets');
  });

  it('marks a section complete only when its guidance is satisfied', () => {
    const input = baseInput({
      sections: ['Pricing'],
      packages: [{ name: 'Essential', price: 1200, deliverables: 'Fitted kitchen' }],
      section_guides: guides,
    });
    const checks = checkSections(input, {
      pricing: 'The investment for this scope is set out in the packages below, with no additional fees.',
    });
    expect(checks[0].status).toBe('complete');
    expect(checks[0].missing).toEqual([]);
  });

  it('flags an amount that is not in the brief for review', () => {
    const input = baseInput({ sections: ['Pricing'], packages: [], section_guides: guides });
    const checks = checkSections(input, {
      pricing: 'The total investment for this work is £4,500 payable in two parts.',
    });
    // Missing pricing is the more serious finding, and the invented amount is
    // reported as well so the author sees both.
    expect(checks[0].status).toBe('needs_information');
    expect(checks[0].missing).toContain('confirmed pricing');
    expect(checks[0].notes.join(' ').toLowerCase()).toContain('amount');
  });

  it('flags copy repeated in two sections', () => {
    const repeated = 'The agreement records the obligations of each party and the route for raising an issue.';
    const input = baseInput({ sections: ['Confidentiality', 'Liability'] });
    const checks = checkSections(input, { confidentiality: repeated, liability: repeated });
    // The first section is the source; the second is the one that repeats it.
    expect(checks.filter((check) => check.status === 'review')).toHaveLength(1);
    expect(checks[1].notes.join(' ')).toContain('Repeats');
  });

  it('reports a section that has no copy at all', () => {
    const input = baseInput({ sections: ['Scope'], scope: '' });
    const checks = checkSections(input, {});
    expect(checks[0].status).toBe('needs_information');
    expect(checks[0].notes.length).toBeGreaterThan(0);
  });

  it('knows which brief information exists', () => {
    const supplied = suppliedInformation(baseInput());
    expect(supplied.client_name).toBe(true);
    expect(supplied.timeline).toBe(true);
    expect(supplied.pricing).toBe(true);
    expect(supplied.jurisdiction).toBe(false);

    const thin = suppliedInformation(baseInput({ client_name: 'the client', timeline: '', packages: [] }));
    expect(thin.client_name).toBe(false);
    expect(thin.timeline).toBe(false);
    expect(thin.pricing).toBe(false);
  });
});
