# WhatsApp channel (GREEN-API)

Same assistant, people, permissions, memory and tools as the [iMessage channel](imessage-channel.md). Only the listener and
the settings differ. One command starts it: `./launch.sh multi-channel whatsapp`. Go back to Photon with `./launch.sh haiku staff`.

GREEN-API links to WhatsApp as a companion device by QR code. It isn't Meta's official business API, so WhatsApp can
restrict the linked number. Use a number made for Along, and only message people who expect it.

## How it works

| Piece | File |
| --- | --- |
| GREEN-API calls, error kinds, token never logged | `Interaction Interface/src/greenApi.ts` |
| Polling, sender identity, sending, outbox loop | `Interaction Interface/src/whatsapp.ts` |
| Restart-safe inbox, `@lid` → phone, outbox receipts | `Interaction Interface/src/whatsappStore.ts` |
| Messages sent without being texted first | `server/src/channels/outbox.ts` |
| "remind me at 4 to …" | `server/src/reminders/` |

- **Receiving:** `ReceiveNotification` (20 s wait), store the text, then `DeleteNotification`. A crash in between answers the text after the
  restart. The same `idMessage` is answered once.
- **Who is texting:** `senderData.sender`, in groups too. `…@c.us` is the phone. `…@lid` is matched from a lookup of each tester at
  startup (`CheckWhatsapp`), the group's member list (`GetGroupData`), or `WHATSAPP_LIDS`. An unmatched id is ignored and logged.
- **Chats:** a private chat is `whatsapp:<phone>` whichever id WhatsApp uses; a group is `whatsapp:<id>@g.us`. Each has its own history.
- **Who can be texted:** only the numbers in `.along-env/whatsapp.env`. The demo data's made-up numbers are dropped at startup
  (`IMESSAGE_CONTACTS_ONLY`), and the listener refuses any other number as well.
- **Groups:** unchanged: quiet unless addressed ("Along, …"), or someone reports a problem or a finished task. Tagging Along's number counts as its name.
- **Retries:** a send is repeated only when it certainly didn't go out (rate limit, no connection). After a timeout it may have
  arrived, so it is not repeated.
- **Reminders:** one-time or repeating, for example `remind me every weekday at 9am to open up`. They need a time ("at 4", "in 20 minutes", "tomorrow"); "remind me to call the bank" is still a task.
  "my reminders" and "cancel reminder 3" work. Alone, a lead or manager can remind the whole team; "remind us" in a group posts there.
  They go out only while Along is running. A late one says when it was meant for.

## Setup

1. Sign up at https://console.green-api.com and create an instance. The free Developer plan allows 3 chats a month, counting
   people and groups, so testing 3 people plus groups needs the Business plan.
2. In WhatsApp on **Along's own phone number** (not a tester's): Linked devices → Link a device → scan the instance's QR code.
3. Fill in `.along-env/whatsapp.env`: apiUrl, idInstance, apiTokenInstance, and the three phone numbers.
4. `./launch.sh multi-channel whatsapp`. The listener turns on incoming notifications if they are off (up to 5 minutes to apply).

## Live test checklist

Alex is the manager, Maya and Jordan are employees.

**Who is who**
- [ ] Each person texts `hey` → greeted by their own name.
- [ ] A phone that isn't listed texts `hey` → no answer.

**Texting first**
- [ ] Alex: `tell maya the van is here` → Maya gets it right away.
- [ ] Alex: `remind me in 2 minutes to stretch` → arrives with nobody texting.
- [ ] Alex: `remind maya in 2 minutes to bring the keys` → Maya gets "Reminder from Alex".
- [ ] Maya: `can i get friday off` → Alex is asked; Alex: `yes` → Maya is told.

**Groups** (make two groups, each with Along's number)
- [ ] Maya: `lol nice` → silence.
- [ ] Maya: `Along, when are we open saturday` → answered in the group.
- [ ] Jordan: `Along, whats on my list` → Jordan's tasks, not Maya's.
- [ ] Jordan: `Along, remind us in 2 minutes to take a photo` → posted in that group only.

**Permissions**
- [ ] Maya: `make next week's schedule` → refused. Alex: same text → a draft.
- [ ] Maya: `tell everyone we're closed` → refused.
- [ ] Alex: `have jordan restock the paper by thursday` → Jordan is told right away.

**Restart**
- [ ] Alex: `remind me in 5 minutes to call`, then `./launch.sh multi-channel whatsapp` again → it still arrives.

## Known limits

- Text only: voice notes, photos and captions are ignored, as on iMessage.
- Set a timed reminder explicitly for a task that needs one.
