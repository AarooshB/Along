# Staff appointments

Text the assistant privately from a registered staff account. Each company has one shared appointment book with room for one confirmed appointment at a time. A confirmation reserves time **only in this book**. Staff still check opening hours, employee coverage, equipment and any external calendar. The assistant never contacts customers through this feature.

## A typical request

1. A staff member sends `book Nina Patel for a haircut tomorrow at 3pm for 45 minutes`. They get a request number and the exact local date and time. The slot remains available.
2. A manager checks `pending bookings`, reads `booking #12` and sends `confirm booking #12`. Substitute the ID the assistant returned. Confirmations check for overlaps again. The manager can also use `book …` to reserve immediately or `request a booking for Nina Patel for a haircut tomorrow at 3pm for 45 minutes` to leave it pending.
3. Along queues a private alert for the first reachable manager when an employee files a request. It alerts the requester after a manager confirms, moves or cancels it. Alerts contain only the record number, status and lookup command. Changes and alerts are saved together. There are no customer messages.
4. Check `booking #12` for its current status and use `my work inbox` for an overview during handoffs. The inbox shows booking IDs and times alongside tasks and questions. Managers see requests they can still review. Staff see their own requests. Along drops queued review alerts when the request is resolved or its start time has passed. A queued alert is not proof of receipt. Notifications respect messaging permissions and Telegram DM availability. On a reply-only line they arrive with the recipient’s next private text.

For an inquiry awaiting a customer response, create a separate internal follow-up task with the request ID, assignee and due date. Keep names and contact details out of shared tasks. A manager can review the booking and draft a response using the [business email tools](business-integrations.md) where enabled. Check the recipient and obtain approval before any external send. The default mailbox is a local mock.

## Commands

| Send one command per text | Result |
| --- | --- |
| `booking help` | Show command examples. |
| `book Nina Patel for a haircut on 2027-04-11 at 15:00 for 45m` | Create a staff request or a manager reservation. Use a short customer name or reference and a service description. |
| `bookings today` or `list appointments for Friday` | Show entries touching that local day, including overnight appointments. |
| `upcoming bookings` or `pending bookings` | Show current and future entries or only open requests. Lists show eight entries at a time. Append `page 2` for the next eight. |
| `booking #12` | Show one record, including its status after cancellation. |
| `confirm booking #12` | A manager reserves a pending request if the slot is free. |
| `move booking #12 to Friday at 4pm` | Preview a move. The duration and status carry over. Append `for 1h 30m` to change the duration. |
| `cancel booking #12` | Preview cancellation of a request or reservation. |
| `CONFIRM CHANGE 1A2B3C4D` | Apply the preview using the actual single-use code from the assistant. |

Only managers can confirm, move or cancel. A change requires the same manager and private chat within ten minutes. A newer preview for that appointment in the same chat supersedes the previous code. Codes expire if the booking or company time zone changes. A move never releases the original time until the new slot passes the final conflict check. Leave a preview unanswered to let it expire.

Employees and leads see their own requests and the times of other confirmed bookings marked `Busy`. Managers can see all entries for their company. In a group, recognized commands cannot create, list or alter records. Keep customer information out of group messages themselves.

## Dates and availability

- The company time zone applies. Use `today`, `tomorrow`, a weekday, `YYYY-MM-DD`, `Apr 11, 2027` or US `M/D/YYYY`. A bare weekday means its next occurrence after today. `next Friday` means Friday of the next Monday–Sunday week. A month and day without a year use the next occurrence on or after today.
- Enter `3pm`, `3:15 pm`, `15:15`, `noon` or `midnight`. A duration is required for new bookings. Use 1–1440 whole minutes, including forms like `45 minutes`, `1h 30m` or `1.5 hours`. Durations count elapsed minutes. Starts must be in the future. A local time that clocks skip or repeat needs a different start time. [MDN explains these time zone transitions](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Global_Objects/Temporal/ZonedDateTime#ambiguity_and_gaps_from_local_time_to_utc_time).
- An appointment ending at 4pm allows another to begin at 4pm. This follows [the event end convention in RFC 5545](https://datatracker.ietf.org/doc/html/rfc5545#section-3.6.1). Pending requests can overlap other requests. Only confirmed bookings occupy time.

## Integration and storage

`migrateBookings(db)` creates the appointment and preview tables during normal database setup. `new StaffBookings({ db, clock, timezoneOf })` takes a SQLite handle, a function returning a `Date` and an async company time zone resolver. Call `handle({ actor, text, chatType, messageKey, conversationId })` with a trusted channel identity, the provider-scoped message key and the chat ID. It resolves to `{ reply }` for a recognized command or `undefined` for the existing routes.

The staff gateway handles these commands before model calls and roster intake. It excludes booking exchanges from searchable memory. The original chat, local listener storage and short-lived channel replay receipts can still contain identifying information. The local appointment table retains names, services, times, original requester, latest editor and cancelled records. Protect the database and backups and use minimal customer identifiers.

Booking creation has a unique key per company and inbound message. The gateway replays exact retries. Mutations hold a [SQLite immediate transaction](https://www.sqlite.org/lang_transaction.html#deferred_immediate_and_exclusive_transactions) across availability checks and updates. Times are stored as UTC instants and displayed in the current company time zone. A time zone setting change preserves existing instants.

Run `npm test -- server/tests/staff-bookings.test.ts` from `Agent Harness` for the offline fixtures.

Keep employee IDs stable and never assign a departed employee's ID to a new hire. Access follows the roster record across login changes. Managers handle older records without a roster ID. Send booking commands separately from reminders and tasks. The parser can protect recognized commands but cannot recognize every mention of a customer in casual conversation.
