import { createPrompt, createRequest, type PendingPrompt, type ShiftRequest } from '@along/core';
import type { Harness } from './harness';

/** Sam asks for cover on Thursday and the system offers it to Maria: a 2nd prompt for her. */
export async function secondCoverageOfferToMaria(
  h: Harness,
): Promise<{ request: ShiftRequest; prompt: PendingPrompt }> {
  return h.tenant(async (store) => {
    const now = h.clock.now();
    const sam = (await store.getUser(h.demo.people.sam!.id))!;
    const [thursday] = await store.listShiftsForUser(
      sam.id,
      new Date('2026-11-26T00:00:00-08:00'),
      new Date('2026-11-27T00:00:00-08:00'),
    );
    const request = await createRequest(
      { store, actor: { kind: 'user', user: sam }, now },
      {
        type: 'coverage',
        requesterId: sam.id,
        shiftId: thursday!.id,
        details: {},
        submitTo: 'pending_peer',
      },
    );
    const prompt = await createPrompt(
      { store, actor: { kind: 'system', reason: 'test' }, now },
      {
        userId: h.demo.people.maria!.id,
        kind: 'coverage_offer',
        requestId: request.id,
        question: "Can you cover Sam's Thu 3 PM–7 PM shift? Reply YES or NO.",
        summary: "Cover Sam's Thu Nov 26 shift",
        options: [],
        payload: {
          kind: 'coverage_offer',
          requestId: request.id,
          shiftId: thursday!.id,
          forUserId: sam.id,
        },
        expiresAt: new Date(now.getTime() + 24 * 3600_000),
      },
    );
    return { request, prompt };
  });
}
