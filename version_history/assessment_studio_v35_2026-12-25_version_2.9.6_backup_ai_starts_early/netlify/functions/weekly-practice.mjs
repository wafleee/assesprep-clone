// Sends the optional weekly practice emails (Sundays, 16:00 UTC) to students who turned them on.
import { sendWeeklyEmails, mailReady } from '../lib/accounts.mjs';

export default async function weeklyPractice() {
  if (!mailReady()) { console.log('[weekly] email is not set up (SMTP_USER / SMTP_PASS); nothing sent'); return new Response('email not set up'); }
  const sent = await sendWeeklyEmails();
  console.log(`[weekly] sent ${sent} practice emails`);
  return new Response(`sent ${sent}`);
}

export const config = { schedule: '0 16 * * 0' };
