import { createInterface } from 'node:readline';
import { AdapterRegistry, FakeAdapter, type RawWebhook, type SentRecord } from '@along/channels';
import { loadConfig } from '@along/config';
import {
  ManualClock,
  KeywordOverlapDetector,
  RuleBasedRouter,
  RuleBasedTicketExtractor,
  pollingScheduler,
  advanceClock,
  dispatchDue,
  runTicketSweep,
  formatShift,
  processInbound,
  receiveWebhook,
  silentLogger,
  type PipelineDeps,
  type User,
} from '@along/core';
import { DEMO, createAdminDb, createDatabase, seedDemo, truncateAll } from '@along/db';
import { TZDate } from '@date-fns/tz';
import { format } from 'date-fns';

const config = loadConfig();
const { db, close } = createDatabase(config.DATABASE_URL);
const admin = createAdminDb(config.DATABASE_ADMIN_URL);
const clock = new ManualClock(new Date());
const tz = DEMO.timezone;

const c = {
  dim: (s: string) => `\x1b[2m${s}\x1b[0m`,
  bold: (s: string) => `\x1b[1m${s}\x1b[0m`,
  cyan: (s: string) => `\x1b[36m${s}\x1b[0m`,
  yellow: (s: string) => `\x1b[33m${s}\x1b[0m`,
  red: (s: string) => `\x1b[31m${s}\x1b[0m`,
};

let people: User[] = [];
let tenantId = '';
/** Last message each phone received, for `name^:` threaded replies. */
const lastReceived = new Map<string, string>();
let lastWebhook: RawWebhook | null = null;

const printSend = (r: SentRecord) => {
  const who = people.find((p) => p.phone === r.message.to);
  const label = who ? `${who.name} (${who.role})` : r.message.to;
  lastReceived.set(r.message.to, r.providerMessageId);
  const body = r.message.text.split('\n').join(`\n${' '.repeat(label.length + 5)}`);
  console.log(`  ${c.cyan('→')} ${c.bold(label)}: ${body}`);
};

const adapter = new FakeAdapter(config.FAKE_WEBHOOK_SECRET, () => clock.now(), printSend);
const deps: PipelineDeps = {
  db,
  adapters: new AdapterRegistry([adapter]),
  router: new RuleBasedRouter(),
  clock,
  logger: silentLogger,
  routerConfidenceThreshold: config.ROUTER_CONFIDENCE_THRESHOLD,
  ticketExtractor: new RuleBasedTicketExtractor(),
  duplicateDetector: new KeywordOverlapDetector(),
  ticketScheduler: pollingScheduler,
};

const localNow = () => format(new TZDate(clock.now().getTime(), tz), 'EEE MMM d, h:mm a');

async function load(): Promise<boolean> {
  const line = await db.resolveChannelLine('fake', DEMO.lineAddress);
  if (!line) return false;
  tenantId = line.tenantId;
  people = await db.withTenant(tenantId, (s) => s.listUsers());
  return true;
}

async function reset(): Promise<void> {
  await truncateAll(admin.db);
  adapter.reset();
  lastReceived.clear();
  await seedDemo(admin.db, clock.now());
  await load();
  console.log(c.dim(`Seeded ${DEMO.tenantName} at ${localNow()}.`));
}

async function deliver(wh: RawWebhook): Promise<void> {
  lastWebhook = wh;
  const res = await receiveWebhook(deps, 'fake', wh);
  if (res.status !== 200) console.log(c.red(`  webhook rejected: ${res.status}`));
  if (res.status === 200 && res.jobs.length === 0) console.log(c.dim('  (duplicate ignored)'));
  for (const job of res.jobs) {
    const out = await processInbound(deps, job);
    console.log(c.dim(`  [${out?.outcome ?? 'already processed'}]`));
  }
  await dispatchDue(deps);
  await showDeferred();
}

async function showDeferred(): Promise<void> {
  const scheduled = await db.withTenant(tenantId, (s) => s.listOutbound());
  for (const o of scheduled.filter((x) => x.status === 'scheduled')) {
    const who = people.find((p) => p.id === o.userId)?.name ?? o.toAddress;
    const at = format(new TZDate(o.sendAfter.getTime(), tz), 'EEE h:mm a');
    console.log(
      c.yellow(`  ⏸ for ${who}, held until ${at} (quiet hours): ${o.body.slice(0, 60)}…`),
    );
  }
}

function parseDuration(s: string): number | null {
  const m = /^(\d+)\s*(m|min|h|hr|d)$/.exec(s.trim());
  if (!m) return null;
  const n = Number(m[1]);
  return m[2] === 'd' ? n * 86_400_000 : m[2]?.startsWith('h') ? n * 3_600_000 : n * 60_000;
}

const HELP = `
  ${c.bold('as <name>: <text>')}   text the business line as that person (or just ${c.bold('<name>: <text>')})
  ${c.bold('<name>^: <text>')}     same, as a threaded reply to the last message they received
  ${c.bold('+1555…: <text>')}      text from any phone number (e.g. an unknown sender)
  :who                 people, consent, open prompts
  :requests            all requests and their state
  :tickets             all tickets, status, priority, assignee
  :schedule            the week's shifts
  :advance <30m|2h|1d> move the clock forward, firing reminders and digests at their own times
                       (also works without the colon: advance 2h)
  :at <YYYY-MM-DD HH:mm>  set the clock (business local time)
  :dup                 re-deliver the last webhook (duplicate test)
  :reset [YYYY-MM-DD HH:mm]  wipe and re-seed at the current clock (or at that local time)
  :quit
`;

async function command(line: string): Promise<boolean> {
  const [first, ...rest] = line.slice(1).trim().split(/\s+/);
  const cmd = first ?? '';
  const arg = rest.join(' ');
  switch (cmd) {
    case 'quit':
    case 'q':
    case 'exit':
      return false;
    case 'help':
      console.log(HELP);
      break;
    case 'who':
      await db.withTenant(tenantId, async (s) => {
        for (const p of await s.listUsers()) {
          const open = await s.listOpenPrompts(p.id, clock.now());
          const flags = [p.role, p.consentStatus, p.isMinor ? 'minor' : null]
            .filter(Boolean)
            .join(', ');
          console.log(`  ${c.bold(p.name.padEnd(7))} ${p.phone}  ${c.dim(flags)}`);
          for (const pr of open)
            console.log(`      ${c.yellow('?')} ${pr.summary} ${c.dim(`(${pr.kind})`)}`);
        }
      });
      break;
    case 'tickets':
      await db.withTenant(tenantId, async (s) => {
        for (const t of await s.tickets.listTickets()) {
          const who = people.find((p) => p.id === t.assigneeId)?.name ?? '-';
          const from = people.find((p) => p.id === t.createdBy)?.name ?? '?';
          const extra =
            t.status === 'snoozed' && t.snoozedUntil
              ? ` until ${format(new TZDate(t.snoozedUntil.getTime(), tz), 'EEE h:mm a')}`
              : '';
          console.log(
            `  #${String(t.number).padEnd(4)} ${t.status.padEnd(12)} ${t.priority.padEnd(7)} ${who.padEnd(7)} ${c.dim(`${t.title} (from ${from})${extra}`)}`,
          );
        }
      });
      break;
    case 'requests':
      await db.withTenant(tenantId, async (s) => {
        for (const r of await s.listRequests()) {
          const who = people.find((p) => p.id === r.requesterId)?.name ?? '?';
          console.log(
            `  ${r.type.padEnd(10)} ${r.state.padEnd(16)} ${who.padEnd(7)} ${c.dim(r.details.text ?? '')}`,
          );
        }
      });
      break;
    case 'schedule':
      await db.withTenant(tenantId, async (s) => {
        const week = {
          from: new Date(clock.now().getTime() - 86_400_000),
          to: new Date(clock.now().getTime() + 8 * 86_400_000),
        };
        const rows: { at: Date; text: string }[] = [];
        for (const p of await s.listUsers(['employee'])) {
          for (const sh of await s.listShiftsForUser(p.id, week.from, week.to)) {
            rows.push({ at: sh.startsAt, text: `${formatShift(sh, tz).padEnd(26)} ${p.name}` });
          }
        }
        rows
          .sort((a, b) => a.at.getTime() - b.at.getTime())
          .forEach((r) => console.log(`  ${r.text}`));
      });
      break;
    case 'advance': {
      const ms = parseDuration(arg);
      if (!ms) {
        console.log(c.red('  usage: :advance 30m | 2h | 1d'));
        break;
      }
      // Steps through every due time on the way, so reminders print at their own times.
      await advanceClock(deps, clock, ms, [tenantId]);
      console.log(c.dim(`  now ${localNow()}`));
      await showDeferred();
      break;
    }
    case 'at': {
      const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec(arg);
      if (!m) {
        console.log(c.red('  usage: :at 2026-11-24 22:00'));
        break;
      }
      const [, y, mo, d, h, mi] = m.map(Number) as [number, number, number, number, number, number];
      clock.set(new Date(new TZDate(y, mo - 1, d, h, mi, 0, tz).getTime()));
      console.log(c.dim(`  now ${localNow()}`));
      if (tenantId) await runTicketSweep(deps);
      await dispatchDue(deps);
      await showDeferred();
      break;
    }
    case 'dup':
      if (lastWebhook) await deliver(lastWebhook);
      else console.log(c.dim('  nothing to re-deliver'));
      break;
    case 'reset': {
      // Optional start time: ":reset 2026-11-23 15:20" seeds as of then.
      const m = /^(\d{4})-(\d{2})-(\d{2})[ T](\d{1,2}):(\d{2})$/.exec(arg);
      if (m) {
        const [, y, mo, d, hh, mi] = m.map(Number) as [
          number,
          number,
          number,
          number,
          number,
          number,
        ];
        clock.set(new Date(new TZDate(y, mo - 1, d, hh, mi, 0, tz).getTime()));
      }
      await reset();
      break;
    }
    default:
      console.log(c.red(`  unknown command :${cmd}`) + c.dim('  (try :help)'));
  }
  return true;
}

async function text(line: string): Promise<void> {
  const m = /^(?:as\s+)?([^:^]+?)(\^)?\s*:\s*(.*)$/i.exec(line);
  if (!m?.[1]) {
    console.log(c.red('  expected "as <name>: <text>"') + c.dim('  (try :help)'));
    return;
  }
  const name = m[1].trim().toLowerCase();
  const person = people.find((p) => p.name.toLowerCase() === name);
  const phone = person?.phone ?? (/^\+?\d[\d\s()-]{6,}$/.test(m[1].trim()) ? m[1].trim() : null);
  if (!phone) {
    console.log(
      c.red(`  no one named "${m[1].trim()}"`) +
        c.dim(`  (${people.map((p) => p.name).join(', ')})`),
    );
    return;
  }
  const replyTo = m[2] ? lastReceived.get(phone) : undefined;
  await deliver(
    adapter.webhook({
      from: phone,
      to: DEMO.lineAddress,
      text: m[3] ?? '',
      ...(replyTo ? { replyTo } : {}),
    }),
  );
}

async function main(): Promise<void> {
  if (!(await load())) await reset();
  console.log(
    `${c.bold('Along simulator')} · ${DEMO.tenantName} · ${localNow()} ${c.dim('(:help for commands)')}`,
  );
  const tty = process.stdin.isTTY;
  // The async iterator buffers lines, so piped scripts (`pnpm sim < script.txt`) work too.
  const rl = createInterface({ input: process.stdin, output: process.stdout, terminal: tty });
  rl.setPrompt(c.dim('sim> '));
  if (tty) rl.prompt();
  try {
    for await (const raw of rl) {
      const line = raw.trim();
      if (line && !line.startsWith('#')) {
        if (!tty) console.log(c.dim(`sim> ${line}`));
        try {
          if (/^advance\s/i.test(line)) {
            await command(`:${line}`);
          } else if (line.startsWith(':')) {
            if (!(await command(line))) break;
          } else {
            await text(line);
          }
        } catch (err) {
          console.log(c.red(`  error: ${err instanceof Error ? err.message : String(err)}`));
        }
      }
      if (tty) rl.prompt();
    }
  } finally {
    rl.close();
    await close();
    await admin.close();
  }
}

await main();
