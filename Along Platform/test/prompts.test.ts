import { copy } from '@along/core';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness } from './harness';
import { secondCoverageOfferToMaria } from './helpers';

const h = createHarness();
beforeEach(() => h.reset());
afterAll(() => h.close());

const prompt = (id: string) => h.tenant((s) => s.getPrompt(id));
const request = (id: string) => h.tenant((s) => s.getRequest(id));

describe('pending prompts', () => {
  it('"yes" with one open prompt resolves it', async () => {
    const res = await h.text('maria', 'yep');
    expect(res.outcomes).toEqual(['coverage_accepted']);
    expect((await prompt(h.demo.coveragePromptId))?.status).toBe('resolved');
    const req = await request(h.demo.coverageRequestId);
    expect(req).toMatchObject({
      state: 'pending_manager',
      details: { coverUserId: h.demo.people.maria!.id },
    });
    expect(h.inbox('maria')).toEqual([copy.coverageAcceptedThanks('Maria', 'Dana')]);
    expect(h.inbox('dana')[0]).toMatch(
      /^Maria offered to cover Jordan's shift \(Tue Nov 24, 3 PM–7 PM\)/,
    );
  });

  it('"no" declines without advancing the request', async () => {
    await h.text('maria', 'nope');
    expect((await prompt(h.demo.coveragePromptId))?.status).toBe('resolved');
    expect((await request(h.demo.coverageRequestId))?.state).toBe('pending_peer');
    expect(h.inbox('dana')).toEqual([]);
  });

  it('"yes" with two open prompts asks which one; "2" resolves the second', async () => {
    const second = await secondCoverageOfferToMaria(h);

    const ask = await h.text('maria', 'yes');
    expect(ask.outcomes).toEqual(['fast_path_disambiguation']);
    expect(h.inbox('maria').at(-1)).toBe(
      copy.disambiguate([
        "Cover Jordan's Tue Nov 24, 3 PM–7 PM shift",
        "Cover Sam's Thu Nov 26 shift",
      ]),
    );
    // Nothing was resolved yet.
    expect((await prompt(h.demo.coveragePromptId))?.status).toBe('open');
    expect((await prompt(second.prompt.id))?.status).toBe('open');

    const pick = await h.text('maria', '2');
    expect(pick.outcomes).toEqual(['coverage_accepted']);
    expect((await prompt(second.prompt.id))?.status).toBe('resolved');
    expect((await request(second.request.id))?.state).toBe('pending_manager');
    // The first one is untouched and still answerable.
    expect((await prompt(h.demo.coveragePromptId))?.status).toBe('open');
    expect((await request(h.demo.coverageRequestId))?.state).toBe('pending_peer');

    expect((await h.text('maria', 'no')).outcomes).toEqual(['coverage_declined']);
    expect((await prompt(h.demo.coveragePromptId))?.status).toBe('resolved');
  });

  it('uses the reply-to id when the channel provides one', async () => {
    await secondCoverageOfferToMaria(h);
    const res = await h.text('maria', 'yes', { replyTo: 'seed-coverage-offer-1' });
    expect(res.outcomes).toEqual(['coverage_accepted']);
    expect((await request(h.demo.coverageRequestId))?.state).toBe('pending_manager');
  });

  it('re-asks on an out-of-range number', async () => {
    await secondCoverageOfferToMaria(h);
    await h.text('maria', 'yes');
    expect((await h.text('maria', '7')).outcomes).toEqual(['fast_path_reask']);
    expect(h.inbox('maria').at(-1)).toBe(copy.replyNumber(2));
  });

  it('does not resolve an expired prompt', async () => {
    h.clock.advance(24 * 3600_000 + 1);
    const res = await h.text('maria', 'yes');
    expect(res.outcomes).toEqual(['fast_path_nothing_pending']);
    expect(h.inbox('maria')).toEqual([copy.nothingPending()]);
    expect((await prompt(h.demo.coveragePromptId))?.status).toBe('expired');
    expect((await request(h.demo.coverageRequestId))?.state).toBe('pending_peer');
    expect(await h.auditActions()).toContain('prompt.expired');
  });

  it('an expired disambiguation does not resolve either', async () => {
    await secondCoverageOfferToMaria(h);
    await h.text('maria', 'yes');
    h.clock.advance(31 * 60_000);
    const res = await h.text('maria', '2');
    // "2" with two open yes/no prompts and no live disambiguation: neither accepts a number.
    expect(res.outcomes).toEqual(['fast_path_unmatched_answer']);
  });

  it('a non-answer text with prompts open goes to the router', async () => {
    expect((await h.text('maria', 'running 5 late')).outcomes).toEqual(['late_recorded']);
    expect((await prompt(h.demo.coveragePromptId))?.status).toBe('open');
  });
});
