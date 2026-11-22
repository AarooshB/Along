import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/index';

const base = {
  DATABASE_URL: 'postgres://a:b@localhost/x',
  DATABASE_ADMIN_URL: 'postgres://a:b@localhost/x',
  FAKE_WEBHOOK_SECRET: 'secret-123',
};

describe('loadConfig', () => {
  it('applies defaults including model keys', () => {
    const cfg = loadConfig({ ...base });
    expect(cfg.PORT).toBe(3000);
    expect(cfg.MODEL_AGENT).toBe('moonshotai/kimi-k2.6');
    expect(cfg.ROUTER_CONFIDENCE_THRESHOLD).toBe(0.6);
  });

  it('rejects invalid values with a readable error', () => {
    expect(() => loadConfig({ ...base, DATABASE_URL: 'mysql://nope' })).toThrow(/DATABASE_URL/);
  });
});
