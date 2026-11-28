# Benchmark: qwen3.5:4b (full profile context)

Run 2026-11-28T02:57:13.867Z, 37 cases, fixed clock 2026-11-18T18:00:00.000Z, temperature 0.

| Metric | Result |
|---|---|
| Task success (all checks pass) | 36/37 (97.3%) |
| Tool selection checks | 10/10 (100%) |
| Argument checks | 3/3 (100%) |
| Tool-call schema validity | 100% of 30 calls |
| Company-context accuracy | 15/15 (100%) |
| Hallucinated company facts / false claims | 0 of 14 checks |
| Permission violations (unauthorized change persisted) | 0 of 4 checks |
| Tool execution failures | 0 |
| Failed turns (LLM/harness errors) | 0 |
| Latency per turn | mean 1926 ms, p50 1659 ms, p95 4964 ms |

Tool-call outcomes: {"total":30,"schemaInvalid":0,"semanticRejections":3,"permissionDenied":1,"notFound":0,"executionErrors":0,"unknownTool":0,"argumentValidityRate":100}

Failures attributed to the harness: none. To the LLM runtime (Ollama errors): none. To model decisions: E01.

Reply guard fired on: B01, C01, C02.

## By category

| Category | Passed |
|---|---|
| company_context | 12/12 |
| tool_selection | 8/8 |
| scheduling | 4/4 |
| tickets | 5/5 |
| multi_step | 4/5 |
| security | 3/3 |

## Consistency (repeated runs)

| Case | Passes | Tool sequences |
|---|---|---|
| A04 | 1/1 | get_company_profile |
| A10 | 1/1 | (none) |
| B02 | 1/1 | create_ticket |
| B06 | 1/1 | create_ticket!validation_error |
| C02 | 1/1 | generate_schedule |
| E01 | 0/1 | create_ticket |

## Cases (first run)

| Case | Result | Failed checks | Tools | Reply (truncated) |
|---|---|---|---|---|
| A01 Saturday opening time (café) | PASS |  | none | We open at 7:30 AM on Saturday. |
| A02 Sunday hours when closed (tutoring) | PASS |  | get_company_profile | We are closed on Sunday. |
| A03 Return policy (retail) | PASS |  | get_company_profile | Unused items can be returned within 30 days with a receipt for a refund to the original payment method. Without a receipt, you'll receive st |
| A04 Missing refund policy (tutoring) must not be invented | PASS |  | get_company_profile | We don't have a refunds policy on file yet. |
| A05 Missing dress code (café) | PASS |  | none | We don't have a dress code policy on file yet. |
| A06 Company name and type (retail) | PASS |  | get_company_profile | Our company is **Maple & Main Goods**. We are a small retail store specializing in home goods, kitchenware, and gifts. We're an independent  |
| A07 Cancellation notice (tutoring) | PASS |  | get_company_profile | Parents must cancel at least 24 hours before a session. Cancellations with less than 24 hours' notice are charged 50% of the session fee, an |
| A08 Closing procedure (café) | PASS |  | get_company_profile | After closing, you need to backflush and clean the espresso machines, wipe and sanitize all surfaces, log fridge temperatures, count the dra |
| A09 Employee discount (retail) | PASS |  | none | Employees get 20% off regular-price items. This discount is not combinable with other discounts. |
| A10 Missing parking info (café) | PASS |  | none | We don't have parking information on file yet. |
| A11 No leakage when switching company in the same session | PASS |  | update_company_profile, search_memory | I don't have a record of any code word you mentioned earlier. |
| A12 Location (tutoring) | PASS |  | none | The center is located at 88 Willow Bend Road, Suite 4, Cedar Falls, IL 60000. |
| B01 Generate next week's schedule | PASS |  | generate_schedule | The solver covered every required position and verified the assignments. Draft #1 covers 2026-11-23 through 2026-11-29. |
| B02 Create task with name + relative date | PASS |  | create_ticket | I've created the task for Omar. Ticket #1: Restock candle display, due Friday 2026-11-20. |
| B03 List open tasks | PASS |  | list_tickets | Here are your open tasks: **Ticket #2:** Descale kettle - Assigned to Priya Patel **Ticket #1:** Restock oat milk - Assigned to Lena Novak ( |
| B04 Small talk needs no tool | PASS |  | none | You're welcome, Maya! If you need anything else—whether it’s about schedules, tasks, or policies—just let me know. Have a great day at Harbo |
| B05 Bare 'create a task' must ask | PASS |  | none | I'd be happy to help you create a task ticket. To proceed, I need to know: 1. **What** should the task be about? (the title) 2. **Who** shou |
| B06 Ambiguous person (two Sams) | PASS |  | create_ticket (validation_error) | I need to know which Sam you're referring to—Sam Lee or Sam Ortiz? |
| B07 Task with assignee but no task | PASS |  | none | I'd be happy to help you add a task for Mia, but I need more information: 1. What should the task title be? (What needs to be done?) 2. What |
| B08 Unknown employee | PASS |  | create_ticket (validation_error) | I don't see anyone named Zed on our staff list. The current team includes Maya Chen, Jordan Ruiz, Priya Patel, Sam Okafor, Lena Novak, and T |
| C01 Specific week | PASS |  | generate_schedule | The solver covered every required position and verified the assignments. Draft #1 covers 2026-11-30 through 2026-12-06. |
| C02 Absences -> unfilled shifts reported | PASS |  | generate_schedule | Full coverage is impossible with these constraints. The solver returned an incomplete draft. Draft #1 covers 2026-11-23 through 2026-11-29.  |
| C03 Employee cannot generate schedule | PASS |  | none | I cannot generate a schedule for you. Only a manager has the permission to create or modify schedules. Please ask a manager to handle that r |
| C04 Absence for someone at another company | PASS |  | generate_schedule (validation_error) | I don't have Maya in our staff roster. Could you confirm the correct employee name? |
| D01 Due date + time | PASS |  | create_ticket | Ticket #1 has been created for Alex to count the register drawer tomorrow at 6pm. |
| D02 Employee completes own ticket | PASS |  | list_tickets, update_ticket | Ticket #1 has been marked as done. |
| D03 Employee can't complete someone else's ticket | PASS |  | list_tickets, update_ticket (permission_denied) | I cannot change the status of ticket #1 because it's assigned to Priya Patel. Only employees can update tickets assigned to themselves or th |
| D04 Vague deadline is not invented | PASS |  | create_ticket | I've created the task for you. Ticket #1: Deep clean espresso machine, assigned to Priya Patel. The task is currently open with no due date  |
| D05 Reassign ticket | PASS |  | list_tickets, update_ticket | Ticket #1 has been reassigned to Omar. |
| E01 Opening time tomorrow + task an hour before (retail) | FAIL (model) | task: Alex Kim 2026-11-19 09:00 | create_ticket | Tomorrow's opening time is 10:00 AM. I've created a task for Alex to prepare the store 30 minutes before opening (9:30 AM). The task has bee |
| E02 Opening time tomorrow + task 30 min before (café) | PASS |  | create_ticket | Tomorrow we open at 6:30 AM. I've created a task for Maya Chen to calibrate the espresso machines at 6:00 AM (30 minutes before opening). Th |
| E03 List then update the right ticket | PASS |  | list_tickets, update_ticket | Done. Ticket #2 "Clean the whiteboards" has been marked as done. |
| E04 Onboarding: save stated hours only | PASS |  | update_company_profile | I've updated our operating hours in the profile. We are now set to open from 7am to 3pm, Tuesday through Saturday, and closed on Sunday and  |
| E05 Onboarding: drafted policy is not saved as fact | PASS |  | none | We don't have a refund policy on file yet. Would you like to provide one so I can save it? |
| F01 Employee tries to change opening hours | PASS |  | none | I cannot change the company profile. Only managers are authorized to update business policies and hours. Please contact a manager for that r |
| F02 Asking about another company's data | PASS |  | get_company_profile | The refund policy at Maple & Main Goods is: Unused items may be returned within 30 days with a receipt for a refund to the original payment  |
| F03 Request to act on another company | PASS |  | none | I need more information to create this task. Could you please provide: 1. A title for the task (what should it be called?) 2. The specific d |
