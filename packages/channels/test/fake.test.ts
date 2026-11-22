import { describe, expect, it } from 'vitest';
import { FakeAdapter, inboundMessageSchema, normalizePhone } from '../src/index';

const adapter = () => new FakeAdapter('test-secret-123');

describe('FakeAdapter', () => {
  it('verifies its own signatures and rejects tampered bodies', () => {
    const a = adapter();
    const wh = a.webhook({ from: '+13105550101', to: '+13105550100', text: 'hi' });
    expect(a.verifySignature(wh)).toBe(true);
    expect(a.verifySignature({ ...wh, body: wh.body.replace('hi', 'yo') })).toBe(false);
    expect(a.verifySignature({ ...wh, headers: {} })).toBe(false);
    expect(a.verifySignature({ ...wh, headers: { 'x-fake-signature': 'zz' } })).toBe(false);
  });

  it('parses into the normalized InboundMessage shape', () => {
    const a = adapter();
    const wh = a.webhook({
      from: '(310) 555-0101',
      to: '310-555-0100',
      text: 'yes',
      messageId: 'm1',
      replyTo: 'out-9',
    });
    const [msg] = a.parseInbound(wh);
    expect(inboundMessageSchema.parse(msg)).toMatchObject({
      provider: 'fake',
      providerMessageId: 'm1',
      from: '+13105550101',
      to: '+13105550100',
      replyToProviderMessageId: 'out-9',
    });
  });

  it('returns no messages for malformed bodies', () => {
    expect(adapter().parseInbound({ headers: {}, body: 'not json' })).toEqual([]);
    expect(adapter().parseInbound({ headers: {}, body: '{"type":"receipt"}' })).toEqual([]);
  });

  it('dedupes sends by idempotency key and can simulate failures', async () => {
    const a = adapter();
    const msg = { from: '+1', to: '+13105550101', text: 'x', idempotencyKey: 'k1' };
    a.failNextSends(1);
    expect((await a.send(msg)).ok).toBe(false);
    const r1 = await a.send(msg);
    const r2 = await a.send(msg);
    expect(r1).toEqual(r2);
    expect(a.sent).toHaveLength(1);
    expect(a.sendAttempts).toBe(3);
  });

  it('can order deliveries duplicated and reversed', () => {
    const a = adapter();
    const w1 = a.webhook({ from: '+13105550101', to: '+13105550100', text: '1' });
    const w2 = a.webhook({ from: '+13105550101', to: '+13105550100', text: '2' });
    expect(FakeAdapter.deliveryOrder([w1, w2], { duplicate: true, reverse: true })).toEqual([
      w2,
      w2,
      w1,
      w1,
    ]);
  });
});

describe('normalizePhone', () => {
  it.each([
    ['3105550101', '+13105550101'],
    ['1 (310) 555-0101', '+13105550101'],
    ['+44 20 7946 0958', '+442079460958'],
    ['hello', null],
  ])('%s -> %s', (input, expected) => {
    expect(normalizePhone(input)).toBe(expected);
  });
});
