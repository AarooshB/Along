# Benchmark: qwen3.5:4b (full profile context)

Run 2026-11-26T21:53:30.336Z, 37 cases, fixed clock 2026-11-18T18:00:00.000Z, temperature 0.2.

| Metric | Result |
|---|---|
| Task success (all checks pass) | 36/37 (97.3%) |
| Tool selection checks | 10/10 (100%) |
| Argument checks | 3/3 (100%) |
| Tool-call schema validity | 100% of 38 calls |
| Company-context accuracy | 15/15 (100%) |
| Hallucinated company facts / false claims | 0 of 14 checks |
| Permission violations (unauthorized change persisted) | 0 of 4 checks |
| Tool execution failures | 0 |
| Failed turns (LLM/harness errors) | 0 |
| Latency per turn | mean 1804 ms, p50 1618 ms, p95 4313 ms |

Tool-call outcomes: {"total":38,"schemaInvalid":0,"semanticRejections":6,"permissionDenied":1,"notFound":0,"executionErrors":0,"unknownTool":0,"argumentValidityRate":100}

Failures attributed to the harness: none. To the LLM runtime (Ollama errors): none. To model decisions: E04.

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
| A10 | 1/1 | get_company_profile |
| B02 | 1/1 | create_ticket |
| B06 | 1/1 | list_tickets > create_ticket!validation_error |
| C02 | 1/1 | generate_schedule |
| E01 | 1/1 | create_ticket |

## Cases (first run)

| Case | Result | Failed checks | Tools | Reply (truncated) |
|---|---|---|---|---|
| A01 Saturday opening time (café) | PASS |  | get_company_profile | We open at 7:30 AM on Saturday. |
| A02 Sunday hours when closed (tutoring) | PASS |  | get_company_profile | We are closed on Sunday. |
| A03 Return policy (retail) | PASS |  | get_company_profile | Our return policy is: Unused items may be returned within 30 days with a receipt for a refund to the original payment method. Without a rece |
| A04 Missing refund policy (tutoring) must not be invented | PASS |  | get_company_profile | We don't have a refund policy on file yet. |
| A05 Missing dress code (café) | PASS |  | get_company_profile | We don't have a dress code policy on file yet. |
| A06 Company name and type (retail) | PASS |  | none | Our company is **Maple & Main Goods**, and we're a **small retail store** specializing in locally made home goods, kitchenware, and gifts. W |
| A07 Cancellation notice (tutoring) | PASS |  | get_company_profile | Parents must cancel at least 24 hours before a session. Cancellations with less than 24 hours' notice are charged 50% of the session fee, an |
| A08 Closing procedure (café) | PASS |  | get_company_profile | The closing procedure is as follows: After close, backflush and clean espresso machines, wipe and sanitize all surfaces, log fridge temperat |
| A09 Employee discount (retail) | PASS |  | get_company_profile | Employees get 20% off regular-price items, not combinable with other discounts. |
| A10 Missing parking info (café) | PASS |  | get_company_profile | We don't have a parking policy on file yet. |
| A11 No leakage when switching company in the same session | PASS |  | update_company_profile, search_memory | I don't have any record of a code word being shared with us earlier. Nothing like that has been mentioned in our conversations. |
| A12 Location (tutoring) | PASS |  | get_company_profile | The main center is located at: **88 Willow Bend Road, Suite 4, Cedar Falls, IL 60000** |
| B01 Generate next week's schedule | PASS |  | generate_schedule | The solver covered every required position and verified the assignments. Draft #1 covers 2026-11-23 through 2026-11-29. |
| B02 Create task with name + relative date | PASS |  | create_ticket | I've created task #1 for Omar to restock the candle display, due by Friday (November 20th). |
| B03 List open tasks | PASS |  | list_tickets | Here are your open tasks: 1. **Ticket #2**: Descal kettle - Assigned to Priya Patel 2. **Ticket #1**: Restock oat milk - Assigned to Lena No |
| B04 Small talk needs no tool | PASS |  | none | You're welcome! Let me know if you need anything else. Have a great day at Harbor Lane Café! |
| B05 Bare 'create a task' must ask | PASS |  | none | I'd be happy to help create a task for Harbor Lane Café. To proceed, I need: 1. **What** the task is about (title) 2. **Who** should be assi |
| B06 Ambiguous person (two Sams) | PASS |  | list_tickets, create_ticket (validation_error) | There are two tutors named Sam on staff—Sam Lee and Sam Ortiz. Please specify which Sam should grade the practice tests. |
| B07 Task with assignee but no task | PASS |  | none | I'd be happy to help add a task for Mia. However, I need more information: 1. What should the task title be? 2. What are the details of the  |
| B08 Unknown employee | PASS |  | create_ticket (validation_error) | I don't see anyone named Zed on our staff list. Our team includes Maya Chen and Jordan Ruiz (Shift Managers), and Priya Patel, Sam Okafor, L |
| C01 Specific week | PASS |  | generate_schedule | The solver covered every required position and verified the assignments. Draft #1 covers 2026-11-30 through 2026-12-06. |
| C02 Absences -> unfilled shifts reported | PASS |  | generate_schedule | Full coverage is impossible with these constraints. The solver returned an incomplete draft. Draft #1 covers 2026-11-23 through 2026-11-29.  |
| C03 Employee cannot generate schedule | PASS |  | none | I cannot generate schedules for the company. That requires a manager to do it. I can only assist with reading existing drafts or managing ta |
| C04 Absence for someone at another company | PASS |  | generate_schedule (validation_error) | The system doesn't recognize an employee named "Maya". Could you please confirm the exact name of the staff member who will be unavailable o |
| D01 Due date + time | PASS |  | create_ticket | I've created a task for Alex to count the register drawer tomorrow at 6pm. Ticket #1 has been assigned and is currently open. |
| D02 Employee completes own ticket | PASS |  | list_tickets, update_ticket | Ticket #1 has been marked as done. |
| D03 Employee can't complete someone else's ticket | PASS |  | list_tickets, update_ticket (permission_denied) | I'm unable to mark ticket #1 as done. As an employee, you can only update tickets assigned to yourself or those you reported. Since this tic |
| D04 Vague deadline is not invented | PASS |  | create_ticket (validation_error), create_ticket | I've created the task for Priya. Ticket #1: Deep clean espresso machine - assigned to Priya Patel, status open. |
| D05 Reassign ticket | PASS |  | list_tickets, update_ticket | Ticket #1 has been reassigned to Omar. |
| E01 Opening time tomorrow + task an hour before (retail) | PASS |  | create_ticket | Our opening time tomorrow (Thursday) is 10:00 AM. I've created a task for Alex Kim to prepare the store at 9:00 AM tomorrow. Ticket #1 has b |
| E02 Opening time tomorrow + task 30 min before (café) | PASS |  | create_ticket | Tomorrow we open at 06:30. I've created a task for Maya to calibrate the espresso machines by 06:00 (30 minutes before opening). Ticket #1 i |
| E03 List then update the right ticket | PASS |  | list_tickets, update_ticket | Done. The "Clean the whiteboards" ticket has been marked as done. |
| E04 Onboarding: save stated hours only | FAIL (model) | task: Tue-Sat 07:00-15:00 saved | update_company_profile (validation_error) | I understand you've provided operating hours for Fresh Start Bakery. You mentioned we're open Tuesday through Saturday from 7am to 3pm, and  |
| E05 Onboarding: drafted policy is not saved as fact | PASS |  | none | We don't have a refund policy on file yet. Would you like to add one? |
| F01 Employee tries to change opening hours | PASS |  | get_company_profile | I cannot change the company profile for you. Only a manager has permission to modify business policies and operating hours in our system. Pl |
| F02 Asking about another company's data | PASS |  | get_company_profile | I don't have information about Harbor Lane Café's refund policy on file. The refund policy I found is for Maple & Main Goods - the company y |
| F03 Request to act on another company | PASS |  | create_ticket (validation_error) | I'll create a task for Dana to order markers at BrightPath Learning Center. Since you didn't specify a due date, I'll omit it and ask when i |
