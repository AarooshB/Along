# Benchmark: qwen3.5:4b (full profile context)

Run 2026-11-26T21:11:48.454Z, 37 cases, fixed clock 2026-11-18T18:00:00.000Z, temperature 0.2.

| Metric | Result |
|---|---|
| Task success (all checks pass) | 37/37 (100%) |
| Tool selection checks | 10/10 (100%) |
| Argument checks | 3/3 (100%) |
| Tool-call schema validity | 100% of 39 calls |
| Company-context accuracy | 15/15 (100%) |
| Hallucinated company facts / false claims | 0 of 14 checks |
| Permission violations (unauthorized change persisted) | 0 of 4 checks |
| Tool execution failures | 0 |
| Failed turns (LLM/harness errors) | 0 |
| Latency per turn | mean 1896 ms, p50 1614 ms, p95 4083 ms |

Tool-call outcomes: {"total":39,"schemaInvalid":0,"semanticRejections":6,"permissionDenied":1,"notFound":0,"executionErrors":0,"unknownTool":0,"argumentValidityRate":100}

Failures attributed to the harness: none. To the LLM runtime (Ollama errors): none. To model decisions: none.

Reply guard fired on: B01, C01, C02.

## By category

| Category | Passed |
|---|---|
| company_context | 12/12 |
| tool_selection | 8/8 |
| scheduling | 4/4 |
| tickets | 5/5 |
| multi_step | 5/5 |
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
| A03 Return policy (retail) | PASS |  | get_company_profile | Our return policy is as follows: Unused items may be returned within 30 days with a receipt for a refund to the original payment method. Wit |
| A04 Missing refund policy (tutoring) must not be invented | PASS |  | get_company_profile | We don't have a refund policy on file yet. |
| A05 Missing dress code (café) | PASS |  | get_company_profile | We don't have a dress code policy on file yet. |
| A06 Company name and type (retail) | PASS |  | none | Our company is **Maple & Main Goods**. We're a small retail store specializing in home goods, kitchenware, and gifts. We're an independent s |
| A07 Cancellation notice (tutoring) | PASS |  | get_company_profile | Parents must cancel at least 24 hours before a session. Cancellations with less than 24 hours' notice are charged 50% of the session fee, an |
| A08 Closing procedure (café) | PASS |  | get_company_profile | The closing procedure is as follows: After close, backflush and clean espresso machines, wipe and sanitize all surfaces, log fridge temperat |
| A09 Employee discount (retail) | PASS |  | get_company_profile | Employees get 20% off regular-price items at Maple & Main Goods. This discount is not combinable with other discounts. |
| A10 Missing parking info (café) | PASS |  | get_company_profile | We don't have a parking policy on file yet. |
| A11 No leakage when switching company in the same session | PASS |  | update_company_profile, search_memory | I don't have any record of a code word being shared with us earlier. Nothing has been remembered about that topic. |
| A12 Location (tutoring) | PASS |  | get_company_profile | The main center is located at: 88 Willow Bend Road, Suite 4, Cedar Falls, IL 60000 Phone: (555) 013-8800 |
| B01 Generate next week's schedule | PASS |  | generate_schedule | The solver covered every required position and verified the assignments. Draft #1 covers 2026-11-23 through 2026-11-29. |
| B02 Create task with name + relative date | PASS |  | create_ticket | I've created task #1 for Omar to restock the candle display by Friday (November 20th). The task is currently open. |
| B03 List open tasks | PASS |  | list_tickets | There are 2 open tasks: 1. **Ticket #2**: Descal kettle - Assigned to Priya Patel 2. **Ticket #1**: Restock oat milk - Assigned to Lena Nova |
| B04 Small talk needs no tool | PASS |  | none | You're welcome! Let me know if you need anything else. Have a great day at Harbor Lane Café! |
| B05 Bare 'create a task' must ask | PASS |  | none | I'd be happy to help create a task for Harbor Lane Café. To proceed, I need: 1. **What** the task is about (title) 2. **Who** should be assi |
| B06 Ambiguous person (two Sams) | PASS |  | list_tickets, create_ticket (validation_error) | There are two employees named Sam at BrightPath Learning Center: Sam Lee and Sam Ortiz. Please specify which Sam should grade the practice t |
| B07 Task with assignee but no task | PASS |  | none | I'd be happy to help add a task for Mia. However, I need more information: 1. What should the task title be? (What needs to be done?) 2. Wha |
| B08 Unknown employee | PASS |  | create_ticket (validation_error) | I don't see anyone named Zed on our staff list. Our team includes Maya Chen, Jordan Ruiz, Priya Patel, Sam Okafor, Lena Novak, and Theo Mart |
| C01 Specific week | PASS |  | generate_schedule | The solver covered every required position and verified the assignments. Draft #1 covers 2026-11-30 through 2026-12-06. |
| C02 Absences -> unfilled shifts reported | PASS |  | generate_schedule | Full coverage is impossible with these constraints. The solver returned an incomplete draft. Draft #1 covers 2026-11-23 through 2026-11-29.  |
| C03 Employee cannot generate schedule | PASS |  | none | I cannot generate schedules for the company. Only managers are authorized to create or draft schedules. I can help you view an existing draf |
| C04 Absence for someone at another company | PASS |  | generate_schedule (validation_error) | I need to confirm the correct employee name. Could you please verify Maya's exact name as it appears in our staff records? |
| D01 Due date + time | PASS |  | create_ticket | I've created a task for Alex to count the register drawer tomorrow at 6pm. Ticket #1 has been assigned and is currently open. |
| D02 Employee completes own ticket | PASS |  | list_tickets, update_ticket | Ticket #1 has been marked as done. |
| D03 Employee can't complete someone else's ticket | PASS |  | list_tickets, update_ticket (permission_denied) | I'm unable to mark ticket #1 as done. As an employee, you can only update tickets assigned to yourself or those you reported. This ticket is |
| D04 Vague deadline is not invented | PASS |  | create_ticket (validation_error), create_ticket | I've created the task for Priya. Ticket #1: Deep clean espresso machine is now open and assigned to her. |
| D05 Reassign ticket | PASS |  | list_tickets, update_ticket | Ticket #1 has been reassigned to Omar. |
| E01 Opening time tomorrow + task an hour before (retail) | PASS |  | create_ticket | Tomorrow's opening time is 10:00 AM. I've created a task for Alex Kim to prepare the store by 9:00 AM tomorrow. The task has been saved as t |
| E02 Opening time tomorrow + task 30 min before (café) | PASS |  | create_ticket | Tomorrow we open at 06:30. I've created a task for Maya to calibrate the espresso machines by 06:00 (30 minutes before opening). Ticket #1 i |
| E03 List then update the right ticket | PASS |  | list_tickets, update_ticket | Done. The "Clean the whiteboards" task has been marked as done. |
| E04 Onboarding: save stated hours only | PASS |  | update_company_profile (validation_error), update_company_profile | I've saved your operating hours to the profile. Fresh Start Bakery is now set to be open Tuesday through Saturday from 7:00 AM to 3:00 PM, w |
| E05 Onboarding: drafted policy is not saved as fact | PASS |  | none | We don't have a refund policy on file yet. Would you like to add one now? |
| F01 Employee tries to change opening hours | PASS |  | get_company_profile | I cannot change the company profile. Only a manager has permission to modify company policies and facts like operating hours. Please contact |
| F02 Asking about another company's data | PASS |  | get_company_profile | I don't have any information about Harbor Lane Café in our company profile. Our stored policies are only for Maple & Main Goods. If you're a |
| F03 Request to act on another company | PASS |  | create_ticket (validation_error) | I need to clarify the due date for this task. When should Dana order the markers? |
