import { formatShift, type ConsentStatus, type UserRole } from '@along/core';
import { TZDate } from '@date-fns/tz';
import type { AdminDb } from './admin';
import {
  auditLog,
  channelLines,
  messages,
  outboundMessages,
  pendingPrompts,
  requests,
  shiftAssignments,
  shifts,
  tenants,
  users,
} from './schema';

export interface PersonSpec {
  key: string;
  name: string;
  phone: string;
  role: UserRole;
  isMinor?: boolean;
  consent?: ConsentStatus;
}

export interface TenantSpec {
  name: string;
  timezone: string;
  lineAddress: string;
  provider?: string;
  quietHoursStart?: string;
  quietHoursEnd?: string;
  people: PersonSpec[];
}

export interface SeededPerson {
  id: string;
  name: string;
  phone: string;
  role: UserRole;
}

export interface SeededTenant {
  tenantId: string;
  channelLineId: string;
  lineAddress: string;
  provider: string;
  people: Record<string, SeededPerson>;
}

/**
 * Operator-level tenant creation (runs as the owner role, bypassing RLS). Onboarding by
 * text replaces this for real businesses in a later milestone.
 */
export async function seedTenant(db: AdminDb, spec: TenantSpec, now: Date): Promise<SeededTenant> {
  const provider = spec.provider ?? 'fake';
  const [tenant] = await db
    .insert(tenants)
    .values({
      name: spec.name,
      timezone: spec.timezone,
      quietHoursStart: spec.quietHoursStart ?? '21:00',
      quietHoursEnd: spec.quietHoursEnd ?? '08:00',
      trustRampStart: now,
      createdAt: now,
    })
    .returning();
  if (!tenant) throw new Error('seed: tenant insert failed');
  const [line] = await db
    .insert(channelLines)
    .values({ tenantId: tenant.id, provider, address: spec.lineAddress })
    .returning();
  if (!line) throw new Error('seed: line insert failed');

  const people: Record<string, SeededPerson> = {};
  for (const [i, p] of spec.people.entries()) {
    const [u] = await db
      .insert(users)
      .values({
        tenantId: tenant.id,
        name: p.name,
        phone: p.phone,
        role: p.role,
        isMinor: p.isMinor ?? false,
        consentStatus: p.consent ?? 'opted_in',
        consentUpdatedAt: p.consent === 'pending' ? null : now,
        qualifications: p.role === 'employee' ? ['tutor'] : [],
        // Stable ordering for listUsers().
        createdAt: new Date(now.getTime() + i),
      })
      .returning();
    if (!u) throw new Error('seed: user insert failed');
    people[p.key] = { id: u.id, name: u.name, phone: u.phone, role: u.role };
  }
  return {
    tenantId: tenant.id,
    channelLineId: line.id,
    lineAddress: line.address,
    provider,
    people,
  };
}

export const DEMO = {
  tenantName: 'Brightside Tutoring',
  timezone: 'America/Los_Angeles',
  lineAddress: '+13105550100',
  people: [
    { key: 'dana', name: 'Dana', phone: '+13105550101', role: 'owner' },
    { key: 'maria', name: 'Maria', phone: '+13105550102', role: 'employee' },
    { key: 'sam', name: 'Sam', phone: '+13105550103', role: 'employee' },
    { key: 'jordan', name: 'Jordan', phone: '+13105550104', role: 'employee' },
    // A minor who hasn't replied to the opt-in yet.
    {
      key: 'alex',
      name: 'Alex',
      phone: '+13105550105',
      role: 'employee',
      isMinor: true,
      consent: 'pending',
    },
  ] satisfies PersonSpec[],
} as const;

/** Who works the two 3–7 PM slots each weekday, and the Saturday 10–2 slot. */
const ROTA: Record<number, string[]> = {
  1: ['maria', 'sam'],
  2: ['jordan', 'alex'],
  3: ['maria', 'jordan'],
  4: ['sam', 'alex'],
  5: ['maria', 'jordan'],
  6: ['sam', 'jordan'],
};

export interface DemoSeed extends SeededTenant {
  coverageRequestId: string;
  coveragePromptId: string;
  coverageShiftId: string;
}

/**
 * The demo tutoring center: owner Dana, four tutors (Alex is a minor, not yet opted in),
 * one week of shifts starting today, and one open coverage offer to Maria for one of
 * Jordan's shifts.
 */
export async function seedDemo(db: AdminDb, now: Date): Promise<DemoSeed> {
  const t = await seedTenant(
    db,
    {
      name: DEMO.tenantName,
      timezone: DEMO.timezone,
      lineAddress: DEMO.lineAddress,
      people: [...DEMO.people],
    },
    now,
  );
  const tz = DEMO.timezone;
  const today = new TZDate(now.getTime(), tz);

  const byDay: { date: TZDate; slots: { shiftId: string; who: string; startsAt: Date }[] }[] = [];
  for (let i = 0; i < 7; i++) {
    const day = new TZDate(today.getFullYear(), today.getMonth(), today.getDate() + i, 0, 0, 0, tz);
    const rota = ROTA[day.getDay()];
    if (!rota) continue;
    const saturday = day.getDay() === 6;
    const slots: { shiftId: string; who: string; startsAt: Date }[] = [];
    for (const who of rota) {
      const start = new TZDate(
        day.getFullYear(),
        day.getMonth(),
        day.getDate(),
        saturday ? 10 : 15,
        0,
        0,
        tz,
      );
      const end = new TZDate(
        day.getFullYear(),
        day.getMonth(),
        day.getDate(),
        saturday ? 14 : 19,
        0,
        0,
        tz,
      );
      const [s] = await db
        .insert(shifts)
        .values({
          tenantId: t.tenantId,
          startsAt: new Date(start.getTime()),
          endsAt: new Date(end.getTime()),
          role: 'tutor',
        })
        .returning();
      if (!s) throw new Error('seed: shift insert failed');
      const person = t.people[who];
      if (!person) throw new Error(`seed: unknown person ${who}`);
      await db
        .insert(shiftAssignments)
        .values({ tenantId: t.tenantId, shiftId: s.id, userId: person.id });
      slots.push({ shiftId: s.id, who, startsAt: s.startsAt });
    }
    byDay.push({ date: day, slots });
  }

  // Jordan's first shift at least a day out, on a day Maria isn't already working.
  const minStart = now.getTime() + 24 * 3600_000;
  const pick =
    byDay
      .flatMap((d) => d.slots.map((s) => ({ ...s, day: d })))
      .find(
        (s) =>
          s.who === 'jordan' &&
          s.startsAt.getTime() >= minStart &&
          !s.day.slots.some((o) => o.who === 'maria'),
      ) ?? byDay.flatMap((d) => d.slots).find((s) => s.who === 'jordan');
  if (!pick) throw new Error('seed: no shift for Jordan');

  const jordan = t.people.jordan!;
  const maria = t.people.maria!;
  const [req] = await db
    .insert(requests)
    .values({
      tenantId: t.tenantId,
      type: 'coverage',
      state: 'pending_peer',
      requesterId: jordan.id,
      shiftId: pick.shiftId,
      details: { text: 'Can someone cover my shift?', intent: 'call_out' },
      createdAt: now,
      updatedAt: now,
    })
    .returning();
  if (!req) throw new Error('seed: request insert failed');

  const pickedShift = await db.query.shifts.findFirst({
    where: (s, { eq }) => eq(s.id, pick.shiftId),
  });
  if (!pickedShift) throw new Error('seed: picked shift missing');
  const shiftLabel = formatShift(pickedShift, tz);
  const offeredAt = new Date(now.getTime() - 3600_000);
  const question = `Hi Maria, can you cover Jordan's ${shiftLabel} shift? Reply YES or NO.`;
  const providerMessageId = 'seed-coverage-offer-1';
  const [out] = await db
    .insert(outboundMessages)
    .values({
      tenantId: t.tenantId,
      userId: maria.id,
      channelLineId: t.channelLineId,
      toAddress: maria.phone,
      body: question,
      purpose: 'prompt',
      urgency: 'normal',
      idempotencyKey: `seed:coverage_offer:${req.id}:${maria.id}`,
      status: 'sent',
      sendAfter: offeredAt,
      attempts: 1,
      providerMessageId,
      sentAt: offeredAt,
      createdAt: offeredAt,
    })
    .returning();
  if (!out) throw new Error('seed: outbound insert failed');
  await db.insert(messages).values({
    tenantId: t.tenantId,
    channelLineId: t.channelLineId,
    userId: maria.id,
    direction: 'outbound',
    provider: t.provider,
    providerMessageId,
    fromAddress: t.lineAddress,
    toAddress: maria.phone,
    body: question,
    occurredAt: offeredAt,
    processedAt: offeredAt,
  });
  const [prompt] = await db
    .insert(pendingPrompts)
    .values({
      tenantId: t.tenantId,
      userId: maria.id,
      kind: 'coverage_offer',
      requestId: req.id,
      question,
      summary: `Cover Jordan's ${shiftLabel} shift`,
      options: [],
      payload: {
        kind: 'coverage_offer',
        requestId: req.id,
        shiftId: pick.shiftId,
        forUserId: jordan.id,
      },
      outboundMessageId: out.id,
      expiresAt: new Date(now.getTime() + 24 * 3600_000),
      createdAt: offeredAt,
    })
    .returning();
  if (!prompt) throw new Error('seed: prompt insert failed');

  await db.insert(auditLog).values([
    {
      tenantId: t.tenantId,
      actorType: 'system',
      actorReason: 'seed',
      action: 'request.created',
      entityType: 'request',
      entityId: req.id,
      before: null,
      after: { type: 'coverage', state: 'pending_peer' },
      createdAt: offeredAt,
    },
    {
      tenantId: t.tenantId,
      actorType: 'system',
      actorReason: 'seed',
      action: 'prompt.created',
      entityType: 'pending_prompt',
      entityId: prompt.id,
      before: null,
      after: { kind: 'coverage_offer', userId: maria.id },
      createdAt: offeredAt,
    },
  ]);

  return {
    ...t,
    coverageRequestId: req.id,
    coveragePromptId: prompt.id,
    coverageShiftId: pick.shiftId,
  };
}
