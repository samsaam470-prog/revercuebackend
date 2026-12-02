import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Bindings } from '../src/types';
import type { AiJobRecord } from '../src/services/ai-queue-core';
import { runAiJob } from '../src/services/ai-client';
import {
  filterUnsupportedClaims,
  organizeWithBot,
  planVisualsFromGuidance,
  type BotOrganizeInput,
} from '../src/services/bot-organizer';

vi.mock('../src/services/ai-client', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../src/services/ai-client')>();
  return { ...actual, runAiJob: vi.fn() };
});

const mockedRun = vi.mocked(runAiJob);

function modelJob(text: string): AiJobRecord {
  return {
    id: 'job_model_output',
    userId: 'usr_test',
    purpose: 'organize',
    state: 'completed',
    createdAt: Date.now() - 50,
    startedAt: Date.now() - 40,
    finishedAt: Date.now(),
    attempts: 1,
    result: { text, model: 'glm-4.7-flash' },
  };
}

function input(overrides: Partial<BotOrganizeInput> = {}): BotOrganizeInput {
  return {
    env: { ZAI_API_KEY: 'test-key' } as Bindings,
    userId: 'usr_test',
    documentType: 'proposal',
    templateName: 'Website proposal',
    templatePurpose: 'A proposal for a new website',
    industry: 'retail',
    service: 'website redesign',
    tone: 'formal',
    sections: ['Introduction', 'Approach', 'Pricing'],
    guides: [
      {
        key: 'introduction',
        title: 'Introduction',
        purpose: 'Opens the document with the client situation.',
        objective: 'Use supplied client facts only.',
        include: ['client situation'],
        avoid: ['invented history'],
        never_invent: ['results', 'statistics'],
        expects: ['facts'],
        visual_allowed: ['image'],
        visual_preferred: 'image',
        requires: [{ field: 'client_name', label: 'client name' }],
      },
      {
        key: 'approach',
        title: 'Approach',
        purpose: 'Explains how the delivery runs.',
        objective: 'Describe the real stages.',
        include: ['stage names'],
        avoid: ['turnaround promises'],
        never_invent: ['stage names'],
        expects: ['steps'],
        visual_allowed: ['diagram', 'icon'],
        visual_preferred: 'diagram',
        requires: [],
      },
      {
        key: 'pricing',
        title: 'Pricing',
        purpose: 'States the money.',
        objective: 'Use supplied prices only.',
        include: ['package prices'],
        avoid: ['discounts'],
        never_invent: ['fees'],
        expects: ['amount'],
        visual_allowed: [],
        requires: [],
      },
    ],
    archetypes: { introduction: 'opening', approach: 'process', pricing: 'commercial' },
    organizer: {
      client_name: 'Northwind Retail',
      business_name: 'Studio Nine',
      industry: 'retail',
      service: 'website redesign',
      tone: 'formal',
      sections: ['Introduction', 'Approach', 'Pricing'],
      notes: [
        {
          title: 'Northwind Retail',
          body: 'Northwind Retail runs eight stores in the north of England.',
          source: 'client',
          kind: 'client',
        },
      ],
      problem: 'Their current site cannot take online orders.',
      facts: { business_name: 'Northwind Retail', key_points: ['stores', 'north of England'] },
      packages: [{ name: 'Starter', price: 4_500 }, { name: 'Growth', price: 8_000 }],
      timeline: 'Discovery, Design, Build, Launch',
      document_type: 'proposal',
      template_name: 'Website proposal',
    },
    deterministic: {
      introduction: 'Northwind Retail works in retail and needs a website redesign.',
      approach: '',
      pricing: '',
    },
    blocks: [
      { id: 'b_head', type: 'heading', text: 'Introduction', level: 'h2', sectionKey: 'introduction' },
      { id: 'b_intro', type: 'paragraph', text: 'Northwind Retail works in retail.', sectionKey: 'introduction' },
      { id: 'b_approach_head', type: 'heading', text: 'Approach', level: 'h2', sectionKey: 'approach' },
      { id: 'b_steps', type: 'list', text: 'Discovery; Design; Build; Launch', sectionKey: 'approach' },
    ],
    images: ['https://example.com/northwind-shop.jpg'],
    timeline: 'Discovery, Design, Build, Launch',
    packages: [
      { name: 'Starter', price: 4_500 },
      { name: 'Growth', price: 8_000 },
    ],
    ...overrides,
  };
}

beforeEach(() => {
  mockedRun.mockReset();
});

describe('Revercue Bot organizer', () => {
  it('falls back to deterministic organisation when Z.AI is not configured', async () => {
    const result = await organizeWithBot(input({ env: {} as Bindings }));
    expect(result.usedGlm).toBe(false);
    expect(result.fallbackReason).toBe('ai_not_configured');
    expect(result.sections).toEqual(input().deterministic);
    expect(result.notes[0]).toContain('not configured');
    expect(mockedRun).not.toHaveBeenCalled();
  });

  it('places model copy in the section that owns the material', async () => {
    mockedRun.mockResolvedValue(
      modelJob(
        JSON.stringify({
          sections: [
            {
              key: 'introduction',
              text: 'Northwind Retail runs eight stores in the north of England. Their current site cannot take online orders, so this proposal sets out a redesign.',
            },
            {
              key: 'approach',
              text: 'The work runs in four stages: Discovery, Design, Build and Launch, with the client reviewing at the end of each stage.',
            },
          ],
          visuals: [],
        }),
      ),
    );
    const result = await organizeWithBot(input());
    expect(result.usedGlm).toBe(true);
    expect(result.model).toBe('glm-4.7-flash');
    expect(result.sections.introduction).toContain('Northwind Retail');
    expect(result.sections.approach).toContain('Discovery');
    // A section the model left out keeps the deterministic copy.
    expect(result.sections.pricing).toBe('');
  });

  it('drops a sentence that invents a number or a date', async () => {
    mockedRun.mockResolvedValue(
      modelJob(
        JSON.stringify({
          sections: [
            {
              key: 'approach',
              text: 'Northwind Retail runs eight stores in the north of England. The redesign will take 12 weeks and start in March.',
            },
          ],
        }),
      ),
    );
    const result = await organizeWithBot(input());
    const text = result.sections.approach ?? '';
    expect(text).toContain('eight stores');
    expect(text).not.toContain('12 weeks');
    expect(text).not.toContain('March');
    expect(result.removedClaims.join(' ')).toContain('12 weeks');
  });

  it('ignores a section key the template does not have', async () => {
    mockedRun.mockResolvedValue(
      modelJob(
        JSON.stringify({
          sections: [
            { key: 'secret_section', text: 'This copy belongs nowhere in the template at all.' },
            { key: 'introduction', text: 'Northwind Retail runs eight stores in the north of England today.' },
          ],
        }),
      ),
    );
    const result = await organizeWithBot(input());
    expect(result.sections).not.toHaveProperty('secret_section');
    expect(result.sections.introduction).toContain('Northwind');
  });

  it('never lets the model rewrite a contract clause', async () => {
    mockedRun.mockResolvedValue(
      modelJob(
        JSON.stringify({
          sections: [
            { key: 'liability', text: 'The supplier accepts unlimited liability for every possible loss.' },
            { key: 'introduction', text: 'Northwind Retail runs eight stores in the north of England.' },
          ],
        }),
      ),
    );
    const contract = input({
      documentType: 'contract',
      sections: ['Introduction', 'Liability'],
      archetypes: { introduction: 'opening', liability: 'legal' },
      deterministic: { introduction: 'Supplied introduction.', liability: 'Supplied liability clause.' },
      guides: [
        input().guides[0],
        {
          key: 'liability',
          title: 'Liability',
          purpose: 'Sets the liability cap.',
          objective: 'State the negotiated cap.',
          include: ['the cap'],
          avoid: ['unlimited liability'],
          never_invent: ['liability caps'],
          expects: ['obligations'],
          visual_allowed: [],
          requires: [],
        },
      ],
    });
    const result = await organizeWithBot(contract);
    // The clause keeps the author's own wording.
    expect(result.sections.liability).toBe('Supplied liability clause.');
    expect(result.sections.introduction).toContain('Northwind');
  });

  it('accepts only visuals the section allows, anchored to a real block', async () => {
    mockedRun.mockResolvedValue(
      modelJob(
        JSON.stringify({
          sections: [
            { key: 'approach', text: 'The work runs in four stages with a client review at the end of each.' },
          ],
          visuals: [
            { after_block_id: 'b_steps', type: 'icon', query: 'workflow', reason: 'Helps the list scan.' },
            { after_block_id: 'b_intro', type: 'icon', query: 'shop', reason: 'Not allowed in the opening.' },
            { after_block_id: 'does_not_exist', type: 'diagram', query: 'process' },
            { after_block_id: 'b_intro', type: 'chart', query: 'prices' },
          ],
        }),
      ),
    );
    const result = await organizeWithBot(input());
    expect(result.visualRequests).toHaveLength(1);
    expect(result.visualRequests[0]).toMatchObject({
      type: 'icon',
      afterBlockId: 'b_steps',
      section_id: 'approach',
    });
  });

  it('builds chart data from the author’s packages, never from the model', async () => {
    mockedRun.mockResolvedValue(
      modelJob(
        JSON.stringify({
          sections: [],
          visuals: [{ after_block_id: 'b_steps', type: 'chart', query: 'investment', reason: 'Compares packages.' }],
        }),
      ),
    );
    const pricing = input({
      sections: ['Approach', 'Pricing'],
      archetypes: { approach: 'process', pricing: 'commercial' },
      guides: [
        { ...input().guides[1], visual_allowed: ['chart'] },
        { ...input().guides[2], visual_allowed: ['chart'] },
      ],
      blocks: [
        { id: 'b_head', type: 'heading', text: 'Pricing', level: 'h2', sectionKey: 'pricing' },
        { id: 'b_pricing', type: 'paragraph', text: 'Two packages are available.', sectionKey: 'pricing' },
      ],
    });
    // b_steps is not in this document, so the plan must anchor to b_pricing.
    const result = await organizeWithBot(pricing);
    expect(result.visualRequests).toHaveLength(0);

    mockedRun.mockResolvedValue(
      modelJob(
        JSON.stringify({
          sections: [],
          visuals: [{ after_block_id: 'b_pricing', type: 'chart', query: 'investment', reason: 'Compares packages.' }],
        }),
      ),
    );
    const accepted = await organizeWithBot(pricing);
    expect(accepted.visualRequests[0]).toMatchObject({
      type: 'chart',
      data: { labels: ['Starter', 'Growth'], values: [4_500, 8_000] },
    });
  });

  it('never puts an image in a contract', async () => {
    mockedRun.mockResolvedValue(
      modelJob(
        JSON.stringify({
          sections: [],
          visuals: [{ after_block_id: 'b_head', type: 'image', query: 'shop', image_index: 0 }],
        }),
      ),
    );
    const result = await organizeWithBot(input({ documentType: 'contract' }));
    expect(result.visualRequests).toHaveLength(0);
  });

  it('falls back cleanly when the provider is unavailable', async () => {
    mockedRun.mockRejectedValue(new Error('ai_unavailable'));
    const result = await organizeWithBot(input());
    expect(result.usedGlm).toBe(false);
    expect(result.fallbackReason).toBe('ai_unavailable');
    expect(result.sections).toEqual(input().deterministic);
  });

  it('falls back when the model returns unusable structure', async () => {
    mockedRun.mockResolvedValue(modelJob('I could not do that.'));
    const result = await organizeWithBot(input());
    expect(result.usedGlm).toBe(false);
    expect(result.fallbackReason).toBe('invalid_output');
  });

  it('plans conservative visuals from the template alone', () => {
    const plan = planVisualsFromGuidance(
      input({
        blocks: [
          { id: 'b_head', type: 'heading', text: 'Introduction', level: 'h2', sectionKey: 'introduction' },
          { id: 'b_intro', type: 'paragraph', text: 'Northwind Retail.', sectionKey: 'introduction' },
          { id: 'b_approach_head', type: 'heading', text: 'Approach', level: 'h2', sectionKey: 'approach' },
          { id: 'b_steps', type: 'list', text: 'Discovery; Design', sectionKey: 'approach' },
        ],
        timeline: 'Discovery, Design, Build, Launch',
        images: ['https://example.com/shop.jpg'],
      }),
    );
    // Image in the opening (allowed), diagram skipped because the list already
    // carries the sequence? No: only a timeline block counts as rendered, so a
    // diagram is allowed here. The icon is not chosen because the preferred
    // type for 'approach' is a diagram.
    expect(plan.requests[0]).toMatchObject({ type: 'image', afterBlockId: 'b_intro' });
    expect(plan.requests.every((request) => request.afterBlockId)).toBe(true);
  });

  it('does not plan a diagram when the page already renders the timeline', () => {
    const plan = planVisualsFromGuidance(
      input({
        blocks: [
          { id: 'b_head', type: 'heading', text: 'Approach', level: 'h2', sectionKey: 'approach' },
          { id: 'b_steps', type: 'list', text: 'Discovery; Design', sectionKey: 'approach' },
          { id: 'b_time', type: 'timeline', text: '', sectionKey: 'approach' },
        ],
        images: [],
        guides: [{ ...input().guides[1], visual_allowed: ['diagram'] }],
        sections: ['Approach'],
      }),
    );
    expect(plan.requests).toHaveLength(0);
  });

  it('detects unsupported figures sentence by sentence', () => {
    const corpus = 'The client has 8 stores and a budget of £4,500.';
    const result = filterUnsupportedClaims(
      'The client has 8 stores. Revenue will grow 40% in March.',
      corpus,
    );
    expect(result.text).toBe('The client has 8 stores.');
    expect(result.removed).toHaveLength(1);
  });
});
