# Along

Along is a text-message assistant for small businesses. Owners and staff text it like a
coworker, and it handles the everyday scheduling and to-do chores. Our first business is a
tutoring company.

Nobody installs an app or logs in. Everything happens over text.

## What it does

### Shifts and schedules
- **Running late:** a tutor texts "running 15 late". Along tells the manager right away and
  replies "thanks for the heads-up".
- **Calling out:** "can't work friday" becomes a request. The manager gets a text that they
  answer YES or NO, and the tutor hears back.
- **Time off:** "can I take Thursday off?" works the same way.
- **Covering a shift:** when a coworker is asked to cover and replies "yes", the manager
  approves, and everyone involved is told.
- **Anything it doesn't understand** gets passed to the manager instead of guessed at.

### Tickets (tasks and problems)
- A tutor texts "we're out of printed algebra 2 worksheets for the 4pm group".
- Along logs it as a ticket (for example **#14**), replies "Got it, logged #14…", and tells
  the right person. Supplies go to the manager; broken equipment and building problems go
  to the owner.
- It keeps reminding that person until the ticket is done. How often depends on how urgent
  it is:
  - **Urgent** (someone hurt, a student alone): reminders after 15 and 45 minutes, then
    the owner is told.
  - **High** (ran out of something): a reminder every 2 working hours.
  - **Normal:** in the morning list, plus one reminder on the day it's due.
  - **Low** ("no rush"): only in the morning list.
- If two people report the same problem, Along adds the second report to the existing
  ticket instead of making a new one.
- The manager only needs short replies:
  - `done`
  - `on it`
  - `snooze 2h`
  - `give it to Sam`
  - `make it urgent`
  - `not needed`
  - `#14 done` (works any time, for any ticket)
- When a ticket is done, the person who reported it gets a text.
- Every morning the manager and owner each get one short list of their open tickets.
- "remind me to order SAT prep books friday" makes a reminder ticket for yourself.

### Being polite and safe
- Everyone has to say YES before getting texts, and STOP always works.
- Nothing non-urgent is sent at night (9 PM–8 AM). It waits until morning.
- Each person gets at most 6 non-urgent ticket pings a day. Anything over the limit goes into
  the next morning list.
- Staff can only change their own tickets and requests. The manager and owner can change
  anything.
- Each business only ever sees its own data.
- Every change is written to a log.
- If the text provider sends the same message twice, nothing happens twice.

## What it doesn't do yet

- No AI yet. It works from simple keyword rules.
- No real phone numbers yet. It uses a pretend text channel you can play with in the
  terminal.
- No website or dashboard.

## Try it

You need Node 26, pnpm, and Docker.

```bash
cp .env.example .env
pnpm install
pnpm db:up          # start the database
pnpm db:migrate     # set up the tables
pnpm sim:tickets    # watch a ticket go from reported to done
pnpm sim            # chat yourself: "maria: we're out of markers", ":help" for commands
pnpm test           # run all the tests
```

## TODO

- [ ] Make it in Flask, because it's easy and readable.

For the full design and technical details, see `CLAUDE.md`.
