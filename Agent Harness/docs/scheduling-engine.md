# Scheduling engine

## Inputs and hard constraints

The engine models concrete, indivisible shifts. It expands recurring availability into local-time windows, merges adjacent windows, and requires an entire shift to fit. Approved time off and one-off absences block any overlapping shift. One-off availability limits narrow the allowed hours for each local day the shift touches.

The CP-SAT model has one assignment decision per qualified employee and shift-position category. It reserves the specified job-role and skill positions and the remaining general positions. A worker can occupy a single position on a shift, even when they qualify for several. Coverage is exact in the full model. A person can work several shifts subject to the following rules.

- Shift time cannot overlap. A minimum rest period is enforced in elapsed time between shift boundaries.
- Weekly caps use a company-local Monday boundary. A shift that crosses a week is charged to each week by its elapsed minutes there.
- An optional consecutive-day cap counts each local calendar day on which the worker worked, including both sides of an overnight shift.
- Every assignment references the supplied employee, shift and position. The independent validator checks these references, hard constraints and coverage without using CP-SAT variables.

Shift elapsed time is calculated on the UTC timeline using the company's IANA timezone. Shift endpoints that fall inside a repeated or skipped clock interval require an unambiguous time. Business opening hours travel with the request for context. Canonical shift templates can cover pre-opening and post-closing work. Policy text stays in the profile. The roster, explicitly configured constraints and shift requirements supply the staffing rules.

## Optimization

For a fully staffed schedule, CP-SAT minimizes a weighted sum. Set integer weights in the API request to change priorities or use zero to ignore a term.

| Component | Calculation | Default |
| --- | --- | ---: |
| Fairness | Sum of absolute differences from the mean weekly utilization. Utilization is `floor(100 × assigned minutes / cap minutes)` for each employee with an eligible shift in that week. | 4 |
| Preferred hours | Sum of the minutes below an eligible employee's preferred weekly minimum. | 2 |
| Shift preferences | Count of assignments that do not fit the employee's recorded preferred windows. | 25 |
| Undesired shifts | Count of assignments that overlap an employee's undesired windows. | 45 |
| Fragmentation | Count of assignments in excess of one per employee per worked local day. | 35 |

Components and the weighted score are included with an incumbent for the full model. A single solver worker, a fixed seed, and fixed search budgets support reproducibility. A full solution returned at the wall-clock limit can have a valid assignment with optimality still unproven.

If the full model proves infeasibility, a separate model permits open positions and maximizes the number of valid filled positions. Shift priority breaks coverage ties. Every employee restriction stays active. Diagnostic status distinguishes a proven maximum from the best partial solution found within the budget. See the [Google CP-SAT status reference](https://developers.google.com/optimization/cp/cp_solver).

## Draft ownership and retries

The standalone API is stateless. The local Action adapter saves verified complete and incomplete company drafts in SQLite `schedule_drafts`. Each row stores the company, period, timestamp, submitted restrictions, concrete problem snapshot, assignments and their validation. `validate_schedule` reuses that snapshot. Draft lookup and validation are scoped by company.

The SQLite migration preserves existing company-scoped drafts. Legacy entries remain readable. Revalidation requires a draft generated with an input snapshot. Synthetic previews, unresolved searches and failed solves do not create saved records.

A unique company/key index and an immediate transaction prevent duplicate drafts when concurrent attempts use the same idempotency key. A repeated key and request return the saved draft. A repeated key with different input returns a conflict. The harness also derives stable keys for redelivered chat messages. The engine creates drafts for review and has no publishing or notification workflow.

## Demo data

- **BrightPath Learning Center** in Chicago has afternoon and Saturday tutoring. Shifts require on-site administration and separate qualified math, literacy and test-prep positions.
- **Harbor Lane Café** in Los Angeles staffs morning and evening shifts with distinct manager and barista coverage. The roster includes preferences and approved time off. The demo policy includes 30 minutes of rest between shifts.
- **Maple & Main Goods** in New York has manager and floor staff coverage with larger weekend staffing requirements and part-time caps.

The solver boundary covers only the supplied planning horizon. When calculating rest and hours alongside shifts from another system, the calling Action Engine must account for existing work outside this problem. The service currently has no carried-in assignment or break-planning model.
