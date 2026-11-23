import {
  PermissionError,
  createRequest,
  resolvePrompt,
  transitionRequest,
  type Actor,
  type TenantStore,
} from '@along/core';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { createHarness, type PersonKey } from './harness';

const h = createHarness();
beforeEach(() => h.reset());
afterAll(() => h.close());

const as = async (s: TenantStore, who: PersonKey): Promise<Actor> => ({
  kind: 'user',
  user: (await s.getUser(h.demo.people[who]!.id))!,
});

const samTimeOff = () =>
  h.tenant(async (s) =>
    createRequest(
      { store: s, actor: await as(s, 'sam'), now: h.clock.now() },
      {
        type: 'time_off',
        requesterId: h.demo.people.sam!.id,
        shiftId: null,
        details: {},
        submitTo: 'pending_manager',
      },
    ),
  );

const transition = (who: PersonKey, id: string, to: 'approved' | 'rejected' | 'cancelled') =>
  h.tenant(async (s) =>
    transitionRequest({ store: s, actor: await as(s, who), now: h.clock.now() }, id, to),
  );

describe('permissions', () => {
  it("an employee cannot transition another employee's request; the owner can", async () => {
    const req = await samTimeOff();
    await expect(transition('maria', req.id, 'cancelled')).rejects.toBeInstanceOf(PermissionError);
    await expect(transition('maria', req.id, 'approved')).rejects.toBeInstanceOf(PermissionError);
    expect((await h.tenant((s) => s.getRequest(req.id)))?.state).toBe('pending_manager');

    expect((await transition('dana', req.id, 'approved')).state).toBe('approved');
  });

  it('an employee cannot approve their own request but can cancel it', async () => {
    const req = await samTimeOff();
    await expect(transition('sam', req.id, 'approved')).rejects.toBeInstanceOf(PermissionError);
    expect((await transition('sam', req.id, 'cancelled')).state).toBe('cancelled');
  });

  it('an employee cannot create a request for someone else', async () => {
    await expect(
      h.tenant(async (s) =>
        createRequest(
          { store: s, actor: await as(s, 'maria'), now: h.clock.now() },
          {
            type: 'time_off',
            requesterId: h.demo.people.sam!.id,
            shiftId: null,
            details: {},
            submitTo: 'pending_manager',
          },
        ),
      ),
    ).rejects.toBeInstanceOf(PermissionError);
  });

  it("an employee cannot answer another employee's prompt", async () => {
    await expect(
      h.tenant(async (s) =>
        resolvePrompt(
          { store: s, actor: await as(s, 'sam'), now: h.clock.now() },
          h.demo.coveragePromptId,
          { kind: 'yes' },
        ),
      ),
    ).rejects.toBeInstanceOf(PermissionError);
  });

  it('a failed action leaves no partial state or audit rows', async () => {
    const req = await samTimeOff();
    const before = await h.auditActions();
    await expect(transition('maria', req.id, 'approved')).rejects.toThrow();
    expect(await h.auditActions()).toEqual(before);
  });
});
