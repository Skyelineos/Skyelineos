/** Admin email notify — Resend replacement for chat-bot pings. */
import { describe, it, expect, jest, beforeEach } from '@jest/globals';

const sendMock = jest.fn(async (_args: any) => ({ error: null }));
jest.mock('resend', () => ({
  Resend: jest.fn().mockImplementation(() => ({ emails: { send: sendMock } })),
}));

import { sendAdminEmail, adminNotifyEmail, appBaseUrl } from '../adminEmail';

describe('sendAdminEmail', () => {
  beforeEach(() => {
    sendMock.mockClear();
    delete process.env.RESEND_API_KEY;
    delete process.env.AP_NOTIFY_EMAIL;
    delete process.env.APP_BASE_URL;
  });

  it('no-ops (false, no send) when RESEND_API_KEY is missing', async () => {
    await expect(sendAdminEmail('s', 't')).resolves.toBe(false);
    expect(sendMock).not.toHaveBeenCalled();
  });

  it('sends to Tyler by default with subject/text/html', async () => {
    process.env.RESEND_API_KEY = 'test-key';
    await expect(sendAdminEmail('Subj', 'Body', '<p>Body</p>')).resolves.toBe(true);
    expect(sendMock).toHaveBeenCalledTimes(1);
    const arg = (sendMock.mock.calls[0] as any[])[0];
    expect(arg.to).toBe('tyler@skyelinehomes.com');
    expect(arg.subject).toBe('Subj');
    expect(arg.text).toBe('Body');
    expect(arg.html).toBe('<p>Body</p>');
  });

  it('honors AP_NOTIFY_EMAIL override and app base url', () => {
    process.env.AP_NOTIFY_EMAIL = 'ops@example.com';
    process.env.APP_BASE_URL = 'https://example.com/';
    expect(adminNotifyEmail()).toBe('ops@example.com');
    expect(appBaseUrl()).toBe('https://example.com');
  });
});
