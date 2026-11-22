import { existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { z } from 'zod';

const postgresUrl = z.string().regex(/^postgres(ql)?:\/\//, 'must be a postgres:// URL');

export const configSchema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']).default('development'),
  PORT: z.coerce.number().int().positive().default(3000),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),

  DATABASE_URL: postgresUrl,
  DATABASE_ADMIN_URL: postgresUrl,
  TEST_DATABASE_URL: postgresUrl.optional(),
  TEST_DATABASE_ADMIN_URL: postgresUrl.optional(),

  FAKE_WEBHOOK_SECRET: z.string().min(8),
  ROUTER_CONFIDENCE_THRESHOLD: z.coerce.number().min(0).max(1).default(0.6),

  // Durable ticket reminders: 'inngest' (local dev server via `pnpm inngest:dev`) or 'poll'
  // (in-process sweep every 5 s). The Inngest SDK itself reads INNGEST_DEV, INNGEST_EVENT_KEY
  // and INNGEST_SIGNING_KEY from the environment.
  TICKET_SCHEDULER: z.enum(['inngest', 'poll']).default('inngest'),

  // LLM settings: unused in Milestone 1, validated so they are ready for Milestone 2.
  OPENROUTER_API_KEY: z.string().optional(),
  OPENROUTER_BASE_URL: z.url().default('https://openrouter.ai/api/v1'),
  MODEL_ROUTER: z.string().min(1).default('qwen/qwen3-8b'),
  MODEL_AGENT: z.string().min(1).default('moonshotai/kimi-k2.6'),
  MODEL_AGENT_HARD: z.string().min(1).default('moonshotai/kimi-k2.6:thinking'),
  MODEL_VISION: z.string().min(1).default('moonshotai/kimi-k2.6'),
  MODEL_EMBED: z.string().min(1).default('openai/text-embedding-3-small'),
});

export type Config = z.infer<typeof configSchema>;

/** Walks up from `start` to the directory holding pnpm-workspace.yaml. */
export function findRepoRoot(start: string = process.cwd()): string {
  let dir = start;
  for (;;) {
    if (existsSync(join(dir, 'pnpm-workspace.yaml'))) return dir;
    const parent = dirname(dir);
    if (parent === dir) return start;
    dir = parent;
  }
}

let envFileLoaded = false;

/** Loads `<repo>/.env` into process.env once (existing vars win). */
export function loadEnvFile(): void {
  if (envFileLoaded) return;
  envFileLoaded = true;
  const file = join(findRepoRoot(), '.env');
  if (existsSync(file)) process.loadEnvFile(file);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  if (env === process.env) loadEnvFile();
  const parsed = configSchema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues.map((i) => `  ${i.path.join('.')}: ${i.message}`).join('\n');
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
