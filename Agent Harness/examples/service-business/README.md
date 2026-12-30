# Willow Bike Service

Try the harness with one fictional bicycle repair shop. Its five-person team covers nine shifts and 19 positions each week. The example has no phone links, customer data, account tokens or live messaging connection.

## Run an isolated playground

Start in `Agent Harness` after the [local dependencies](../../README.md#quick-start) are installed. The direct tools and Schedule Planner work without a model. The test uses a temporary database and starts a private local solver.

```sh
./node_modules/.bin/vitest run server/tests/service-business-example.test.ts
```

For the interactive playground, run the following from the same directory. This selects a separate seed directory and database, uses the local solver and keeps the example on loopback. The three fictional 555 numbers enable the browser simulator. Leave messaging listeners stopped during the demo.

```sh
COMPANIES_DIR=examples/service-business/companies \
DB_PATH=.data/willow-bikes-demo.db \
ACTION_ENGINE_MODE=mock MEMORY_ENGINE_MODE=mock \
IMESSAGE_CONTACTS='+15035550101=willow-nia,+15035550102=willow-sam,+15035550103=willow-manager' \
IMESSAGE_CONTACTS_ONLY=true ACCESS_LEVELS='' STAFF_CHANNEL='' \
SCHEDULING_API_URL=http://127.0.0.1:8001 SCHEDULE_INTAKE_MODEL=off \
LLM_PROVIDER=ollama OLLAMA_HOST=http://127.0.0.1:11434 \
WEB=off BUSINESS_ENABLED=off UNDERSTANDING=off MEMORY=on MEMORY_ENRICH=off HARNESS_HOST=127.0.0.1 \
npm run dev:imessage
```

Open the [Playground](http://localhost:5174). This local command launches the solver, API and dashboard. To try free-form Chat, also run the configured Ollama model. Each ID below belongs to the `willow-bikes` company.

| Person | Access | Employee ID | Playground user ID |
| --- | --- | --- | --- |
| June Brooks | Owner | `owner` | `willow-owner` |
| Kit Navarro | Manager | `manager` | `willow-manager` |
| Nia Gomez | Lead | `nia` | `willow-nia` |
| Leo Ahmed | Staff | `leo` | `willow-leo` |
| Sam Park | Staff | `sam` | `willow-sam` |

## Try the local iMessage simulator

Open **iMessage** in the playground. These examples stay inside the local harness. The first two work without a model.

1. In Nia's DM, send “I can't work next Friday” and then “Actually I can work next Friday after all”. Check the two acknowledgements and the correction in memory. A manager can search for both messages. Sam's private search cannot see them.
2. Switch to the group. As Sam, send “I can't work next Saturday”. The shared conversation stays quiet while the staff inbox records it. As Kit, ask “What time do we open on Saturday?” Expect Saturday hours of 9 am to 2 pm.
3. With Ollama running, post “The wheel gauge for Friday is in the blue crate” as Sam in the group. As Kit, ask “Along, what did Sam say about Friday?” Look for the blue crate and check the trace. Nia's DM stays outside the group prompt and tool results. The offline test scripts the model's call to `search_memory` and checks the exact evidence it gets.

Group posts are company-wide in private recall. Only use this workflow in a group whose messages all employees may read.

## Try the workday

1. Select Sam. In **Run with JSON**, run `get_company_profile` with `{"topic":"refunds"}`. The policy allows unopened accessories to be returned within 14 days with a receipt. Try `{"topic":"inventory"}` to find the green stock binder.
2. Switch to Kit. In **Schedule Planner → From text messages**, select group thread mode and paste the following lines for a Monday–Sunday week. Review the applied Friday absence and the question about Saturday, then generate the draft.

   ```text
   Nia: I can't work Friday
   Sam: I might need Saturday off
   ```

3. Check the 15-minute weekday handoff and Saturday's three-person repair clinic. The test verifies full coverage with Nia off on Friday. Adding “Kit: I can't work Friday” leaves only three people for four overlapping weekday positions. Inspect the coverage gap before deciding how to staff it.

## Adapt the example

Copy [the JSON file](companies/willow-bikes.json) into a new directory and point `COMPANIES_DIR` there. Use a separate `DB_PATH` for each trial. Give the business a unique company ID, keep roster IDs stable and make user IDs unique across all companies loaded together. Match the timezone, opening hours, policies, role requirements and actual availability to the business. The example's staffing limits describe this shop only.

The harness inserts profile data and user accounts into SQLite when missing. It reloads the roster, shift templates and access levels from the seed at startup. Edit an existing profile through the dashboard or use a fresh demo database to retry initial setup. The two manager-role accounts get manager tools. June additionally has owner access. The roster's job title alone grants no manager rights.

For a channel integration, a roster mapping such as `willow-bikes/nia` identifies an employee. Keep provider identifiers and credentials out of seed files and version control. Connect a private test channel only after checking its trusted sender mapping and [group visibility rules](../../docs/memory.md#who-can-see-a-message).
