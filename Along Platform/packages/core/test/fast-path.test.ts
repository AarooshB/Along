import { describe, expect, it } from 'vitest';
import { parseConsentKeyword, parseFastReply } from '../src/index';

describe('parseFastReply', () => {
  it.each([
    'y',
    'Yes',
    'YES!',
    'yep',
    'yeah',
    'sure',
    'ok',
    'Sounds good.',
    'i can',
    '👍',
    'Liked “Can you cover?”',
  ])('%s -> yes', (t) => expect(parseFastReply(t)).toEqual({ kind: 'yes' }));
  it.each(['n', 'no', 'Nope', 'nah', "can't", 'can’t', 'cannot', "I can't", 'no thanks'])(
    '%s -> no',
    (t) => expect(parseFastReply(t)).toEqual({ kind: 'no' }),
  );
  it.each([
    ['2', 2],
    [' 1. ', 1],
    ['#3', 3],
    ['2)', 2],
  ])('%s -> number %i', (t, n) => expect(parseFastReply(t)).toEqual({ kind: 'number', value: n }));
  it.each(["can't work friday", 'yes but only until 5', 'running 15 late', '0', '', 'maybe'])(
    '%s -> null (goes to router)',
    (t) => expect(parseFastReply(t)).toBeNull(),
  );
});

describe('parseConsentKeyword', () => {
  it.each([
    ['STOP', 'stop'],
    ['stop.', 'stop'],
    ['Unsubscribe', 'stop'],
    ['START', 'start'],
    ['unstop', 'start'],
    ['HELP', 'help'],
    ['info', 'help'],
  ])('%s -> %s', (t, k) => expect(parseConsentKeyword(t)).toBe(k));
  it.each(['please stop texting me about friday', 'cancel my request', 'help me cover friday'])(
    '%s is not a keyword',
    (t) => expect(parseConsentKeyword(t)).toBeNull(),
  );
});
