/** Telegram AP webhook authenticity — forged approvals must fail closed. */
import { describe, test, expect, jest, afterEach } from '@jest/globals';
import { verifyTelegramCallback } from '../telegramCallbackHandler';

jest.mock('firebase-admin', () => ({
  firestore: { FieldValue: { serverTimestamp: () => 'TS' }, Timestamp: { now: () => 'NOW' } },
}));
jest.mock('../invoiceEmailScanner', () => ({ KNOWN_PROJECTS: [], VALID_TRADES: [] }));

const req = (chatId: any, headers: any = {}) => ({
  headers,
  body: { callback_query: { message: { chat: { id: chatId } } } },
});

afterEach(() => {
  delete process.env.TELEGRAM_CHAT_ID;
  delete process.env.TELEGRAM_WEBHOOK_SECRET;
});

describe('verifyTelegramCallback', () => {
  test('no configured chat id → reject everything', () => {
    expect(verifyTelegramCallback(req(12345))).toBe(false);
  });
  test('wrong chat id → reject (forged approval)', () => {
    process.env.TELEGRAM_CHAT_ID = '999';
    process.env.TELEGRAM_WEBHOOK_SECRET = 's3cret-token';
    const h = { 'x-telegram-bot-api-secret-token': 's3cret-token' };
    expect(verifyTelegramCallback(req(12345, h))).toBe(false);
    expect(verifyTelegramCallback(req(undefined, h))).toBe(false);
  });
  test('chat id alone no longer accepts — unset webhook secret fails closed', () => {
    process.env.TELEGRAM_CHAT_ID = '999';
    expect(verifyTelegramCallback(req(999))).toBe(false);
    expect(verifyTelegramCallback(req('999'))).toBe(false);
  });
  test('webhook secret configured → header must match', () => {
    process.env.TELEGRAM_CHAT_ID = '999';
    process.env.TELEGRAM_WEBHOOK_SECRET = 's3cret-token';
    expect(verifyTelegramCallback(req(999))).toBe(false);
    expect(verifyTelegramCallback(req(999, { 'x-telegram-bot-api-secret-token': 'wrong' }))).toBe(false);
    expect(verifyTelegramCallback(req(999, { 'x-telegram-bot-api-secret-token': 's3cret-token' }))).toBe(true);
    // right secret, wrong chat still rejected
    expect(verifyTelegramCallback(req(111, { 'x-telegram-bot-api-secret-token': 's3cret-token' }))).toBe(false);
  });
});
