// The rules of Alloy, run in the REAL Alloy image the chart pins, with the configuration the chart renders:
//   1. private data and secrets are out of a line before it is stored (rules and samples of the closed PR 126, plus the
//      dropped fields email, headers, body, seats)
//   2. each counter made from a log line counts what tin, helium and zinc-api really write
// Only the two ends are replaced: samples come from files, "stored" lines go to Alloy's own output.
//   bun scripts/render-envs.ts .render && RENDER_DIR=.render bun test gitops/monitoring-alloy.test.ts
//   3. the WHOLE configuration starts, exactly as rendered: every other test here looks at parts of it, and
//      `alloy validate` does not see a value that a part refuses only when it starts
// Needs docker; skipped without it, but never in CI.
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { docsOf } from '../scripts/render-envs';

const rendered = join(process.env.RENDER_DIR ?? '', 'monitoring/monitoring.yaml');
const docker = (...a: string[]) => Bun.spawnSync(['docker', ...a], { stdout: 'pipe', stderr: 'pipe' });
const run = Boolean(process.env.RENDER_DIR && existsSync(rendered)) && docker('version').exitCode === 0;
if (!run && process.env.CI && process.env.RENDER_DIR) throw new Error('monitoring-alloy: CI must run this test (needs docker)');
if (!run) console.warn('monitoring-alloy: skipped (needs RENDER_DIR and docker)');

// The echo prints every line with the clock of Alloy's own logger (ts=...) and the entry's time (entry_timestamp=...), with 9 digits after the second:
// a short secret (a card of 15 digits has 6 in its middle part) can be one of them by chance. Those two fields are NOT the stored text and are cut off
// BEFORE a secret is looked for; the message text (entry="...") stays complete, so a number that is really inside a message is still found.
const ISO = String.raw`\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})`;
export const withoutClock = (text: string): string =>
  text
    .split('\n')
    .map((l) => l.replace(new RegExp(`^ts=${ISO} `), '').replace(new RegExp(`(entry="(?:\\\\.|[^"\\\\])*") entry_timestamp=${ISO}`), (_m, entry: string) => entry))
    .join('\n');
/** The first line of the echo that holds `secret` in its text (all values in these tests are made up), or 'none': a red test then SHOWS the line. */
export const leakIn = (stored: string, secret: string): string => withoutClock(stored).split('\n').find((l) => l.includes(secret)) ?? 'none';

// ------------------------------------------------------------------ 1. private data. `secret` must be gone, `keep` must stay
const PRIVATE = [
  { kind: 'field email (tin, KTMB login)', line: '{"level":"info","poolKey":"ktmb:pool","email":"robot-login","message":"Logging in new account mark01"}', secret: 'robot-login', keep: 'mark01' },
  { kind: 'fields headers + body (helium)', line: '{"level":50,"status":403,"headers":["x-secret-header: HEADERVALUE"],"body":"<html>BODYVALUE</html>","msg":"mark02"}', secret: 'HEADERVALUE', keep: 'mark02' },
  { kind: 'field body as an object', line: '{"level":50,"body":{"a":{"b":"NESTEDBODY"}},"msg":"mark03"}', secret: 'NESTEDBODY', keep: 'mark03' },
  { kind: 'field seats', line: '{"level":30,"seats":"{\\"05:00\\":SEATLIST}","msg":"mark04"}', secret: 'SEATLIST', keep: 'mark04' },
  { kind: 'half a JSON line', line: '{"level":50,"email":"CUTOFFMAIL","headers":["CUTOFFHEADER', secret: 'CUTOFF', keep: 'not valid JSON' },
  { kind: 'email in a text', line: '{"level":"info","message":"mail to jane.doe@example.com mark05"}', secret: 'jane.doe@example.com', keep: 'mark05' },
  { kind: 'authorization header', line: 'GET /api/v1/bookings Authorization: Bearer abcSECRETtoken12345', secret: 'abcSECRETtoken12345', keep: 'GET /api/v1/bookings' },
  { kind: 'phone (MY, spaced)', line: 'profile phone +60 12-345 6789 updated', secret: '345 6789', keep: 'profile phone' },
  { kind: 'phone (MY, plain)', line: 'sms to 0123456789 queued', secret: '0123456789', keep: 'queued' },
  { kind: 'card number', line: 'charge card 4111 1111 1111 1111 approved', secret: '4111 1111 1111', keep: 'approved' },
  { kind: 'password', line: 'login attempt password=Hunter2pass! failed', secret: 'Hunter2pass', keep: 'login attempt' },
  { kind: 'cookie (whole header)', line: 'req 42 Cookie: session=s3ssi0nCOOKIEvalue; csrf=SECONDcookieVAL', secret: 'SECONDcookieVAL', keep: 'req 42' },
  { kind: 'set-cookie', line: 'resp 43 Set-Cookie: session=s3ssi0nCOOKIEvalue; Path=/', secret: 's3ssi0nCOOKIEvalue', keep: 'resp 43' },
  { kind: 'password with spaces (JSON)', line: '{"user":"quotedcase1","password":"correct horse battery"}', secret: 'correct horse', keep: 'quotedcase1' },
  { kind: 'Logto code', line: 'sent verification code 482913 to user', secret: '482913', keep: 'to user' },
  { kind: 'JWT', line: 'token eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U seen', secret: 'eyJhbGciOiJIUzI1NiJ9', keep: 'seen' },
  { kind: 'passenger name (JSON)', line: '{"passenger_name":"Ali bin Abu","wagon":"A1"}', secret: 'Ali bin Abu', keep: 'wagon' },
  { kind: 'bare name (JSON)', line: '{"name":"Siti Nurhaliza","plan":"barecase2"}', secret: 'Siti Nurhaliza', keep: 'barecase2' },
  { kind: 'password in JSON inside a text', line: 'escapedcase3 body={\\"password\\":\\"p@ss \\\\\\"w0rd\\"}', secret: 'p@ss', keep: 'escapedcase3' },
  { kind: 'passport number', line: 'passport A12345678 checked at counter', secret: 'A12345678', keep: 'checked at counter' },
  { kind: 'passport (Singapore)', line: 'traveller K1234567E at gate one', secret: 'K1234567E', keep: 'at gate one' },
  { kind: 'passport (Singapore, E)', line: 'traveller E1234567X at gate two', secret: 'E1234567X', keep: 'at gate two' },
  { kind: 'NRIC', line: 'traveller S1234567D at gate three', secret: 'S1234567D', keep: 'at gate three' },
  { kind: 'client secret', line: 'config client_secret: skLIVEabcdef123456 loaded', secret: 'skLIVEabcdef123456', keep: 'loaded' },
  { kind: 'Airwallex key', line: 'airwallex api_key=awxKEY987654321 ok', secret: 'awxKEY987654321', keep: 'ok' },
  // JSON lines, fields at every depth
  { kind: 'nested error of KTMB', line: '{"level":50,"err":{"message":"deep01","response":{"headers":{"x":"DEEPHEADER"},"body":"DEEPBODY"}}}', secret: 'DEEP', keep: 'deep01' },
  { kind: 'nested email', line: '{"level":50,"a":[{"email":"DEEPLOGIN","n":"deep02"}]}', secret: 'DEEPLOGIN', keep: 'deep02' },
  { kind: 'header as a list', line: '{"level":50,"req":{"Authorization":["Bearer LISTTOKEN"],"token":["LISTTOKEN"]},"msg":"deep03"}', secret: 'LISTTOKEN', keep: 'deep03' },
  { kind: 'session and hold of KTMB', line: '{"userData":"KTMBSESSION","x":{"bookingData":"KTMBSESSION","requestSignature":"KTMBSESSION"},"msg":"deep04"}', secret: 'KTMBSESSION', keep: 'deep04' },
  { kind: 'authorization in JSON inside a text', line: '{"msg":"deep05 sent {\\"authorization\\":\\"Bearer INNERTOKEN\\"}"}', secret: 'INNERTOKEN', keep: 'deep05' },
  { kind: 'cookie in JSON inside a text', line: '{"msg":"deep06 sent {\\"cookie\\":\\"a=INNERCOOKIE\\"}"}', secret: 'INNERCOOKIE', keep: 'deep06' },
  { kind: 'session of KTMB inside a text', line: '{"msg":"deep07 sent {\\"userData\\":\\"INNERSESSION\\"}"}', secret: 'INNERSESSION', keep: 'deep07' },
  // addresses
  { kind: 'email in an address', line: '<-- GET /api/users01?search=%25jane.doe%40example.com%25', secret: 'jane.doe', keep: '/api/users01' },
  { kind: 'name in an address', line: '<-- GET /api/users02?search=Siti%20Nurhaliza', secret: 'Nurhaliza', keep: '/api/users02' },
  { kind: 'one-time code in an address', line: '<-- GET /callback/google?state=abc&code=4%2F0AONETIME', secret: 'ONETIME', keep: '/callback/google' },
  { kind: 'email in a path', line: '<-- GET /api/users03/jane.doe%40example.com/x', secret: 'jane.doe', keep: '/api/users03' },
  { kind: 'signed address', line: 'put https://bucket.example.com/f01?X-Amz-Signature=SIGNEDPART done', secret: 'SIGNEDPART', keep: '/f01' },
  { kind: 'password of a database', line: 'dial postgres://app01:DBPASSWORD@db.example.com/x', secret: 'DBPASSWORD', keep: 'app01' },
  { kind: 'phone (SG)', line: 'call 6591234567 for case01', secret: '91234567', keep: 'case01' },
  { kind: 'phone (SG, short)', line: 'call 9123 4567 for case02', secret: '9123 4567', keep: 'case02' },
  { kind: 'second of two cards', line: 'case04 cards 4000056655665556 5555555555554444 x', secret: '5555555555554444', keep: 'case04' },
  { kind: 'card right after a dash', line: 'case05 card-4242424242424242 x', secret: '4242424242424242', keep: 'case05' },
  { kind: 'card with dashes', line: 'case06 card 5105-1051-0510-5100 x', secret: '5105-1051', keep: 'case06' },
  { kind: 'card of 15 digits', line: 'case07 card 3782 822463 10005.', secret: '822463', keep: 'case07' },
  // .NET writes + as \u002B and " as \u0022
  { kind: 'phone after \\u002B', line: 'case08 {"x":"\\u002B6598765432"}', secret: '98765432', keep: 'case08' },
  { kind: 'phone after \\u002B in JSON inside a text', line: '{"msg":"case09 {\\"x\\":\\"\\\\u002B6587654321\\"}"}', secret: '87654321', keep: 'case09' },
  { kind: 'password between \\u0022', line: 'case10 {"raw":"{\\u0022password\\u0022:\\u0022CODEDPW1\\u0022}"}', secret: 'CODEDPW1', keep: 'case10' },
  { kind: 'name between \\u0022 in JSON inside a text', line: '{"msg":"case11 {\\\\u0022passenger_name\\\\u0022:\\\\u0022CODEDNAME bin X\\\\u0022}"}', secret: 'CODEDNAME', keep: 'case11' },
  { kind: 'token after \\u0026', line: 'case12 http://x/y?a=1\\u0026token=CODEDTOKEN', secret: 'CODEDTOKEN', keep: 'case12' },
  // a line break inside a JSON text is written as backslash + n
  { kind: 'card at the start of a line', line: '{"msg":"case13 a\\n4917610000000000 x"}', secret: '4917610000000000', keep: 'case13' },
  { kind: 'card in an odd grouping at the start of a line', line: '{"msg":"case14 a\\n6011 00099013 9424 x"}', secret: '00099013', keep: 'case14' },
  { kind: 'phone at the start of a line', line: '{"msg":"case15 a\\n6593344556 x"}', secret: '93344556', keep: 'case15' },
  { kind: 'two phones, each at the start of a line', line: '{"msg":"case16 a\\r\\n0137778899\\n0168887766\\nx"}', secret: '0168887766', keep: 'case16' },
  { kind: 'passport at the start of a line', line: '{"msg":"case17 a\\nH76543210 x"}', secret: 'H76543210', keep: 'case17' },
  { kind: 'cookies at the start of a line', line: '{"msg":"case18 a\\nCookie: a=FIRSTPART; b=SECONDPART"}', secret: 'SECONDPART', keep: 'case18' },
  { kind: 'authorization at the start of a line', line: '{"msg":"case19 a\\nAuthorization: Bearer LINETOKEN99"}', secret: 'LINETOKEN99', keep: 'case19' },
  { kind: 'card as a JSON number', line: '{"x":4111111111111111,"msg":"case03"}', secret: '4111111111111111', keep: 'case03' },
];
// ordinary lines stay whole, helium's clock (13 digits) too
const WHOLE = ['booking 550e8400-e29b-41d4-a716-446655440000 confirmed in 120ms at 1797739031', '{"level":30,"msg":"clock","time":1798160056222}', '{"msg":"decimals","seatAgeSeconds":5.012345678,"x":5.1234567890000005,"y":[1,2.5,null,true,{}]}',
  // what looks like a phone or a card but is ours
  'booking 81234567-e29b-41d4-a716-446655440000 is waiting', 'id 12345678-1234-4123-8abc-1357924680bd is waiting', 'id a1b2c3d4-1234-4567-8901-234567890123 x', '{"id":"12345678-1234-4123-8123-123456789012"}', 'pay 12345678-1234-41ab-8123-123456789012 ok', '{"bookingExpiryTimeSpan":{"Days":0,"Minutes":15},"msg":"span","polls":81234567}'];
// a value goes, the line can still be read as JSON
const READABLE = ['{"hasToken":true,"msg":"readable01"}', '{"cvc":123,"msg":"readable02"}', '{"error":"Post \\"http://zinc-api/x?bookingNo=NO1&ticketNo=NO2\\": context deadline exceeded","msg":"readable03"}', String.raw`{"msg":"readable04 {\\u0022password\\u0022:\\u0022CODEDPW2\\u0022,\\u0022x\\u0022:\\u0022a\\u002Bb\\u0022}"}`];

// ------------------------------------------------------------------ 2. counters: lines as the code writes them
const tin = (message: string, fields: object = {}) => JSON.stringify({ level: 'info', ...fields, caller: '/app/x.go:1', timestamp: '2026-12-25T01:00:00Z', message });
const helium = (msg: string, fields: object = {}) => JSON.stringify({ level: 30, time: 1798160056222, pid: 1, hostname: 'h', name: 'nitrite.helium.poller', ...fields, msg });
const train = { date: '28-12-2026', time: '05:00:00', dir: 'JToW' };
const summary = (date: string, polls: number, fails: number) => helium('multi-watch stream summary', { date, from: 'J', mode: 'mobile', type: 'held', polls, fails });
const words = (sha: string) => ({ error: 'failed to reserve', errors: [`len=32 sha256=${sha}`] });

const STAGING: Record<string, string[]> = {
  helium: [
    summary('2026-12-28', 700, 2),
    summary('2026-12-28', 300, 1),
    summary('2026-12-29', 50, 0),
    helium('multi-watch total summary', { count: 2, totalPolls: 1050, totalFails: 3, answerMs: [320.4, 900.5, 2100], refused: { 429: 2 } }),
    helium('multi-watch total summary', { count: 0, totalPolls: 0, totalFails: 0, answerMs: [0, 0, 0], refused: {} }), // no answer is not 0 ms
    helium('KTMB refused a call', { status: 429, headers: ['a: b'], body: 'no', login: 1 }),
    helium('KTMB refused a call', { status: 429, headers: [], body: '' }),
    helium('KTMB refused a call', { status: 403, headers: [], body: '' }),
    helium('Successfully updated Zinc API on new schedules', { released: 3 }),
    helium('Successfully updated Zinc API on new schedules', { released: 0 }),
  ],
  tin: [
    tin('Diff received', { diff: { Direction: 'JToW', Date: '28-12-2026', Time: '05:00', Delta: { Count: 5, Prev: 2, Delta: 3 } } }),
    tin('Diff received', { diff: { Direction: 'JToW', Date: '28-12-2026', Time: '05:00', Delta: { Count: 0, Prev: 5, Delta: -5 } } }),
    tin('Other route waiting', { queue: 'recover', waiting: 3 }),
    tin('Other route waiting', { queue: 'recover', waiting: 2 }),
    tin('Other route waiting', { queue: 'terminator', waiting: 0 }), // 0 is a number, a list without a line is not
    tin('Successfully booked', { ...train, call: 1, sinceSeenMs: 900, sinceRiseMs: 800, reserveMs: 700 }),
    tin('Successfully booked', { ...train, attempt: 0, replica: 1, reserveMs: 650 }), // not started by a free seat
    // one failed try = two lines
    tin('Failed to reserve', { ...words('719d90ca'), ...train }),
    tin('Failed to reserve', { error: 'failed to reserve', ...train, call: 2 }),
    tin('Failed to reserve', { ...words('00000000'), ...train }),
    tin('Failed to reserve', { error: 'status code 429, body len=9 sha256=11111111', ...train }),
    tin('Failed to reserve', { error: 'status code 503, body len=9 sha256=11111111', ...train }),
    tin('Failed to reserve', { error: 'dial tcp: i/o timeout', ...train }),
    tin('Held seat released (KTMB confirmed)', { why: 'no booking' }),
    tin('Seat not needed, given back at once', { demand: 1, ...train }),
    tin('Seat age at pop', { seatAgeSeconds: 1.5, seatAge: '1.5s', ...train }),
    tin('Seat age at pop', { seatAgeSeconds: 5.012345678, ...train }),
    tin('Seat age at pop', { seatAgeSeconds: 5.1234567890000003, ...train }),
    tin('Successfully purchased Ticket', { bookingNo: 'B1', ticketNo: 'T1', ...train }),
    tin('Transient buy failure, reverting booking to Pending', { error: 'x', ...train }),
    tin('Duplicate-passenger conflict, parking booking for recovery', { error: 'x', ...train }),
    tin('Purchase captured but ticket retrieval failed, parking booking for recovery', { error: 'x' }),
    tin('Failure before payment, releasing the seat and recycling the booking', { error: 'x', ...train }),
    tin('Payment outcome uncertain, parking booking for reconciliation (seat NOT released)', { error: 'x', stage: 'pay' }),
    tin('Payment outcome uncertain, item waits out the grace without spending an attempt', { bookingId: 'b' }), // tin-recoverer: not a purchase
    tin('Failed to report completed ticket to zinc, parking booking for recovery', { error: 'Post "http://zinc-api/api/v1/Booking/complete?bookingNo=NO1&ticketNo=NO2": context deadline exceeded' }),
    tin('failed to buy', { error: 'x', ...train }),
    tin('KTMB wallet is low: holding bookings (no Duplicate refunds) until it can pay again', { hold: 3600000 }), // an older tin: no account
    tin('KTMB wallet is low: holding bookings (no Duplicate refunds) until it can pay again', { account: '3', hold: 3600000 }),
    tin('KTMB refused the login', { errors: ['len=1 sha256=22222222'], reason: 'session_in_use' }), // an older tin: no account, no result
    tin('KTMB refused the login', { account: 'two', result: 'refused', errors: ['len=1 sha256=22222222'], reason: 'rejected' }),
    tin('KTMB login', { account: 'one', result: 'ok' }),
    tin('KTMB login', { account: '1', result: 'ok', walletBalance: 900.5 }), // counted as a login AND its money is read
    tin('KTMB login', { account: '3', result: 'ok', walletBalance: 0 }),
    tin('KTMB login', { account: '4', result: 'ok', walletBalance: null }), // KTMB did not say it
    tin('KTMB login', { account: '5', result: 'ok', walletBalance: 40 }),
    tin('KTMB login failed: no answer from KTMB', { account: 'one', result: 'failed' }),
    tin('KTMB login failed: KTMB accepted the login but sent no session', { account: 'one', result: 'failed' }),
    tin('Ended the new KTMB session again, because its token could not be stored', { account: 'one', result: 'failed' }),
    tin('Passenger Set. Sleeping to prevent overloading...', { walletBalance: 200.5, paymentAmount: 25.5, sleepDuration: 100 }),
    tin('KTMB wallet read after the purchase', { account: 'one', walletBalance: 175 }),
    tin('KTMB wallet read after the purchase', { account: 'two', walletBalance: null }),
    tin('Buy finished', { result: 'ok', durationMs: 12500, ...train }),
    tin('Buy finished', { result: 'unclear', durationMs: 7500, ...train }),
    tin('KTMB SESSION LOST: it is open, its token is not stored, and KTMB did not end it. The next login will be refused', { account: 'one', result: 'lost' }),
    tin('Added account to pool', { email: 'robot@example.com' }),
  ],
  zinc: [
    'info: App.Request[0]',
    '      POST api/v{version:apiVersion}/Payment/webhook 500 12ms',
    '      POST api/v{version:apiVersion}/Payment/webhook 200 12ms',
    '      POST api/v{version:apiVersion}/Payment/webhook 401 2ms',
    "      Could not record Airwallex refund progress 'x' for Withdrawal 'y' (refund 'z'); acknowledging anyway",
    'fail: App.Payments.Worker[0]',
    '      reason01 the bank refused; Cookie: SECRET01',
    '      System.Exception: reason02 for lines@example.com',
    '         at App.Payments.Worker.Run() in /src/reason03.cs:line 12',
    'warn: App.Other[0]',
    '      reason04',
  ],
};
const PRODUCTION: Record<string, string[]> = {
  tin: [tin('Successfully booked', { ...train, call: 1 })],
  // the reserver in Rust writes the same words in `msg`
  helium: [
    helium('Accounts of this pod', { pod: 'r1.ab', accounts: ['a', 'b', 'c'], have: 3, share: 3, pods: 1, without: 2 }),
    helium('Accounts of this pod', { pod: 'r1.ab', accounts: ['a', 'b'], have: 2, share: 2, pods: 2, without: 0 }),
    helium('Accounts of this pod', { pod: 'r2.cd', accounts: ['c'], have: 1, share: 1, pods: 2, without: 0 }),
    helium('Diff received', { diff: { Train: 'x', Delta: { Count: 2, Prev: 0, Delta: 2 } } }),
    helium('Successfully booked', { ...train, call: 1 }),
    helium('Seat not needed, given back at once', { train: 'x' }),
  ],
};

const COUNTED: Record<string, number> = {
  'polls_total{date="2026-12-28",namespace="nitrite-staging"}': 1000,
  'polls_total{date="2026-12-29",namespace="nitrite-staging"}': 50,
  'polls_failed_total{namespace="nitrite-staging"}': 3,
  'dates_watched{date="2026-12-28",namespace="nitrite-staging"}': 1,
  'dates_watched{date="2026-12-29",namespace="nitrite-staging"}': 1,
  'ktmb_refused_total{namespace="nitrite-staging",status="429"}': 2,
  'ktmb_refused_total{namespace="nitrite-staging",status="403"}': 1,
  'new_days_found_total{namespace="nitrite-staging"}': 3,
  'seats_seen_total{namespace="nitrite-staging"}': 3,
  'seats_held_total{namespace="nitrite-staging"}': 2,
  'seats_held_total{namespace="nitrite"}': 2,
  'seats_seen_total{namespace="nitrite"}': 2,
  'seats_given_back_total{namespace="nitrite"}': 1,
  'reserver_accounts{namespace="nitrite",reserver="r1.ab"}': 2,
  'reserver_accounts{namespace="nitrite",reserver="r2.cd"}': 1,
  'reserver_accounts_without{namespace="nitrite",reserver="r1.ab"}': 0,
  'reserver_accounts_without{namespace="nitrite",reserver="r2.cd"}': 0,
  'seats_not_held_total{namespace="nitrite-staging",why="taken"}': 1,
  'seats_not_held_total{namespace="nitrite-staging",why="refused"}': 1,
  'seats_not_held_total{namespace="nitrite-staging",why="too_many_calls"}': 1,
  'seats_not_held_total{namespace="nitrite-staging",why="ktmb_down"}': 1,
  'seats_not_held_total{namespace="nitrite-staging",why="network"}': 1,
  'seats_given_back_total{namespace="nitrite-staging"}': 2,
  'seat_age_at_buy_seconds_count{namespace="nitrite-staging"}': 3,
  'seat_age_at_buy_seconds_sum{namespace="nitrite-staging"}': 1.5 + 5.012345678 + 5.1234567890000003,
  ...Object.fromEntries(
    ['bought', 'sent_back', 'duplicate_passenger', 'ticket_missing', 'failed_before_payment', 'payment_unclear', 'not_reported', 'failed'].map((r) => [`buy_result_total{namespace="nitrite-staging",result="${r}"}`, 1]),
  ),
  'other_route_waiting{namespace="nitrite-staging",queue="recover"}': 2,
  'other_route_waiting{namespace="nitrite-staging",queue="terminator"}': 0,
  'ktmb_wallet_low{namespace="nitrite-staging"}': 1,
  'ktmb_wallet_low{account="3",namespace="nitrite-staging"}': 1,
  'ktmb_wallet_refused_seconds{namespace="nitrite-staging"}': 0, // 0 = the time of the test, checked below
  'ktmb_wallet_refused_seconds{account="3",namespace="nitrite-staging"}': 0,
  'ktmb_login{namespace="nitrite-staging",result="refused"}': 1,
  'ktmb_login{account="two",namespace="nitrite-staging",result="refused"}': 1,
  'ktmb_login{account="one",namespace="nitrite-staging",result="ok"}': 1,
  ...Object.fromEntries(['1', '3', '4', '5'].map((a) => [`ktmb_login{account="${a}",namespace="nitrite-staging",result="ok"}`, 1])),
  'ktmb_login{account="one",namespace="nitrite-staging",result="lost"}': 1,
  'ktmb_login{account="one",namespace="nitrite-staging",result="failed"}': 3,
  'ktmb_wallet_ringgit{account="one",namespace="nitrite-staging"}': 175,
  // KTMB_WALLET_LIMIT below: 1 has its own, 3 is off, the piece for 5 is no number; only `one` has bought
  ...Object.fromEntries(([['one', 175, 123, 0], ['1', 900.5, 1000, 1], ['3', 0, 0, 1], ['5', 40, 123, 0]] as const).flatMap(([a, money, limit, own]) => {
    const of = `{account="${a}",namespace="nitrite-staging"}`;
    return [[`ktmb_wallet_ringgit${of}`, money], [`ktmb_wallet_limit_ringgit${of}`, limit], [`ktmb_wallet_limit_own${of}`, own], [`ktmb_wallet_read_seconds${of}`, 0]];
  })),
  'ktmb_wallet_bought_seconds{account="one",namespace="nitrite-staging"}': 0,
  'ktmb_answer_middle_ms{namespace="nitrite-staging"}': 320.4,
  'ktmb_answer_slowest_tenth_ms{namespace="nitrite-staging"}': 900.5,
  'seen_to_held_seconds_count{namespace="nitrite-staging"}': 1,
  'seen_to_held_seconds_sum{namespace="nitrite-staging"}': 0.9,
  'rise_to_held_seconds_count{namespace="nitrite-staging"}': 1,
  'rise_to_held_seconds_sum{namespace="nitrite-staging"}': 0.8,
  'buy_seconds_count{namespace="nitrite-staging"}': 2,
  'buy_seconds_sum{namespace="nitrite-staging"}': 20,
  'payment_message_failed_total{namespace="nitrite-staging"}': 2,
};

const name = `monitoring-alloy-test-${process.pid}`;
let dir = '';
let config = '';
let stored = '';
let counted: Record<string, number> = {};
let failures = '';
let dropped: string[] = [];

beforeAll(async () => {
  if (!run) return;
  const docs = docsOf(readFileSync(rendered, 'utf8'));
  const files = docs.find((d) => d.kind === 'ConfigMap' && d.metadata.name === 'alloy').data;
  const image = docs.find((d) => d.kind === 'StatefulSet' && d.metadata.name === 'alloy').spec.template.spec.containers[0].image;
  config = files['collect.tpl.alloy'];
  dir = mkdtempSync(join(tmpdir(), 'monitoring-alloy-'));
  chmodSync(dir, 0o755); // Alloy runs as another user
  const inputs: string[] = [];
  const input = (ns: string, service: string, lines: string[]) => {
    const file = `${ns}-${service}-${inputs.length}.log`;
    writeFileSync(join(dir, file), `${lines.join('\n')}\n`);
    inputs.push(`{"__path__" = "/work/${file}", "namespace" = "${ns}", "service" = "${service}", "module" = "m", "pod" = "pod-of-${service}"}`);
  };
  input('nitrite-staging', 'lithium', [...PRIVATE.map((p) => p.line), ...WHOLE, ...READABLE]);
  for (const [s, lines] of Object.entries(STAGING)) input('nitrite-staging', s, lines);
  for (const [s, lines] of Object.entries(PRODUCTION)) input('nitrite', s, lines);
  input('nitrite-staging', 'argon', Array.from({ length: 4000 }, (_, i) => `noise ${i}`));
  const redact = files['redact.alloy'] as string;
  if (!redact.includes('forward_to = [loki.write.store.receiver]')) throw new Error('redact.alloy no longer ends in loki.write.store');
  writeFileSync(join(dir, 'redact.alloy'), redact.replace('loki.write.store.receiver', 'loki.echo.out.receiver'));
  writeFileSync(join(dir, 'counters.alloy'), files['counters.alloy']);
  writeFileSync(join(dir, 'ends.alloy'), `loki.source.file "in" {\n\ttargets = [${inputs.join(', ')}]\n\tforward_to = [loki.process.redact.receiver]\n\ttail_from_end = false\n}\n\nloki.echo "out" { }\n`);
  const p = docker('run', '-d', '--name', name, '-e', 'KTMB_WALLET_LIMIT= 123, 1=1000,3=off,5=ab"{{c}},,=', '-v', `${dir}:/work:ro`, '-p', '127.0.0.1::12345', image, 'run', '/work', '--storage.path=/tmp/alloy', '--server.http.listen-addr=0.0.0.0:12345', '--disable-reporting');
  if (p.exitCode !== 0) throw new Error(`docker run: ${p.stderr}`);
  const port = docker('port', name, '12345/tcp').stdout.toString().trim().split('\n')[0]!.split(':').pop();
  const keep = [...PRIVATE.map((x) => x.keep), 'confirmed in 120ms', 'acknowledging anyway', 'Added account to pool'];
  for (let i = 0; i < 80; i++) {
    await Bun.sleep(500);
    const log = docker('logs', name);
    const all = `${log.stdout}${log.stderr}`.split('\n');
    stored = all.filter((l) => l.includes('component_id=loki.echo.out')).join('\n');
    failures = all.filter((l) => /level=(warn|error)/.test(l)).join('\n');
    const page = await fetch(`http://127.0.0.1:${port}/metrics`).then((r) => r.text(), () => '');
    dropped = page.split('\n').filter((l) => l.startsWith('loki_process_dropped_lines_by_label_total'));
    counted = Object.fromEntries(
      [...page.matchAll(/^snatcherseal_(\w+)\{([^}]*)\} (\S+)$/gm)].map((m) => [`${m[1]}{${m[2]!.split(',').filter((l) => !l.startsWith('component_')).join(',')}}`, Number(m[3])]),
    );
    if (stored.includes('reason04') && keep.every((k) => stored.includes(k)) && Object.keys(COUNTED).every((k) => k in counted)) break;
  }
}, 120_000);

afterAll(() => {
  if (!run) return;
  docker('rm', '-f', '-v', name);
  rmSync(dir, { recursive: true, force: true });
});

describe('the echo check ignores the clock fields, and only those', () => {
  const clock = 'ts=2026-12-26T01:02:03.822463123Z level=info msg="" component_path=/ component_id=loki.echo.out receiver=x ';
  test('a timestamp that holds the digits of a secret is NOT a leak', () => {
    const line = `${clock}entry="case07 card ok" entry_timestamp=2026-12-26T01:02:03.822463Z labels="{a=\\"b\\"}" structured_metadata="{}"`;
    expect(line).toContain('822463');
    expect(leakIn(line, '822463')).toBe('none');
  });
  test('the same digits inside the message ARE a leak, and the line is shown', () => {
    const line = `${clock}entry="case07 card 3782 822463 10005" entry_timestamp=2026-12-26T01:02:03.100000Z labels="{a=\\"b\\"}"`;
    expect(leakIn(line, '822463')).toContain('case07 card 3782 822463 10005');
    expect(leakIn(line, '822463')).not.toBe('none');
  });
  test('a message that itself looks like a clock field stays complete', () => {
    const line = `${clock}entry="said entry_timestamp=2026-12-26T01:02:03Z and SECRETX" entry_timestamp=2026-12-26T01:02:03Z`;
    expect(leakIn(line, 'SECRETX')).not.toBe('none');
    expect(leakIn(line, 'said entry_timestamp=2026-12-26T01:02:03Z')).not.toBe('none');
  });
});

describe.skipIf(!run)('real Alloy, rendered rules', () => {
  for (const c of PRIVATE) {
    test(`stored without: ${c.kind}`, () => {
      expect(stored).toContain(c.keep);
      expect(leakIn(stored, c.secret)).toBe('none');
    });
  }

  test('ordinary lines are stored as they are', () => {
    for (const l of WHOLE) expect(stored.replaceAll('\\"', '"')).toContain(l);
  });

  test('a line that lost a value can still be read', () => {
    const entries = stored.split('\n').flatMap((l) => l.match(/ entry=("(?:\\.|[^"\\])*")/)?.[1] ?? []).map((e) => JSON.parse(e) as string);
    for (const word of ['readable01', 'readable02', 'readable03', 'readable04']) {
      const line = entries.find((e) => e.includes(word))!;
      expect(() => JSON.parse(line)).not.toThrow();
    }
    expect(leakIn(stored, 'NO1')).toBe('none');
  });

  test('zinc writes one message in several lines: one entry, with its reason and its level, and every line is cleaned', () => {
    const entry = stored.split('\n').filter((l) => l.includes('fail: App.Payments.Worker[0]'));
    expect(entry.length).toBe(1);
    for (const word of ['reason01', 'reason02', 'reason03']) expect(entry[0]).toContain(word);
    for (const word of ['SECRET01', 'lines@example.com', 'reason04', 'App.Request']) expect(entry[0]).not.toContain(word);
    expect(entry[0]).toMatch(/structured_metadata=.*level.*error/);
  });

  test('a stored line has the labels namespace, service, module; the pod is a field, not a label', () => {
    for (const l of stored.split('\n')) expect(l).toMatch(/labels="\{module=\\"m\\", namespace=\\"nitrite(-staging)?\\", service=\\"\w+\\"\}"/);
    expect(stored).toContain('pod-of-tin');
  });

  test('every counter: exactly these numbers and labels, nothing else', () => {
    const mine = Object.fromEntries(Object.entries(counted).filter(([k]) => !k.includes('_seconds_bucket')));
    for (const k of Object.keys(mine).filter((x) => /^ktmb_wallet_(read|bought|refused)_seconds/.test(x))) {
      expect(Math.abs(Date.now() / 1000 - mine[k]!)).toBeLessThan(120);
      mine[k] = 0;
    }
    expect(mine).toEqual(COUNTED);
  });

  test('a part that goes wild loses its own lines, nobody else does, and we can see it', () => {
    const noise = stored.split('\n').filter((l) => l.includes('entry="noise')).length;
    expect(noise).toBeGreaterThanOrEqual(1000);
    expect(noise).toBeLessThan(3500);
    expect(dropped.length).toBe(1);
    expect(dropped[0]).toContain('label_value="nitrite-staging/argon"');
    expect(config).toContain('loki_process_dropped_lines_by_label_total'); // it is among the numbers that are kept
  });

  test('no rule failed on the way', () => {
    expect(failures).toBe('');
  });
});

test.skipIf(!run)('a limit that is taken away is written as 0: the store would go on using the old one', async () => {
  const files = docsOf(readFileSync(rendered, 'utf8')).find((d) => d.kind === 'ConfigMap' && d.metadata.name === 'alloy').data;
  const image = docsOf(readFileSync(rendered, 'utf8')).find((d) => d.kind === 'StatefulSet' && d.metadata.name === 'alloy').spec.template.spec.containers[0].image;
  const work = mkdtempSync(join(tmpdir(), 'monitoring-limits-'));
  chmodSync(work, 0o755);
  writeFileSync(join(work, 'counters.alloy'), files['counters.alloy']);
  writeFileSync(join(work, 'tin.log'), ['1', '2', '3'].map((account) => `${tin('KTMB login', { account, result: 'ok', walletBalance: 7 })}\n`).join(''));
  writeFileSync(join(work, 'ends.alloy'), 'loki.source.file "in" {\n\ttargets = [{"__path__" = "/work/tin.log", "namespace" = "nitrite-staging", "service" = "tin"}]\n\tforward_to = [loki.process.wallets.receiver]\n\ttail_from_end = false\n}\n');
  const limits = async (value?: string) => {
    const box = `${name}-limits`;
    try {
      const p = docker('run', '-d', '--name', box, ...(value === undefined ? [] : ['-e', `KTMB_WALLET_LIMIT=${value}`]), '-v', `${work}:/work:ro`, '-p', '127.0.0.1::12345', image, 'run', '/work', '--storage.path=/tmp/alloy', '--server.http.listen-addr=0.0.0.0:12345', '--disable-reporting');
      if (p.exitCode !== 0) throw new Error(`docker run: ${p.stderr}`);
      const port = docker('port', box, '12345/tcp').stdout.toString().trim().split('\n')[0]!.split(':').pop();
      for (let i = 0; i < 80; i++) {
        await Bun.sleep(500);
        const page = await fetch(`http://127.0.0.1:${port}/metrics`).then((r) => r.text(), () => '');
        const got = Object.fromEntries([...page.matchAll(/^snatcherseal_ktmb_wallet_limit_ringgit\{[^}]*?account="(\d)"[^}]*\} (\S+)$/gm)].map((m) => [m[1], Number(m[2])]));
        if (Object.keys(got).length === 3) return got;
      }
      return 'not written';
    } finally {
      docker('rm', '-f', '-v', box);
    }
  };
  try {
    expect(await limits('1=1000,3=off')).toEqual({ 1: 1000, 2: 0, 3: 0 });
    expect(await limits()).toEqual({ 1: 0, 2: 0, 3: 0 }); // the value is not there at all
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}, 120_000);

describe.skipIf(!run)('the whole configuration, exactly as rendered', () => {
  const chart = join(import.meta.dir, 'charts/monitoring');
  const later = () => Bun.spawnSync(['helm', 'template', 'monitoring', chart, '--namespace', 'monitoring', '--set', 'collect.nitrite.enabled=true'], { stdout: 'pipe', stderr: 'pipe' }).stdout.toString();
  const SECRET = 'postgresql://made:up@127.0.0.1:1/up';
  const made: [pod: string, home: string][] = [];
  afterAll(() => {
    for (const [pod, home] of made) {
      docker('rm', '-f', '-v', pod);
      rmSync(home, { recursive: true, force: true });
    }
  });

  test.each([
    ['as it stands in git', () => readFileSync(rendered, 'utf8')],
    ['with production switched on too', later],
  ])('Alloy starts with it and stays up: %s', async (_, text) => {
    const docs = docsOf(text());
    const pod = `monitoring-alloy-start-${process.pid}-${made.length}`;
    const home = mkdtempSync(join(tmpdir(), 'alloy-start-'));
    made.push([pod, home]);
    const files = docs.find((d) => d.kind === 'ConfigMap' && d.metadata.name === 'alloy')!.data as Record<string, string>;
    const { image, args, env } = docs.find((d) => d.kind === 'StatefulSet' && d.metadata.name === 'alloy')!.spec.template.spec.containers[0];
    // a pod's own account, made up; nobody answers at the address of Kubernetes, which is no reason for Alloy to stop
    const key = Bun.spawnSync(['openssl', 'req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:prime256v1', '-nodes', '-days', '2', '-subj', '/CN=made-up', '-keyout', '/dev/null'], { stdout: 'pipe', stderr: 'pipe' });
    expect(key.exitCode).toBe(0);
    for (const sub of ['config', 'account']) mkdirSync(join(home, sub));
    for (const [file, text] of Object.entries(files)) writeFileSync(join(home, 'config', file), text);
    for (const [file, text] of Object.entries({ token: 'made-up', namespace: 'monitoring', 'ca.crt': key.stdout.toString() })) writeFileSync(join(home, 'account', file), text);
    for (const sub of ['.', 'config', 'account']) chmodSync(join(home, sub), 0o755);

    const started = docker(
      'run', '-d', '--name', pod, '--user', '473:473', '--tmpfs', '/data:uid=473', '--tmpfs', '/tmp', '-p', '127.0.0.1::12345',
      '-v', `${home}/config:/etc/alloy:ro`, '-v', `${home}/account:/var/run/secrets/kubernetes.io/serviceaccount:ro`,
      '-e', 'KUBERNETES_SERVICE_HOST=127.0.0.1', '-e', 'KUBERNETES_SERVICE_PORT=1',
      // every value may be read as a password or as the address of a database: Alloy refuses one that is no address
      ...(env as { name: string }[]).flatMap((e) => ['-e', `${e.name}=${SECRET}`]),
      image, ...args,
    );
    expect(started.stderr.toString()).toBe('');
    const port = docker('port', pod, '12345/tcp').stdout.toString().trim().split('\n')[0]!.split(':').pop();
    const running = () => docker('inspect', '-f', '{{.State.Running}}', pod).stdout.toString().trim() === 'true';
    let ready = false;
    for (let i = 0; i < 60 && !ready && running(); i++) {
      await Bun.sleep(500);
      ready = await fetch(`http://127.0.0.1:${port}/-/ready`).then((r) => r.ok, () => false);
    }
    const log = docker('logs', pod);
    // Alloy names the line and the reason, for example "scrape_timeout (10s) greater than scrape_interval (5s)"
    const refused = `${log.stdout}${log.stderr}`.split('\n').filter((l) => /^Error: |failed to evaluate|could not perform the initial load/.test(l));
    expect(refused).toEqual([]);
    expect(ready).toBe(true);
    expect(running()).toBe(true);
    // every part is healthy
    const parts = (await fetch(`http://127.0.0.1:${port}/api/v0/web/components`, { headers: { authorization: `Basic ${btoa(`monitoring:${SECRET}`)}` } }).then((r) => r.json())) as { localID: string; health: { state: string; message: string } }[];
    expect(parts.length).toBeGreaterThan(20);
    expect(parts.filter((p) => p.health.state !== 'healthy').map((p) => [p.localID, p.health.message])).toEqual([]);
  }, 60_000);
});
