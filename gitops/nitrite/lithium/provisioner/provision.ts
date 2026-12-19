#!/usr/bin/env bun
// Logto provisioner for SnatcherSeal (nitrite-lithium, Argo PostSync hook).
//
//   bun provision.ts            # reconcile Logto, deliver the app creds (PostSync)
//   bun provision.ts seed       # only make sure Secret nitrite-logto-apps exists (Sync hook, wave -1)
//
// 1. Waits for Logto, then gets a Management API token with the bootstrap
//    master M2M (Secret lithium-bootstrap-m2m, DB-seeded by the chart's
//    lithium-bootstrap-m2m Job with the "Logto Management API access" role).
// 2. Upserts, matched BY NAME (indicator for the API resource), so a rerun
//    never duplicates anything: the API resource + its `tin` scope, roles
//    tin (M2M, grants the scope) / admin / owner (User), the apps nitrite-site
//    (Traditional) + nitrite-tin / nitrite-helium (M2M, role tin), the app
//    nitrite-zinc (M2M, role zinc-user-delete: zinc deletes a user's Logto
//    account when the SnatcherSeal account is erased; only with ZINC_APP=on,
//    set per env by the overlay: off = no role, no app, no ZINC_CLIENT_* key), and the
//    custom JWT `roles` claim for user and machine access tokens (the shape
//    zinc authorises on; same scripts as zinc infra/local/logto/seed.ts), and
//    the sign-in experience: SIGN_IN_MODE (default SignIn = no self-signup),
//    the SnatcherSeal brand colour, and "SnatcherSeal" as nitrite-site's name.
//    GOOGLE (per env): off (default) = no Google connector, social settings untouched.
//    on = the Google connector (id `google`, so the redirect URI is exactly
//    <auth host>/callback/google), added to the sign-in experience with automatic
//    account linking by verified email; a missing client id/secret FAILS the run
//    before Logto is touched.
//    EMAIL (per env): off = connectors and sign-up methods are not touched.
//    connector = only the email connector (branded code emails; Amazon SES by
//    default, EMAIL_PROVIDER=smtp for the SMTP connector); nothing changes for
//    users. ses | smtp = that provider's connector AND sign-up = username +
//    password + a VERIFIED email (code); existing username-only users are asked
//    by Logto to add + verify an email at their next sign-in (mandatory sign-up
//    profile). Before the connector is written or the email is made mandatory,
//    a real test send through the connector must succeed (EMAIL_TEST_TO; SES
//    defaults to the SES mailbox simulator, SMTP has none so EMAIL_TEST_TO is
//    REQUIRED for it), else the run FAILS and Logto stays as it was. Logto
//    allows ONE email connector: another one already there is refused unless
//    EMAIL_REPLACE_CONNECTOR=true (RUNBOOK "Email (SES)", switching provider).
// 3. Writes the app ids + secrets into Secret nitrite-logto-apps, and when they
//    changed, force-syncs the consumer ExternalSecrets so zinc and argon roll
//    (Reloader) without waiting for the 1h refresh.
//
// Secret nitrite-logto-apps is NOT rendered by Argo (an Argo sync re-applied
// its placeholders over the real values, PR 22). The "seed" run, a Sync hook
// at wave -1, creates it with "__UNSET__" in every key ONLY if it is missing,
// so consumers never wait on Logto, and it never overwrites a value. When a
// release adds a key, the seed adds only that key as "__UNSET__" to an existing
// Secret (an ExternalSecret that names a missing key would fail). It also
// drops Argo's tracking annotation from a Secret that Argo rendered before, so
// Argo forgets it (its live Prune=false annotation stops the prune).
//
// zinc-user-delete is NOT least privilege: Logto OSS's Management API has ONE
// scope, `all`, so this role can do anything the Management API can. zinc only
// ever calls DELETE /api/users/{id}, and only when its own flag
// LogtoUserDeletion.Enabled is on. Rotate the nitrite-zinc secret in Logto if it
// ever leaks.
//
// Never prints a secret, an app id or a token: names and counts only.
import { readFileSync } from 'node:fs';
import { logtoEmailTemplates } from './email-templates';
import { MS_PHRASES } from './phrases-ms';

export const UNSET = '__UNSET__';
/** Keys of Secret nitrite-logto-apps (made by ensureSecret, never by Argo). */
export const BASE_KEYS = [
  'SITE_APP_ID',
  'SITE_APP_SECRET',
  'TIN_CLIENT_ID',
  'TIN_CLIENT_SECRET',
  'HELIUM_CLIENT_ID',
  'HELIUM_CLIENT_SECRET',
] as const;
/** Only with ZINC_APP=on (the nitrite-zinc app). */
export const ZINC_KEYS = ['ZINC_CLIENT_ID', 'ZINC_CLIENT_SECRET'] as const;
/** Every key the Secret can hold. */
export const KEYS = [...BASE_KEYS, ...ZINC_KEYS] as const;
export type Key = (typeof KEYS)[number];
/** The keys this run manages. */
export const keysFor = (zincApp: boolean): readonly Key[] => (zincApp ? KEYS : BASE_KEYS);
/** ZINC_APP=on|off (default off). */
export const zincAppFromEnv = (env: Record<string, string | undefined>): boolean => {
  const v = (env.ZINC_APP ?? 'off').trim();
  if (v !== 'on' && v !== 'off') throw new Error('ZINC_APP must be on or off');
  return v === 'on';
};
/**
 * SIGN_IN_ASSETS=classic|light (default classic). light = a lighter hosted sign-in page (slow-network work,
 * nitrite.argon docs/perf/slow-network.md): no render-blocking Google Fonts @import (the brand fonts are
 * @font-face rules the page fetches only when it draws text, 42 KB instead of 98 KB), a 13 KB logo instead of
 * 35 KB and a 4.5 KB favicon instead of the 355 KB app icon. Set per env (the job env), default classic.
 */
export const SIGN_IN_ASSETS = ['classic', 'light'] as const;
export type SignInAssets = (typeof SIGN_IN_ASSETS)[number];
export const signInAssetsFromEnv = (env: Record<string, string | undefined>): SignInAssets => {
  const v = (env.SIGN_IN_ASSETS ?? 'classic').trim();
  if (!(SIGN_IN_ASSETS as readonly string[]).includes(v)) throw new Error(`SIGN_IN_ASSETS must be one of ${SIGN_IN_ASSETS.join(', ')}`);
  return v as SignInAssets;
};
/**
 * SIGN_IN_POLICY=password|code (default password = today's methods). code = the owner's "no email + password
 * sign-in unless a code is used": every sign-in is an email code (or Google); no password sign-in at all, and
 * sign-up is email + code. Logto 1.46 cannot add an email-code MFA step to password sign-ins while email-code
 * sign-in is on (sign_in_experiences.email_verification_code_cannot_be_used_for_mfa), so passwords are off.
 * Needs EMAIL=ses|smtp (a verified email is how everyone signs in). Set per env (the job env).
 */
export const SIGN_IN_POLICIES = ['password', 'code'] as const;
export type SignInPolicy = (typeof SIGN_IN_POLICIES)[number];
export const signInPolicyFromEnv = (env: Record<string, string | undefined>): SignInPolicy => {
  const v = (env.SIGN_IN_POLICY ?? 'password').trim();
  if (!(SIGN_IN_POLICIES as readonly string[]).includes(v)) throw new Error(`SIGN_IN_POLICY must be one of ${SIGN_IN_POLICIES.join(', ')}`);
  return v as SignInPolicy;
};
/**
 * TEST_ACCOUNT_EMAIL + TEST_ACCOUNT_DOMAIN (both or neither; default neither = off): the ONE audit / app-store
 * review account. The provisioner makes (or adopts) the Logto user with that primary email, flags it
 * customData.testAccount=true and refuses it if it holds any role (never admin or staff). The fixed sign-in
 * code itself is the Logto fork's (chart app.testAccount, same two values): without the user flag the fork
 * never uses a fixed code. The address must be on the domain (a domain we control).
 */
export type TestAccountInput = { email: string };
export const TEST_ACCOUNT_NAME = 'Test account (audit)';
export const testAccountFromEnv = (env: Record<string, string | undefined>): TestAccountInput | null => {
  const email = (env.TEST_ACCOUNT_EMAIL ?? '').trim().toLowerCase();
  const domain = (env.TEST_ACCOUNT_DOMAIN ?? '').trim().toLowerCase();
  if (!email && !domain) return null;
  if (!email || !domain) throw new Error('TEST_ACCOUNT_EMAIL and TEST_ACCOUNT_DOMAIN are set together or not at all');
  if (!/^[^\s@<>"]+@[^\s@<>"]+$/.test(email) || email.slice(email.lastIndexOf('@') + 1) !== domain) {
    throw new Error('TEST_ACCOUNT_EMAIL must be a bare address on TEST_ACCOUNT_DOMAIN');
  }
  return { email };
};
/**
 * LOGTO_I18N=on|off (default off). on = the sign-in pages in Malay too (Logto has no Malay: custom phrases
 * for ms-MY, ./phrases-ms.ts) and every Logto email in en / ms-MY / zh-CN in the SnatcherSeal email theme
 * (Logto's per-language email templates, ./email-templates.ts; the email connector's own templates become the
 * same English ones). Set per env (the job env). off = phrases and email templates are not read or changed.
 */
export const logtoI18nFromEnv = (env: Record<string, string | undefined>): boolean => {
  const v = (env.LOGTO_I18N ?? 'off').trim();
  if (v !== 'on' && v !== 'off') throw new Error('LOGTO_I18N must be on or off');
  return v === 'on';
};
/** Custom phrases by Logto language tag (Logto's list: Malay is ms-MY). Ours win over the live ones; other keys stay. */
export const CUSTOM_PHRASES: Record<string, Json> = { 'ms-MY': MS_PHRASES };
export type EmailTemplateRow = { languageTag: string; templateType: string; details: { subject: string; content: string; contentType: 'text/html' } };
/** The Logto OSS Management API resource (its only scope is `all`). */
export const DEFAULT_MGMT_RESOURCE = 'https://default.logto.app/api';
export type Creds = Record<(typeof BASE_KEYS)[number], string> & Partial<Record<(typeof ZINC_KEYS)[number], string>>;

type Fetch = (input: string, init?: RequestInit & { tls?: { ca?: string } }) => Promise<Response>;
type Log = (msg: string) => void;
type Json = any;

// ------------------------------------------------------------------ desired state
// Custom JWT claims, verbatim from zinc infra/local/logto/seed.ts: `roles: string[]`.
export const USER_JWT_SCRIPT = `const getCustomJwtClaims = async ({ token, context, environmentVariables, api }) => {
  const roles = ((context && context.user && context.user.roles) || []).map((r) => r.name);
  return { roles };
};`;
export const M2M_JWT_SCRIPT = `const getCustomJwtClaims = async ({ token, context, environmentVariables, api }) => {
  const scopes = String((token && token.scope) || '').split(' ').filter(Boolean);
  return { roles: scopes.includes('tin') ? ['tin'] : [] };
};`;

export const SIGN_IN_MODES = ['SignIn', 'SignInAndRegister', 'Register'] as const;
export type SignInMode = (typeof SIGN_IN_MODES)[number];
/** argon palette "seal" (nitrite.argon src/app/palettes.css): --p-sea light / dark. */
// Terms acceptance lives in Logto (argon's auto-onboarding skips its own /register
// form, which had the Terms/Privacy tick). ManualRegistrationOnly = a NEW user
// must tick "I agree" to sign up (social sign-up included); returning users are
// not asked. Field names and enum checked against Logto 1.46 (GET /api/sign-in-exp
// and its OpenAPI: Automatic | ManualRegistrationOnly | Manual).
export const AGREE_TO_TERMS_POLICY = 'ManualRegistrationOnly';
export type Terms = { termsOfUseUrl: string; privacyPolicyUrl: string; agreeToTermsPolicy: string };

// argon palette "seal": sea #15295A (light) / #C5CAD3 (dark). Dark mode follows the
// visitor's system setting, as the site does.
export const BRAND_COLOR = { primaryColor: '#15295A', isDarkModeEnabled: true, darkPrimaryColor: '#C5CAD3' };

// The hosted sign-in page looks like the site (argon): its seal-face mark and
// favicon (served by argon under <SITE_URL>, so each env uses its own host), its
// fonts (Figtree, Bricolage Grotesque) and its "seal" palette, light and dark.
// Hooks are Logto 1.46's stable logto_* classes and theme variables on
// html[data-theme] body; the page CSP allows https: styles, fonts and images.
export type Branding = { logoUrl: string; darkLogoUrl: string; favicon: string; darkFavicon: string };
export const SIGN_IN_CSS = `@import url('https://fonts.googleapis.com/css2?family=Bricolage+Grotesque:opsz,wght@12..96,700..800&family=Figtree:wght@400..700&display=swap');
html[data-theme=light] body, html[data-theme=dark] body {
  --ss-sans: Figtree, -apple-system, system-ui, 'Segoe UI', Roboto, Arial, sans-serif;
  --ss-display: 'Bricolage Grotesque', Figtree, -apple-system, system-ui, sans-serif;
  --font-body-1: 400 16px/24px var(--ss-sans);
  --font-body-2: 400 15px/22px var(--ss-sans);
  --font-body-3: 400 13px/18px var(--ss-sans);
  --font-label-1: 600 16px/24px var(--ss-sans);
  --font-label-2: 600 15px/22px var(--ss-sans);
  --font-label-3: 600 13px/18px var(--ss-sans);
  --font-title-1: 800 24px/30px var(--ss-display);
  --font-title-2: 800 22px/28px var(--ss-display);
  --font-title-3: 700 18px/24px var(--ss-display);
  --radius: 12px;
}
html[data-theme=light] body {
  --color-bg-body: #fbf5ec;
  --color-bg-float: #fffdf9;
  --color-bg-layer-1: #fffdf9;
  --color-type-primary: #0b1a3a;
  --color-type-secondary: #4f5a72;
  --color-type-link: #15295a;
  --color-line-border: #c5cad3;
  --color-line-divider: #e5ddcf;
}
html[data-theme=dark] body {
  --color-bg-body: #0a1428;
  --color-bg-float: #101c35;
  --color-bg-layer-1: #101c35;
  --color-type-primary: #f7f0e3;
  --color-type-secondary: #a9b3c7;
  --color-type-link: #d9dee8;
  --color-line-border: #33446a;
  --color-line-divider: #22304d;
}
/* page + card: argon's paper, and its sticker card (ink outline + hard offset shadow) */
html[data-theme] body, html[data-theme] body.desktop { background: var(--color-bg-body); }
body.desktop .logto_main-content {
  border: 2px solid var(--color-type-primary);
  box-shadow: 6px 6px 0 0 var(--color-type-primary);
}
/* the mark, then the wordmark (as in the site header), then the title */
.logto_branding-header { display: flex; flex-direction: column; align-items: center; }
.logto_branding-header > :first-child { order: -2; }
.logto_branding-header img { height: 72px; width: auto; max-width: 100%; }
.logto_branding-header::before {
  content: "SnatcherSeal";
  order: -1;
  margin: 4px 0 8px;
  font: 800 28px/1.15 var(--ss-display);
  letter-spacing: -0.01em;
  color: var(--color-type-primary);
}
/* argon's chunky primary button: hard offset shadow, pressed on click */
button[type=submit] { box-shadow: 3px 3px 0 0 var(--color-type-primary); }
button[type=submit]:active { transform: translate(2px, 2px); box-shadow: 1px 1px 0 0 var(--color-type-primary); }
/* dark: the brand fill is light (#C5CAD3, argon's dark "sea"), so its text is ink, as on the site; a busy (Shimmer) button is disabled but keeps that fill, so it keeps the ink */
html[data-theme=dark] button[class*="_primary"]:is(:not(:disabled), [aria-busy="true"]) { color: #0b1a3a; }`;

// SIGN_IN_ASSETS=light: the same look, without the render-blocking @import. An @import in the page's <style> holds
// the first paint until fonts.googleapis.com answers (a new DNS + TLS connection, ~2 s on a slow phone network).
// @font-face rules instead: the browser fetches a face only when text uses it and draws the fallback meanwhile
// (font-display: swap). Latin subset only (English, Malay; Chinese uses the system font, as on the site).
// Bricolage is ONE instance (opsz 24, weight 800: 22 KB) instead of the 12..96 x 700..800 variable range (78 KB),
// so the small title (title-3) uses 800 too. The gstatic URLs are Google's versioned files (v10, v9): if one
// ever went away, the page would simply show the fallback font.
const LATIN = 'U+0000-00FF, U+0131, U+0152-0153, U+02BB-02BC, U+02C6, U+02DA, U+02DC, U+0304, U+0308, U+0329, U+2000-206F, U+20AC, U+2122, U+2191, U+2193, U+2212, U+2215, U+FEFF, U+FFFD';
export const SIGN_IN_FONT_FACES = `@font-face { font-family: 'Bricolage Grotesque'; font-style: normal; font-weight: 800; font-display: swap; src: url('https://fonts.gstatic.com/s/bricolagegrotesque/v10/3y9U6as8bTXq_nANBjzKo3IeZx8z6up5BeSl5jBNz_19PpZJMXuECpwUxJBOm_OJWiaaD30YfKfjZZoLvZvl-Molsg.woff2') format('woff2'); unicode-range: ${LATIN}; }
@font-face { font-family: 'Figtree'; font-style: normal; font-weight: 400 700; font-display: swap; src: url('https://fonts.gstatic.com/s/figtree/v9/_Xms-HUzqDCFdgfMm4S9DQ.woff2') format('woff2'); unicode-range: ${LATIN}; }`;
export const SIGN_IN_CSS_LIGHT = SIGN_IN_CSS.replace(/^@import [^\n]*\n/, `${SIGN_IN_FONT_FACES}\n`).replace(
  '--font-title-3: 700 18px/24px var(--ss-display);',
  '--font-title-3: 800 18px/24px var(--ss-display);',
);

export type AppSpec = {
  key: 'SITE' | 'TIN' | 'HELIUM' | 'ZINC';
  name: string;
  /** app-level sign-in experience display name (shown by Logto for this app) */
  displayName?: string;
  type: 'Traditional' | 'MachineToMachine';
  description: string;
  roles: string[];
  oidc?: { redirectUris: string[]; postLogoutRedirectUris: string[] };
  corsAllowedOrigins?: string[];
  /** privileged: refuse an adopted app that holds roles beyond `roles` */
  exclusive?: boolean;
};
/** Email sign-up (EMAIL=ses|smtp): the connector config and the sign-up/sign-in methods. */
export type EmailSpec = {
  /** false = connector only (EMAIL=connector); true = also require the email (EMAIL=ses|smtp) */
  enforce: boolean;
  testTo: string;
  /** true = EMAIL_REPLACE_CONNECTOR: an existing email connector of ANOTHER provider may be replaced */
  replaceConnector: boolean;
  connector: { connectorId: typeof SES_CONNECTOR_ID; config: SesConfig } | { connectorId: typeof SMTP_CONNECTOR_ID; config: SmtpConfig };
  signUp: Json;
  signIn: Json;
  forgotPasswordMethods: string[];
};
export type Desired = {
  resource: { name: string; indicator: string; scope: { name: string; description: string } };
  /** The Logto Management API resource (built into Logto: never created, only read). */
  mgmtResource: string;
  /** `scopes` = scope names of OUR API resource; `mgmtScopes` = scope names of the Management API resource. */
  /** `exclusive`: privileged role, refuse an adopted one that holds scopes beyond these. */
  roles: { name: string; type: 'User' | 'MachineToMachine'; description: string; scopes: string[]; mgmtScopes?: string[]; exclusive?: boolean }[];
  apps: AppSpec[];
  experience: { signInMode: SignInMode; color: typeof BRAND_COLOR; terms: Terms; branding: Branding; customCss: string };
  /** null = email is off: connectors and sign-up/sign-in methods are left as they are. */
  email: EmailSpec | null;
  /** null = GOOGLE=off: the Google connector and the social settings are left as they are. */
  google: GoogleSpec | null;
  /** null = LOGTO_I18N off: custom phrases and per-language email templates are not touched. */
  i18n: { phrases: Record<string, Json>; emailTemplates: EmailTemplateRow[] } | null;
  /** null = no test account (TEST_ACCOUNT_* unset): no user is made or changed. */
  testAccount: { email: string; name: string } | null;
};

export function desired(
  apiResource: string,
  siteUrl: string,
  signInMode: string = 'SignIn',
  email: EmailInput | null = null,
  opts: {
    mgmtResource?: string;
    zincApp?: boolean;
    google?: GoogleInput | null;
    signInAssets?: SignInAssets;
    signInPolicy?: SignInPolicy;
    testAccount?: TestAccountInput | null;
    i18n?: boolean;
  } = {},
): Desired {
  const mgmtResource = opts.mgmtResource ?? DEFAULT_MGMT_RESOURCE;
  // ZINC_APP=on: the zinc-user-delete role + nitrite-zinc app. Off (the default, prod for now):
  // neither is touched and ZINC_CLIENT_* never appear in the Secret, so the run is a no-op.
  const zinc = opts.zincApp === true;
  const site = siteUrl.replace(/\/+$/, '');
  const light = opts.signInAssets === 'light';
  if (!(SIGN_IN_MODES as readonly string[]).includes(signInMode)) {
    throw new Error(`SIGN_IN_MODE must be one of ${SIGN_IN_MODES.join(', ')}`);
  }
  const policy = opts.signInPolicy ?? 'password';
  // the test user has no username or password: under the password policy Logto would ask it for a username at
  // sign-in, which the fork's read-only guard refuses, locking the account out
  if (opts.testAccount && policy !== 'code') throw new Error('TEST_ACCOUNT_* needs SIGN_IN_POLICY=code');
  if (policy === 'code' && (!email || email.enforce === false)) {
    throw new Error('SIGN_IN_POLICY=code needs EMAIL=ses or EMAIL=smtp (everyone signs in with an email code)');
  }
  return {
    email: email ? emailSpec(email, site, policy, opts.i18n === true) : null,
    i18n: opts.i18n
      ? {
          phrases: CUSTOM_PHRASES,
          emailTemplates: logtoEmailTemplates(site).map((t) => ({
            languageTag: t.languageTag,
            templateType: t.templateType,
            details: { subject: t.subject, content: t.content, contentType: 'text/html' as const },
          })),
        }
      : null,
    testAccount: opts.testAccount ? { email: opts.testAccount.email, name: TEST_ACCOUNT_NAME } : null,
    google: opts.google ? googleSpec(opts.google) : null,
    experience: {
      signInMode: signInMode as SignInMode,
      color: BRAND_COLOR,
      // the site's own pages, per env (from SITE_URL)
      terms: { termsOfUseUrl: `${site}/terms`, privacyPolicyUrl: `${site}/privacy`, agreeToTermsPolicy: AGREE_TO_TERMS_POLICY },
      // light: the mark is drawn 72px tall, so the 192px file is sharp up to ~2.7x; the favicon needs 96px at most
      branding: light
        ? {
            logoUrl: `${site}/brand/logo-192.webp`,
            darkLogoUrl: `${site}/brand/logo-192.webp`,
            favicon: `${site}/brand/logo-96.webp`,
            darkFavicon: `${site}/brand/logo-96.webp`,
          }
        : {
            logoUrl: `${site}/brand/logo-384.webp`,
            darkLogoUrl: `${site}/brand/logo-384.webp`, // the mark reads on dark too
            favicon: `${site}/icon.png`,
            darkFavicon: `${site}/icon.png`,
          },
      customCss: light ? SIGN_IN_CSS_LIGHT : SIGN_IN_CSS,
    },
    resource: {
      name: 'SnatcherSeal API (zinc)',
      indicator: apiResource,
      scope: { name: 'tin', description: 'machine access for tin/helium' },
    },
    mgmtResource,
    roles: [
      { name: 'tin', type: 'MachineToMachine', description: 'machine role for tin/helium (AdminOrTin policy)', scopes: ['tin'] },
      { name: 'admin', type: 'User', description: 'SnatcherSeal admin (OnlyAdmin / AdminOrTin policies)', scopes: [] },
      { name: 'owner', type: 'User', description: 'SnatcherSeal owner: full analysis/P&L history', scopes: [] },
      ...ZINC_ROLES.filter(() => zinc),
    ],
    apps: [
      {
        key: 'SITE',
        name: 'nitrite-site',
        displayName: 'SnatcherSeal',
        type: 'Traditional',
        description: 'SnatcherSeal site (argon)',
        roles: [],
        oidc: { redirectUris: [`${site}/callback`], postLogoutRedirectUris: [site] },
        corsAllowedOrigins: [site],
      },
      { key: 'TIN', name: 'nitrite-tin', type: 'MachineToMachine', description: 'tin ticket robot', roles: ['tin'] },
      { key: 'HELIUM', name: 'nitrite-helium', type: 'MachineToMachine', description: 'helium scraper', roles: ['tin'] },
      ...ZINC_APPS.filter(() => zinc),
    ],
  };
}

/** zinc deletes the Logto user of an erased account (ZINC_APP=on). Privileged: see the header. */
const ZINC_ROLES: Desired['roles'] = [
  {
    name: 'zinc-user-delete',
    type: 'MachineToMachine',
    // Logto OSS has no narrower Management API scope than `all` (see the header)
    description: 'zinc: delete the Logto user of an erased SnatcherSeal account (Management API `all`; zinc only calls DELETE /api/users/{id})',
    scopes: [],
    mgmtScopes: ['all'],
    exclusive: true,
  },
];
const ZINC_APPS: AppSpec[] = [
  {
    key: 'ZINC',
    name: 'nitrite-zinc',
    type: 'MachineToMachine',
    description: 'zinc API: deletes the Logto user when an account is erased',
    roles: ['zinc-user-delete'],
    exclusive: true,
  },
];

// ------------------------------------------------------------------ email (SES)
// Logto's "AWS Direct Mail" connector (packages/connectors/connector-aws-ses,
// id aws-ses-mail). It builds its SES client from a static key only (no default
// credential chain), so it gets the send-only IAM user key from terraform
// (terraform/cluster/ses.tf -> SSM -> ExternalSecret lithium-email -> this Job).
export const SES_CONNECTOR_ID = 'aws-ses-mail';
// Logto's "SMTP" connector (packages/connectors/connector-smtp, id
// simple-mail-transfer-protocol, nodemailer underneath). Config guard (1.46.0):
// host, port, auth {user, pass}, fromEmail, templates [{usageType, contentType,
// subject, content}] (+ optional secure, requireTLS, ...). SMTP has no sandbox
// recipient like the SES simulator, so its test send goes to EMAIL_TEST_TO.
export const SMTP_CONNECTOR_ID = 'simple-mail-transfer-protocol';
type EmailCommon = { from: string; fromName: string; enforce?: boolean; testTo?: string; replaceConnector?: boolean };
export type SesEmailInput = EmailCommon & {
  provider?: 'ses';
  accessKeyId: string;
  secretAccessKey: string;
  region: string;
  /** Delegated sending: the identity owner's SES identity ARN (connector emailAddressIdentityArn) */
  identityArn?: string;
};
export type SmtpEmailInput = EmailCommon & {
  provider: 'smtp';
  host: string;
  port: number;
  username: string;
  password: string;
  /** true = implicit TLS (port 465); false = STARTTLS, which is then REQUIRED (no plaintext fallback) */
  secure: boolean;
};
export type EmailInput = SesEmailInput | SmtpEmailInput;
/** SES mailbox simulator: accepted in the sandbox too, never reaches a person. */
export const SES_SIMULATOR = 'success@simulator.amazonses.com';
export const EMAIL_MODES = ['off', 'connector', 'ses', 'smtp'] as const;
export const EMAIL_PROVIDERS = ['ses', 'smtp'] as const;
type Template = { usageType: string; subject: string; content: string };
export type SesConfig = {
  accessKeyId: string;
  accessKeySecret: string;
  region: string;
  emailAddress: string;
  /** only with SES_IDENTITY_ARN (Logto 1.46 aws-ses-mail: emailAddressIdentityArn -> SESv2 FromEmailAddressIdentityArn) */
  emailAddressIdentityArn?: string;
  templates: Template[];
};
export type SmtpConfig = {
  host: string;
  port: number;
  secure: boolean;
  requireTLS?: true;
  auth: { user: string; pass: string };
  fromEmail: string;
  templates: (Template & { contentType: 'text/html' })[];
};

/** arn:<partition>:ses:<region>:<12 digits>:identity/<id>, region == SES_REGION. Never echoes the ARN. */
export function checkIdentityArn(arn: string, region: string): void {
  const m = /^arn:aws(?:-[a-z]+)*:ses:([a-z0-9-]+):\d{12}:identity\/[^\s/]+$/.exec(arn);
  if (!m) throw new Error('SES_IDENTITY_ARN must look like arn:<partition>:ses:<region>:<12-digit account>:identity/<identity>');
  if (m[1] !== region) throw new Error('SES_IDENTITY_ARN region must equal SES_REGION (delegated sending uses the identity owner\'s regional endpoint)');
}

/** Every usage type Logto 1.46 sends (connector-kit TemplateType). Register,
 *  SignIn, ForgotPassword and Generic are required by the connector. */
const TEMPLATE_TEXT: Record<string, { subject: string; title: string; lead: string; link?: boolean }> = {
  Register: { subject: 'Confirm your email for SnatcherSeal', title: 'Confirm your email', lead: 'Welcome aboard! Enter this code to finish creating your SnatcherSeal account.' },
  SignIn: { subject: 'Your SnatcherSeal sign-in code', title: 'Your sign-in code', lead: 'Enter this code to sign in to SnatcherSeal.' },
  ForgotPassword: { subject: 'Reset your SnatcherSeal password', title: 'Reset your password', lead: 'Enter this code to choose a new password.' },
  BindNewIdentifier: { subject: 'Confirm your email for SnatcherSeal', title: 'Confirm your email', lead: 'Enter this code to add this email to your SnatcherSeal account. We use it to send your tickets and booking updates.' },
  UserPermissionValidation: { subject: 'Your SnatcherSeal security code', title: 'Confirm it is you', lead: 'Enter this code to confirm this change to your SnatcherSeal account.' },
  MfaVerification: { subject: 'Your SnatcherSeal security code', title: 'Your security code', lead: 'Enter this code to finish signing in to SnatcherSeal.' },
  BindMfa: { subject: 'Your SnatcherSeal security code', title: 'Your security code', lead: 'Enter this code to turn on extra sign-in security.' },
  OrganizationInvitation: { subject: "You're invited to SnatcherSeal", title: "You're invited", lead: 'Open the link below to accept the invitation.', link: true },
  Generic: { subject: 'Your SnatcherSeal code', title: 'Your code', lead: 'Here is your SnatcherSeal verification code.' },
};

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

/** Branded HTML (argon palette "seal", like the hosted sign-in page): inline
 *  styles only, table layout, so it renders in Gmail/Outlook. {{code}} / {{link}}
 *  are filled in by Logto. */
export function emailHtml(site: string, t: { title: string; lead: string; link?: boolean }): string {
  const host = new URL(site).host;
  const body = t.link
    ? `<p style="margin:24px 0"><a href="{{link}}" style="display:inline-block;background:#15295A;color:#fbf5ec;text-decoration:none;font-weight:700;padding:12px 22px;border-radius:12px;border:2px solid #0b1a3a">Accept invitation</a></p>`
    : `<p style="margin:24px 0;font-family:'SFMono-Regular',Consolas,'Liberation Mono',Menlo,monospace;font-size:34px;line-height:40px;font-weight:700;letter-spacing:8px;color:#15295A;background:#fbf5ec;border:2px dashed #c5cad3;border-radius:12px;padding:14px 0;text-align:center">{{code}}</p>
<p style="margin:0;color:#4f5a72;font-size:14px;line-height:20px">The code works for 10 minutes. Never share it: SnatcherSeal will never ask you for it.</p>`;
  return `<!doctype html><html><body style="margin:0;padding:0;background:#fbf5ec">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background:#fbf5ec;padding:32px 12px;font-family:Figtree,-apple-system,'Segoe UI',Roboto,Arial,sans-serif;color:#0b1a3a">
<tr><td align="center">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:480px;background:#fffdf9;border:2px solid #0b1a3a;border-radius:16px;box-shadow:6px 6px 0 0 #0b1a3a">
<tr><td style="padding:28px 28px 8px;text-align:center"><img src="${esc(site)}/brand/logo-384.webp" alt="SnatcherSeal" width="72" height="72" style="display:inline-block;width:72px;height:auto;border:0"></td></tr>
<tr><td style="padding:8px 28px 28px">
<h1 style="margin:0 0 12px;font-family:'Bricolage Grotesque',Figtree,Arial,sans-serif;font-size:24px;line-height:30px;font-weight:800;color:#0b1a3a">${esc(t.title)}</h1>
<p style="margin:0;font-size:16px;line-height:24px">${esc(t.lead)}</p>
${body}
</td></tr>
</table>
<p style="margin:20px 0 0;color:#4f5a72;font-size:12px;line-height:18px">Didn't ask for this? You can ignore this email.<br>SnatcherSeal &middot; <a href="${esc(site)}" style="color:#15295A">${esc(host)}</a></p>
</td></tr></table></body></html>`;
}

export function emailSpec(e: EmailInput, site: string, policy: SignInPolicy = 'password', i18n = false): EmailSpec {
  if (!/^[^\s@<>"]+@[^\s@<>"]+$/.test(e.from)) throw new Error('EMAIL_FROM must be a bare address (local@domain)');
  if (/[<>"\r\n]/.test(e.fromName)) throw new Error('EMAIL_FROM_NAME may not hold <, >, " or a line break');
  // LOGTO_I18N=on: the connector's own (fallback) templates are the English ones of the email theme too
  const templates = i18n
    ? logtoEmailTemplates(site)
        .filter((t) => t.languageTag === 'en')
        .map((t) => ({ usageType: t.templateType, subject: t.subject, content: t.content }))
    : Object.entries(TEMPLATE_TEXT).map(([usageType, t]) => ({ usageType, subject: t.subject, content: emailHtml(site, t) }));
  const sender = `${e.fromName} <${e.from}>`;
  let connector: EmailSpec['connector'];
  let testTo: string;
  if (e.provider === 'smtp') {
    if (!e.host || !e.username || !e.password) throw new Error('SMTP host, username and password are required');
    if (!Number.isInteger(e.port) || e.port < 1 || e.port > 65535) throw new Error('SMTP_PORT must be a port number (1-65535)');
    // SMTP has no simulator: the test send goes to a real mailbox the owner names, never a default
    if (!e.testTo || !/^[^\s@<>"]+@[^\s@<>"]+$/.test(e.testTo)) throw new Error('EMAIL=smtp needs EMAIL_TEST_TO (a real mailbox: SMTP has no simulator)');
    testTo = e.testTo;
    connector = {
      connectorId: SMTP_CONNECTOR_ID,
      config: {
        host: e.host,
        port: e.port,
        secure: e.secure,
        // STARTTLS is mandatory unless the connection is TLS from the start: credentials never cross in plaintext
        ...(e.secure ? {} : { requireTLS: true as const }),
        auth: { user: e.username, pass: e.password },
        fromEmail: sender,
        templates: templates.map((t) => ({ ...t, contentType: 'text/html' as const })),
      },
    };
  } else {
    if (e.identityArn) checkIdentityArn(e.identityArn, e.region);
    testTo = e.testTo || SES_SIMULATOR;
    connector = {
      connectorId: SES_CONNECTOR_ID,
      config: {
        accessKeyId: e.accessKeyId,
        accessKeySecret: e.secretAccessKey,
        region: e.region,
        // The connector sends this as FromEmailAddress (IAM pins the address).
        emailAddress: sender,
        // key present ONLY when set, so an unset SES_IDENTITY_ARN leaves today's config byte-for-byte
        ...(e.identityArn ? { emailAddressIdentityArn: e.identityArn } : {}),
        templates,
      },
    };
  }
  return {
    enforce: e.enforce ?? true,
    testTo,
    replaceConnector: e.replaceConnector === true,
    connector,
    ...(policy === 'code'
      ? {
          // SIGN_IN_POLICY=code: an email code is the only way in (besides Google); no passwords.
          // Existing users keep their account: they sign in with the code sent to their verified email.
          signUp: { identifiers: ['email'], password: false, verify: true, secondaryIdentifiers: [] },
          signIn: { methods: [{ identifier: 'email', password: false, verificationCode: true, isPasswordPrimary: false }] },
          forgotPasswordMethods: [],
        }
      : {
          // username + password as before, plus an email that must be verified with a code.
          // A secondary identifier is MANDATORY profile: a user without one (everyone who
          // signed up before) is asked for it at the next sign-in, then continues.
          signUp: { identifiers: ['username'], password: true, verify: true, secondaryIdentifiers: [{ identifier: 'email', verify: true }] },
          signIn: {
            methods: [
              { identifier: 'username', password: true, verificationCode: false, isPasswordPrimary: true },
              { identifier: 'email', password: true, verificationCode: true, isPasswordPrimary: true },
            ],
          },
          forgotPasswordMethods: ['EmailVerificationCode'],
        }),
  };
}

/** EMAIL=connector|ses|smtp -> the input for desired(); EMAIL=off -> null. A missing
 *  key FAILS the run (Argo/Job retries; the sync shows failed): a green sync must
 *  never mean "email asked for but not set up".
 *  EMAIL=ses | smtp: that provider's connector + a mandatory verified email.
 *  EMAIL=connector: connector only, provider = EMAIL_PROVIDER (default ses). */
export function emailFromEnv(env: Record<string, string | undefined>): EmailInput | null {
  const mode = env.EMAIL || 'off';
  if (!(EMAIL_MODES as readonly string[]).includes(mode)) throw new Error(`EMAIL must be one of ${EMAIL_MODES.join(', ')}`);
  if (mode === 'off') return null;
  const asked = (env.EMAIL_PROVIDER ?? '').trim();
  if (asked && !(EMAIL_PROVIDERS as readonly string[]).includes(asked)) throw new Error(`EMAIL_PROVIDER must be one of ${EMAIL_PROVIDERS.join(', ')}`);
  if ((mode === 'ses' || mode === 'smtp') && asked && asked !== mode) throw new Error(`EMAIL=${mode} conflicts with EMAIL_PROVIDER=${asked}`);
  const provider = mode === 'connector' ? asked || 'ses' : mode;
  const replace = (env.EMAIL_REPLACE_CONNECTOR ?? '').trim() || 'false';
  if (replace !== 'true' && replace !== 'false') throw new Error('EMAIL_REPLACE_CONNECTOR must be true or false');
  const common = {
    from: '',
    fromName: env.EMAIL_FROM_NAME || 'SnatcherSeal',
    enforce: mode !== 'connector',
    replaceConnector: replace === 'true',
  };
  // blank or a (whitespace-padded) placeholder counts as missing
  const placeholder = (v: string | undefined) => !v || v.trim() === '' || v.trim() === UNSET;

  if (provider === 'smtp') {
    const host = (env.SMTP_HOST ?? '').trim();
    const user = (env.SMTP_USERNAME ?? '').trim();
    const pass = env.SMTP_PASSWORD ?? '';
    if ([host, user, pass].some(placeholder) || placeholder(env.SMTP_PORT)) {
      throw new Error(`EMAIL=${mode} (smtp) but SMTP_HOST, SMTP_PORT, SMTP_USERNAME or SMTP_PASSWORD is missing or a placeholder (Secret lithium-email must sync): Logto left unchanged`);
    }
    const port = Number(String(env.SMTP_PORT).trim());
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('SMTP_PORT must be a port number (1-65535)');
    const sec = (env.SMTP_SECURE ?? '').trim();
    if (sec && sec !== 'true' && sec !== 'false') throw new Error('SMTP_SECURE must be true (TLS from the start, port 465) or false (STARTTLS)');
    const testTo = (env.EMAIL_TEST_TO ?? '').trim();
    if (!testTo) throw new Error(`EMAIL=${mode} (smtp) needs EMAIL_TEST_TO: SMTP has no simulator, so a real test send needs a real mailbox. Logto left unchanged`);
    return { ...common, provider: 'smtp', from: need(env, 'EMAIL_FROM'), host, port, username: user, password: pass, secure: sec ? sec === 'true' : port === 465, testTo };
  }

  const id = env.SES_ACCESS_KEY_ID ?? '';
  const secret = env.SES_SECRET_ACCESS_KEY ?? '';
  if (!id || !secret || id === UNSET || secret === UNSET) {
    throw new Error(`EMAIL=${mode} but Secret lithium-email has no SES key (terraform email_envs must list this env, then the ExternalSecret must sync): Logto left unchanged`);
  }
  const arn = (env.SES_IDENTITY_ARN ?? '').trim();
  return {
    ...common,
    accessKeyId: id,
    secretAccessKey: secret,
    region: env.SES_REGION || 'ap-southeast-1',
    from: need(env, 'EMAIL_FROM'),
    testTo: env.EMAIL_TEST_TO || SES_SIMULATOR,
    ...(arn ? { identityArn: arn } : {}),
  };
}


// ------------------------------------------------------------------ Google sign-in
// Logto's official Google connector (packages/connectors/connector-google, factory
// id google-universal, target google). Logto builds the redirect URI the browser
// sends to Google from the connector's DB id: <auth host>/callback/<id>. A Logto
// POST /api/connectors takes an optional fixed id, so we create it as `google`
// and the callback is always <auth host>/callback/google
// (the URI registered in the Google OAuth client). A connector made by hand in the
// console gets a random id, hence a different callback: refused below.
export const GOOGLE_FACTORY_ID = 'google-universal';
export const GOOGLE_CONNECTOR_ID = 'google';
export const GOOGLE_TARGET = 'google';
export const GOOGLE_SCOPE = 'openid email profile';
export type GoogleInput = { clientId: string; clientSecret: string };
export type GoogleSpec = { connectorId: typeof GOOGLE_CONNECTOR_ID; factoryId: typeof GOOGLE_FACTORY_ID; target: typeof GOOGLE_TARGET; config: { clientId: string; clientSecret: string; scope: string } };

export function googleSpec(g: GoogleInput): GoogleSpec {
  const clientId = g.clientId.trim();
  const clientSecret = g.clientSecret.trim();
  if (!/^[0-9A-Za-z_.-]+\.apps\.googleusercontent\.com$/.test(clientId)) {
    throw new Error('GOOGLE_CLIENT_ID does not look like a Google OAuth client id (<digits>-<hash>.apps.googleusercontent.com): Logto left unchanged');
  }
  if (!clientSecret || /\s/.test(clientSecret)) throw new Error('GOOGLE_CLIENT_SECRET is empty or holds whitespace: Logto left unchanged');
  return { connectorId: GOOGLE_CONNECTOR_ID, factoryId: GOOGLE_FACTORY_ID, target: GOOGLE_TARGET, config: { clientId, clientSecret, scope: GOOGLE_SCOPE } };
}

/** GOOGLE=on|off (default off) -> the credentials for desired(); off -> null.
 *  `on` with a missing or placeholder credential FAILS the run before Logto is touched
 *  (Argo/Job retries; the sync shows failed): a green sync never means "Google asked for
 *  but not set up". Values are never put in the message. */
export function googleFromEnv(env: Record<string, string | undefined>): GoogleInput | null {
  const mode = (env.GOOGLE ?? 'off').trim();
  if (mode !== 'on' && mode !== 'off') throw new Error('GOOGLE must be on or off');
  if (mode === 'off') return null;
  const clientId = (env.GOOGLE_CLIENT_ID ?? '').trim();
  const clientSecret = (env.GOOGLE_CLIENT_SECRET ?? '').trim();
  if (!clientId || !clientSecret || clientId === UNSET || clientSecret === UNSET) {
    throw new Error('GOOGLE=on but Secret lithium-google has no Google OAuth client (fy SNATCHERSEAL_GOOGLE_CLIENT_ID/_SECRET -> import.ts google -> terraform apply -> ExternalSecret lithium-google must sync): Logto left unchanged');
  }
  return { clientId, clientSecret };
}

/** Deep merge of plain objects: `b` wins; keys only in `a` stay. */
export const deepMerge = (a: Json, b: Json): Json => {
  if (!a || typeof a !== 'object' || Array.isArray(a) || !b || typeof b !== 'object' || Array.isArray(b)) return b;
  const out: Json = { ...a };
  for (const [k, v] of Object.entries(b)) out[k] = deepMerge(a[k], v);
  return out;
};

/** Stable JSON (sorted keys) to compare configs. */
const canon = (v: Json): string =>
  Array.isArray(v) ? `[${v.map(canon).join(',')}]` : v && typeof v === 'object' ? `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canon(v[k])}`).join(',')}}` : JSON.stringify(v ?? null);

// ------------------------------------------------------------------ Logto client
export class HttpError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly status: number,
    detail = '',
  ) {
    // path only (ids are not secret but are kept out of logs anyway: strip them)
    super(`${method} ${redact(path)} -> ${status}${detail ? ` (${detail})` : ''}`);
  }
}
const redact = (p: string) => p.replace(/\/(applications|roles|resources|connectors)\/[^/?]+/g, '/$1/:id');

/** Logto Management API, with page-through listing. */
export class Logto {
  writes = 0;
  constructor(
    private endpoint: string,
    private token: string,
    private fetchFn: Fetch,
  ) {}

  async req(method: string, path: string, body?: unknown, allow: number[] = []): Promise<Json> {
    const r = await this.fetchFn(`${this.endpoint}/api${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
    });
    if (method !== 'GET') this.writes++;
    const txt = await r.text();
    if (!r.ok && !allow.includes(r.status)) {
      // Logto's error body is {code, message}: safe, never holds a secret.
      let code = '';
      try {
        code = String(JSON.parse(txt).code ?? '');
      } catch {}
      throw new HttpError(method, path, r.status, code);
    }
    if (!r.ok) return { __status: r.status };
    return txt ? JSON.parse(txt) : null;
  }

  async list(path: string): Promise<Json[]> {
    const out: Json[] = [];
    const size = 100;
    for (let page = 1; page <= 100; page++) {
      const batch = (await this.req('GET', `${path}${path.includes('?') ? '&' : '?'}page=${page}&page_size=${size}`)) as Json[];
      out.push(...batch);
      if (batch.length < size) return out;
    }
    throw new Error(`GET ${redact(path)}: more than 10000 items, refusing`);
  }
}

/** The writable fields of an app-level sign-in experience (PUT replaces them). */
const pickAppSie = (s: Json) => {
  const out: Json = {};
  for (const k of ['color', 'branding', 'customCss', 'termsOfUseUrl', 'privacyPolicyUrl']) if (s?.[k] != null) out[k] = s[k];
  return out;
};

/** Exactly one item whose `field` equals `value`, or undefined. Two = ambiguous: refuse. */
function one<T extends Json>(items: T[], field: string, value: string, what: string): T | undefined {
  const hits = items.filter((x) => x[field] === value);
  if (hits.length > 1) throw new Error(`${hits.length} ${what} named "${value}" in Logto: ambiguous, fix by hand (delete the extra one)`);
  return hits[0];
}

const sameSet = (a: string[] = [], b: string[] = []) => a.length === b.length && [...a].sort().every((x, i) => x === [...b].sort()[i]);

/** The secret value to hand out: the oldest unexpired one, or a new one. */
async function appSecret(api: Logto, appId: string, now: number, log: Log, name: string): Promise<string> {
  const secrets = (await api.req('GET', `/applications/${appId}/secrets`)) as Json[];
  const valid = secrets
    .filter((s) => s.value && (s.expiresAt == null || s.expiresAt > now))
    .sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
  if (valid.length > 0) return valid[0].value;
  log(`app ${name}: no usable secret, creating one`);
  const created = await api.req('POST', `/applications/${appId}/secrets`, { name: `provisioner-${now}` });
  return created.value;
}

/** Reconcile Logto to `want`. Returns the creds for Secret nitrite-logto-apps. */
export async function reconcile(api: Logto, want: Desired, log: Log, now = Date.now()): Promise<Creds> {
  // 0. email preflight (EMAIL=connector|ses|smtp): READS and the test send only, BEFORE any email
  //    write, so a refusal or a failed test leaves the email settings exactly as they were. For SMTP
  //    (new) it runs FIRST, before any write at all. For SES it runs where it always did (step 5,
  //    after the apps/roles/JWT steps): that order is unchanged. Whenever the connector is
  //    about to change, or the email is about to become mandatory, one real send through the
  //    connector must work first (Logto's connector test route, with the NEW config). SES: it
  //    proves SES accepts this sender, key and IAM (domain verified), not delivery to arbitrary
  //    users (the mailbox simulator works in the sandbox too; sandbox / production access is
  //    checked by hand, RUNBOOK "Email (SES)"). SMTP: it goes to EMAIL_TEST_TO, a real mailbox.
  const email = want.email;
  const methods: Json = {};
  let tested = false;
  let preflighted = false;
  /** the other provider's connector seen by the preflight (null = none): step 5 must see the same */
  let seen: string | null = null;
  /** Logto allows ONE email connector: another provider's is refused unless EMAIL_REPLACE_CONNECTOR. */
  const emailState = async () => {
    const emails = ((await api.req('GET', '/connectors')) as Json[]).filter((c) => c.type === 'Email');
    const other = emails.find((c) => c.connectorId !== email!.connector.connectorId);
    if (other && !email!.replaceConnector) {
      throw new Error(`another email connector (${other.connectorId}) is set up in Logto: remove it by hand, Logto allows one (or opt in to replacing it with EMAIL_REPLACE_CONNECTOR=true, RUNBOOK "Email (SES)")`);
    }
    // Replacing (opted in): the other provider's connector is not "ours" to patch. Logto's POST
    // /connectors swaps the one email connector for the new one in a single step (no gap).
    return { other, cur: other ? undefined : emails[0] };
  };
  const testSend = async () => {
    const smtp = email!.connector.connectorId === SMTP_CONNECTOR_ID;
    try {
      await api.req('POST', `/connectors/${email!.connector.connectorId}/test`, { email: email!.testTo, config: email!.connector.config });
    } catch (e) {
      throw new Error(
        smtp
          ? `SMTP test send failed (${(e as Error).message}): wrong host, port, TLS or credentials, or sender/recipient not allowed? the email connector and sign-up settings were NOT changed`
          : `SES test send failed (${(e as Error).message}): SES domain not verified yet, wrong key or IAM? the email connector and sign-up settings were NOT changed`,
      );
    }
    tested = true;
    log(`${smtp ? 'SMTP' : 'SES'} test send ok (${smtp || email!.testTo !== SES_SIMULATOR ? 'EMAIL_TEST_TO' : 'mailbox simulator'})`);
  };
  const emailPreflight = async () => {
    preflighted = true;
    if (email?.enforce) {
      // EMAIL=off never reads the sign-in experience here: step 6 reads it fresh, as before
      const sie0 = await api.req('GET', '/sign-in-exp');
      for (const k of ['signUp', 'signIn', 'forgotPasswordMethods'] as const) if (canon(sie0[k]) !== canon(email[k])) methods[k] = email[k];
    }
    const { other, cur } = await emailState();
    seen = other?.connectorId ?? null;
    if (!cur || canon(cur.config) !== canon(email!.connector.config) || Object.keys(methods).length > 0) await testSend();
  };
  if (email?.connector.connectorId === SMTP_CONNECTOR_ID) await emailPreflight();

  // 1. API resource + scope
  const resources = await api.list('/resources');
  let res = one(resources, 'indicator', want.resource.indicator, 'API resources');
  if (!res) {
    res = await api.req('POST', '/resources', { name: want.resource.name, indicator: want.resource.indicator });
    log(`created API resource ${want.resource.indicator}`);
  }
  if (!res.isDefault) await api.req('PATCH', `/resources/${res.id}/is-default`, { isDefault: true });
  const scopes = await api.list(`/resources/${res.id}/scopes`);
  let scope = one(scopes, 'name', want.resource.scope.name, 'scopes');
  if (!scope) {
    scope = await api.req('POST', `/resources/${res.id}/scopes`, want.resource.scope);
    log(`created scope ${want.resource.scope.name}`);
  }
  const scopeIds: Record<string, string> = { [scope.name]: scope.id };

  // 1b. Management API scopes a role needs (the resource is Logto's own: read it, never create it)
  const mgmtScopeIds: Record<string, string> = {};
  if (want.roles.some((r) => (r.mgmtScopes ?? []).length > 0)) {
    const mgmt = one(resources, 'indicator', want.mgmtResource, 'API resources');
    if (!mgmt) throw new Error(`Management API resource ${want.mgmtResource} not found in Logto (check MGMT_RESOURCE)`);
    for (const s of await api.list(`/resources/${mgmt.id}/scopes`)) mgmtScopeIds[s.name] = s.id;
    for (const r of want.roles) {
      for (const n of r.mgmtScopes ?? []) {
        if (!mgmtScopeIds[n]) throw new Error(`Management API scope "${n}" (role ${r.name}) not found in Logto`);
      }
    }
  }

  // Applications are read once, up front: an exclusive role's members are checked against them
  // BEFORE the role gets any scope.
  const allApps = await api.list('/applications');
  /** A privileged (exclusive) app is adopted only if this provisioner made it (same description). */
  const refuseForeign = (a: AppSpec, app: Json) => {
    if (a.exclusive && app && app.description !== a.description) {
      throw new Error(`application "${a.name}" exists but was not made by this provisioner (description differs): fix by hand`);
    }
  };

  // 2. roles
  const allRoles = await api.list('/roles');
  const roleIds: Record<string, string> = {};
  for (const r of want.roles) {
    let role = one(allRoles, 'name', r.name, 'roles');
    if (role && role.type !== r.type) throw new Error(`role "${r.name}" exists as ${role.type}, expected ${r.type}: fix by hand`);
    if (!role) {
      role = await api.req('POST', '/roles', { name: r.name, type: r.type, description: r.description });
      log(`created role ${r.name} (${r.type})`);
    }
    roleIds[r.name] = role.id;
    const wantScopes = [...r.scopes.map((s) => scopeIds[s]), ...(r.mgmtScopes ?? []).map((s) => mgmtScopeIds[s])];
    if (wantScopes.length > 0 || r.exclusive) {
      const have = (await api.list(`/roles/${role.id}/scopes`)).map((s: Json) => s.id);
      // a privileged role must hold EXACTLY what we grant: an adopted one with extra scopes is refused
      const extra = have.filter((id: string) => !wantScopes.includes(id));
      if (r.exclusive && extra.length > 0) {
        throw new Error(`role "${r.name}" holds ${extra.length} scope(s) we do not grant: remove them by hand, then rerun`);
      }
      if (r.exclusive) {
        // ...and only the apps we assign it to may hold it: granting a scope to a role that an
        // unrelated app already holds would hand that app the scope too
        const owners = want.apps.filter((a) => a.roles.includes(r.name));
        const allowed: string[] = [];
        for (const a of owners) {
          const app = one(allApps, 'name', a.name, 'applications');
          refuseForeign(a, app);
          if (!app) continue;
          // the owner itself must be clean BEFORE the scope lands: its existing secret would get it at once
          if (app.type !== a.type) throw new Error(`application "${a.name}" exists as ${app.type}, expected ${a.type}: fix by hand`);
          const ownRoles = a.roles.map((n) => (n === r.name ? role.id : one(allRoles, 'name', n, 'roles')?.id)).filter(Boolean);
          const held = (await api.list(`/applications/${app.id}/roles`)).map((x: Json) => x.id);
          const extraRoles = held.filter((id: string) => !ownRoles.includes(id));
          if (a.exclusive && extraRoles.length > 0) {
            throw new Error(`application "${a.name}" holds ${extraRoles.length} role(s) we do not assign: remove them by hand, then rerun`);
          }
          allowed.push(app.id);
        }
        const members = (await api.list(`/roles/${role.id}/applications`)).map((m: Json) => m.id);
        const strangers = members.filter((id: string) => !allowed.includes(id));
        if (strangers.length > 0) {
          throw new Error(`role "${r.name}" is held by ${strangers.length} application(s) we do not assign it to: remove them by hand, then rerun`);
        }
      }
      const need = wantScopes.filter((id) => !have.includes(id));
      if (need.length > 0) {
        await api.req('POST', `/roles/${role.id}/scopes`, { scopeIds: need });
        log(`role ${r.name}: granted ${need.length} scope(s)`);
      }
    }
  }

  // 3. applications
  const creds: Partial<Creds> = {};
  for (const a of want.apps) {
    let app = one(allApps, 'name', a.name, 'applications');
    refuseForeign(a, app);
    if (app && app.type !== a.type) throw new Error(`application "${a.name}" exists as ${app.type}, expected ${a.type}: fix by hand`);
    if (!app) {
      app = await api.req('POST', '/applications', {
        name: a.name,
        type: a.type,
        description: a.description,
        ...(a.oidc ? { oidcClientMetadata: a.oidc } : {}),
        ...(a.corsAllowedOrigins ? { customClientMetadata: { corsAllowedOrigins: a.corsAllowedOrigins } } : {}),
      });
      log(`created application ${a.name} (${a.type})`);
    } else {
      const patch: Json = {};
      const oidc = app.oidcClientMetadata ?? {};
      if (a.oidc && (!sameSet(oidc.redirectUris, a.oidc.redirectUris) || !sameSet(oidc.postLogoutRedirectUris, a.oidc.postLogoutRedirectUris))) {
        patch.oidcClientMetadata = { ...oidc, ...a.oidc };
      }
      const custom = app.customClientMetadata ?? {};
      if (a.corsAllowedOrigins && !sameSet(custom.corsAllowedOrigins, a.corsAllowedOrigins)) {
        patch.customClientMetadata = { ...custom, corsAllowedOrigins: a.corsAllowedOrigins };
      }
      if (Object.keys(patch).length > 0) {
        app = await api.req('PATCH', `/applications/${app.id}`, patch);
        log(`updated application ${a.name}: ${Object.keys(patch).join(', ')}`);
      }
    }
    if (a.roles.length > 0 || a.exclusive) {
      const have = (await api.list(`/applications/${app.id}/roles`)).map((r: Json) => r.id);
      const wantRoles = a.roles.map((n) => roleIds[n]);
      const extra = have.filter((id: string) => !wantRoles.includes(id));
      if (a.exclusive && extra.length > 0) {
        throw new Error(`application "${a.name}" holds ${extra.length} role(s) we do not assign: remove them by hand, then rerun`);
      }
      const need = wantRoles.filter((id) => !have.includes(id));
      if (need.length > 0) {
        await api.req('POST', `/applications/${app.id}/roles`, { roleIds: need });
        log(`application ${a.name}: assigned ${need.length} role(s)`);
      }
    }
    if (a.displayName) {
      const cur = await api.req('GET', `/applications/${app.id}/sign-in-experience`, undefined, [404]);
      if (cur?.displayName !== a.displayName) {
        await api.req('PUT', `/applications/${app.id}/sign-in-experience`, { ...(cur?.__status ? {} : pickAppSie(cur)), displayName: a.displayName });
        log(`application ${a.name}: sign-in display name set`);
      }
    }
    const idKey = a.key === 'SITE' ? 'SITE_APP_ID' : (`${a.key}_CLIENT_ID` as const);
    const secretKey = a.key === 'SITE' ? 'SITE_APP_SECRET' : (`${a.key}_CLIENT_SECRET` as const);
    creds[idKey] = app.id;
    creds[secretKey] = await appSecret(api, app.id, now, log, a.name);
  }

  // 4. custom JWT claims (user access tokens + client-credentials tokens)
  for (const [path, script] of [
    ['access-token', USER_JWT_SCRIPT],
    ['client-credentials', M2M_JWT_SCRIPT],
  ] as const) {
    const cur = await api.req('GET', `/configs/jwt-customizer/${path}`, undefined, [404]);
    if (cur?.script !== script) {
      await api.req('PUT', `/configs/jwt-customizer/${path}`, { script });
      log(`set custom JWT claims (${path})`);
    }
  }

  // 5. email connector (EMAIL=connector|ses|smtp): the WRITE. It must exist BEFORE the sign-up
  //    asks for an email: Logto refuses that sign-up without an email connector. The
  //    refusal of another provider's connector and the test send already happened in
  //    step 0, before any write; the connector list is read again here so a connector
  //    another writer installed meanwhile is refused too (never replaced by accident).
  if (email) {
    if (!preflighted) await emailPreflight(); // SES: here, as always
    const { other, cur } = await emailState();
    if ((other?.connectorId ?? null) !== seen) {
      throw new Error('the email connector changed in Logto while reconciling: nothing was written for it, rerun');
    }
    if (!cur || canon(cur.config) !== canon(email.connector.config)) {
      // Logto changed since step 0 (another writer): never write an untested config, and never run the
      // test after the other writes. Nothing email-related was written; the rerun starts clean.
      if (!tested) throw new Error('the email connector changed in Logto while reconciling: nothing was written for it, rerun');
      if (!cur) {
        await api.req('POST', '/connectors', { connectorId: email.connector.connectorId, config: email.connector.config });
        log(other ? `replaced email connector ${other.connectorId} with ${email.connector.connectorId}` : `created email connector ${email.connector.connectorId}`);
      } else {
        await api.req('PATCH', `/connectors/${cur.id}`, { config: email.connector.config });
        log(`updated email connector ${email.connector.connectorId} (config)`);
      }
    }
  }


  // 5b. Google connector (GOOGLE=on), with the fixed id `google` so Google's
  //    redirect URI is exactly <auth host>/callback/google. It is added to the
  //    sign-in experience's social connectors, with automatic account linking:
  //    a Google identity whose email (Logto's Google connector hands over the
  //    email ONLY when Google says email_verified) equals an existing user's
  //    verified primary email signs in AS that user instead of failing or making
  //    a second account. GOOGLE=off never touches connectors or social settings.
  //    The connector must exist BEFORE the sign-in experience names it (step 6).
  if (want.google) {
    const g = want.google;
    const all = (await api.req('GET', '/connectors')) as Json[];
    const googles = all.filter((c) => c.connectorId === g.factoryId);
    if (googles.length > 1) throw new Error(`${googles.length} Google connectors are set up in Logto: delete the extra ones by hand, Logto allows one`);
    const cur = googles[0];
    if (cur && cur.id !== g.connectorId) {
      throw new Error(`a Google connector with another id is set up in Logto (its callback is /callback/<that id>, not /callback/${g.connectorId}): delete it by hand (console > Connectors > Social), then rerun`);
    }
    const clash = all.find((c) => c.id === g.connectorId && c.connectorId !== g.factoryId);
    if (clash) throw new Error(`a connector with id ${g.connectorId} (${clash.connectorId}) is not the Google connector: delete it by hand, then rerun`);
    if (!cur) {
      await api.req('POST', '/connectors', { id: g.connectorId, connectorId: g.factoryId, config: g.config });
      log(`created Google connector (id ${g.connectorId})`);
    } else if (Object.entries(g.config).some(([k, v]) => cur.config?.[k] !== v)) {
      // our three keys only: any other key set in the console (prompts, one-tap) is kept
      await api.req('PATCH', `/connectors/${cur.id}`, { config: { ...cur.config, ...g.config } });
      log('updated Google connector (config)');
    }
    // the sign-in page's social list + account linking are set in step 6, from its fresh read
  }

  // 6. sign-in experience (tenant-wide): who may sign up, the brand colour, logo,
  //    favicon and CSS, the terms a new user must accept and (EMAIL=ses) the
  //    sign-up/sign-in methods. Only differing fields are patched.
  // read now (fresh): the settings may have moved since step 0; a method change that was NOT
  // test-sent in step 0 is never applied late (rerun instead)
  const sie2 = await api.req('GET', '/sign-in-exp');
  const methods2: Json = {};
  if (email?.enforce) {
    for (const k of ['signUp', 'signIn', 'forgotPasswordMethods'] as const) if (canon(sie2[k]) !== canon(email[k])) methods2[k] = email[k];
  }
  if (Object.keys(methods2).length > 0 && !tested) {
    throw new Error('the sign-in experience changed in Logto while reconciling: sign-up methods were NOT changed, rerun');
  }
  const sPatch: Json = { ...methods2 };
  if (want.google) {
    // other social targets stay, in order; Google is appended once (not an email method: no test-send guard)
    const targets: string[] = sie2.socialSignInConnectorTargets ?? [];
    if (!targets.includes(want.google.target)) sPatch.socialSignInConnectorTargets = [...targets, want.google.target];
    if (sie2.socialSignIn?.automaticAccountLinking !== true) sPatch.socialSignIn = { ...(sie2.socialSignIn ?? {}), automaticAccountLinking: true };
  }
  if (sie2.signInMode !== want.experience.signInMode) sPatch.signInMode = want.experience.signInMode;
  const c = sie2.color ?? {};
  if (Object.entries(want.experience.color).some(([k, v]) => String(c[k]).toLowerCase() !== String(v).toLowerCase())) {
    sPatch.color = want.experience.color;
  }
  for (const [k, v] of Object.entries(want.experience.terms)) if (sie2[k] !== v) sPatch[k] = v;
  const b = sie2.branding ?? {};
  if (Object.entries(want.experience.branding).some(([k, v]) => b[k] !== v)) sPatch.branding = want.experience.branding;
  if (sie2.customCss !== want.experience.customCss) sPatch.customCss = want.experience.customCss;
  if (Object.keys(sPatch).length > 0) {
    const saved = await api.req('PATCH', '/sign-in-exp', sPatch);
    // Logto SILENTLY drops a social target whose connector it does not see (no error), so a
    // green PATCH is not proof: read the saved settings back, or the sync would be green
    // with Google not on the sign-in page.
    if (want.google) {
      const kept: string[] = saved?.socialSignInConnectorTargets ?? [];
      if (!kept.includes(want.google.target) || saved?.socialSignIn?.automaticAccountLinking !== true) {
        throw new Error('Logto did not keep Google on the sign-in page / account linking (connector missing or not seen?): rerun after checking Connectors in the console');
      }
    }
    log(`sign-in experience: set ${Object.keys(sPatch).join(', ')}${sPatch.signInMode ? ` (mode ${sPatch.signInMode})` : ''}`);
  }

  // 7. the test account (TEST_ACCOUNT_*): one user, flagged customData.testAccount=true, never any role.
  //    Logto's exact email search is case-insensitive. Off = no user is read or changed.
  if (want.testAccount) {
    const t = want.testAccount;
    const found = (await api.req('GET', `/users?search.primaryEmail=${encodeURIComponent(t.email)}&mode.primaryEmail=exact`)) as Json[];
    if (found.length > 1) throw new Error(`${found.length} users have the test account's email: fix by hand`);
    let user = found[0];
    if (!user) {
      user = await api.req('POST', '/users', { primaryEmail: t.email, name: t.name });
      log('created the test account user');
    }
    // read-only from sign-in (Logto fork): a password or a linked identity means someone changed it by hand
    if (user.hasPassword === true || Object.keys(user.identities ?? {}).length > 0) {
      throw new Error('the test account user has a password or a linked social identity: a test account signs in by code only; remove them by hand (console)');
    }
    const roles = (await api.req('GET', `/users/${user.id}/roles`)) as Json[];
    if (roles.length > 0) throw new Error(`the test account user holds ${roles.length} role(s): a test account is never admin or staff; remove them by hand`);
    if (user.customData?.testAccount !== true) {
      await api.req('PATCH', `/users/${user.id}/custom-data`, { customData: { ...(user.customData ?? {}), testAccount: true } });
      log('test account user: flagged customData.testAccount');
    }
  }

  // 8. LOGTO_I18N: custom phrases (deep-merged: ours win, keys set elsewhere stay) and the per-language
  //    email templates (only the changed ones are written). Off = neither is read.
  if (want.i18n) {
    for (const [lang, ours] of Object.entries(want.i18n.phrases)) {
      const cur = await api.req('GET', `/custom-phrases/${lang}`, undefined, [404]);
      const live = cur?.__status ? {} : (cur?.translation ?? {});
      const merged = deepMerge(live, ours);
      if (canon(merged) !== canon(live)) {
        await api.req('PUT', `/custom-phrases/${lang}`, merged);
        log(`custom phrases ${lang}: set`);
      }
    }
    const live = (await api.req('GET', '/email-templates')) as Json[];
    const key = (t: { languageTag: string; templateType: string }) => `${t.languageTag}/${t.templateType}`;
    const have = new Map(live.map((t) => [key(t), t]));
    const changed = want.i18n.emailTemplates.filter((t) => {
      const h = have.get(key(t));
      return !h || h.details?.subject !== t.details.subject || h.details?.content !== t.details.content || h.details?.contentType !== t.details.contentType;
    });
    if (changed.length > 0) {
      await api.req('PUT', '/email-templates', { templates: changed });
      log(`email templates: set ${changed.length}`);
    }
  }

  for (const k of keysFor(want.apps.some((a) => a.key === 'ZINC'))) if (!creds[k]) throw new Error(`internal: ${k} not resolved`);
  return creds as Creds;
}

// ------------------------------------------------------------------ token + wait
export async function waitForLogto(endpoint: string, fetchFn: Fetch, log: Log, tries = 60, delayMs = 5000): Promise<void> {
  for (let i = 1; i <= tries; i++) {
    try {
      const r = await fetchFn(`${endpoint}/oidc/.well-known/openid-configuration`, { signal: AbortSignal.timeout(10_000) });
      if (r.ok) return;
    } catch {}
    if (i % 6 === 1) log(`waiting for Logto (${i}/${tries})`);
    await Bun.sleep(delayMs);
  }
  throw new Error(`Logto not reachable at ${endpoint} after ${tries} tries`);
}

/** client_credentials token for the Management API. Retries: the bootstrap M2M may land a moment late. */
export async function mgmtToken(
  endpoint: string,
  clientId: string,
  clientSecret: string,
  mgmtResource: string,
  fetchFn: Fetch,
  log: Log,
  tries = 30,
  delayMs = 10_000,
): Promise<string> {
  let last = '';
  for (let i = 1; i <= tries; i++) {
    const r = await fetchFn(`${endpoint}/oidc/token`, {
      method: 'POST',
      headers: {
        'content-type': 'application/x-www-form-urlencoded',
        authorization: `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`,
      },
      body: new URLSearchParams({ grant_type: 'client_credentials', resource: mgmtResource, scope: 'all' }),
      signal: AbortSignal.timeout(15_000),
    });
    if (r.ok) {
      const t = (await r.json()) as Json;
      if (typeof t.access_token === 'string') return t.access_token;
      last = 'no access_token in the response';
    } else {
      let code = '';
      try {
        code = String(((await r.json()) as Json).error ?? '');
      } catch {}
      last = `status ${r.status}${code ? ` ${code}` : ''}`;
    }
    if (i < tries) {
      log(`Management API token not yet (${last}); is the lithium-bootstrap-m2m Job done? retry ${i}/${tries}`);
      await Bun.sleep(delayMs);
    }
  }
  throw new Error(`no Management API token for the bootstrap M2M: ${last}`);
}

// ------------------------------------------------------------------ Kubernetes
export class NotFound extends Error {}
/** 409 on a write guarded by resourceVersion: someone changed the object since we read it. */
export class Conflict extends Error {}

/** Minimal in-cluster Kubernetes API client (service account token). */
export class Kube {
  constructor(
    private base: string,
    private token: string,
    readonly ns: string,
    private fetchFn: Fetch,
    private ca?: string,
  ) {}

  private async call(method: string, path: string, body?: unknown, contentType = 'application/merge-patch+json'): Promise<Response> {
    return this.fetchFn(`${this.base}${path}`, {
      method,
      headers: { authorization: `Bearer ${this.token}`, accept: 'application/json', ...(body ? { 'content-type': contentType } : {}) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(30_000),
      ...(this.ca ? { tls: { ca: this.ca } } : {}),
    });
  }

  /** Decoded data + annotations of a Secret. */
  async getSecret(name: string): Promise<{ data: Record<string, string>; annotations: Record<string, string>; resourceVersion?: string }> {
    const r = await this.call('GET', `/api/v1/namespaces/${this.ns}/secrets/${name}`);
    if (r.status === 404) throw new NotFound(`Secret ${name} not found`);
    if (!r.ok) throw new Error(`GET secret ${name} -> ${r.status}`);
    const s = (await r.json()) as Json;
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries((s.data ?? {}) as Record<string, string>)) out[k] = Buffer.from(v, 'base64').toString('utf8');
    return { data: out, annotations: (s.metadata?.annotations ?? {}) as Record<string, string>, resourceVersion: s.metadata?.resourceVersion };
  }

  /** Create an Opaque Secret (409 = someone made it meanwhile: fine). Returns false on 409. */
  async createSecret(name: string, values: Record<string, string>, labels: Record<string, string>): Promise<boolean> {
    const data: Record<string, string> = {};
    for (const [k, v] of Object.entries(values)) data[k] = Buffer.from(v, 'utf8').toString('base64');
    const r = await this.call(
      'POST',
      `/api/v1/namespaces/${this.ns}/secrets?fieldManager=lithium-provisioner`,
      { apiVersion: 'v1', kind: 'Secret', type: 'Opaque', metadata: { name, namespace: this.ns, labels }, data },
      'application/json',
    );
    if (r.status === 409) return false;
    if (!r.ok) throw new Error(`POST secret ${name} -> ${r.status}`);
    return true;
  }

  /** Merge-patch data and/or annotations (an annotation value null removes it). With
   *  `resourceVersion` the patch only applies to that exact version (else Conflict). */
  async patchSecret(
    name: string,
    values?: Record<string, string>,
    annotations?: Record<string, string | null>,
    resourceVersion?: string,
  ): Promise<void> {
    const body: Json = {};
    if (values) {
      body.data = {};
      for (const [k, v] of Object.entries(values)) body.data[k] = Buffer.from(v, 'utf8').toString('base64');
    }
    if (annotations || resourceVersion) body.metadata = { ...(annotations ? { annotations } : {}), ...(resourceVersion ? { resourceVersion } : {}) };
    const r = await this.call('PATCH', `/api/v1/namespaces/${this.ns}/secrets/${name}?fieldManager=lithium-provisioner`, body);
    if (r.status === 409 && resourceVersion) throw new Conflict(`Secret ${name} changed since it was read`);
    if (!r.ok) throw new Error(`PATCH secret ${name} -> ${r.status}`);
  }

  /** ESO "force-sync" annotation. false = that ExternalSecret does not exist (app not synced yet). */
  async forceSync(es: string, stamp: string): Promise<boolean> {
    const r = await this.call(
      'PATCH',
      `/apis/external-secrets.io/v1/namespaces/${this.ns}/externalsecrets/${es}?fieldManager=lithium-provisioner`,
      { metadata: { annotations: { 'force-sync': stamp } } },
    );
    if (r.status === 404) return false;
    if (!r.ok) throw new Error(`PATCH externalsecret ${es} -> ${r.status}`);
    return true;
  }
}

/** Argo CD annotations a Secret it rendered before still carries (tracking = annotation). */
export const ARGO_ANNOTATIONS = ['argocd.argoproj.io/tracking-id', 'argocd.argoproj.io/sync-wave', 'argocd.argoproj.io/sync-options'];
export const SECRET_LABELS = {
  'durian.cloud/landscape': 'raichu',
  'durian.cloud/platform': 'nitrite',
  'durian.cloud/service': 'lithium',
  'durian.cloud/module': 'provisioner',
};

/** The Secret exists afterwards. Missing: create it with "__UNSET__" everywhere.
 *  Present: NEVER change a value it holds. Only a KEY it lacks (added by a newer release,
 *  e.g. ZINC_CLIENT_*) is added as "__UNSET__", so a consumer ExternalSecret that names it
 *  does not fail; and Argo's tracking is dropped if it is still there. */
export async function ensureSecret(
  kube: Kube,
  name: string,
  log: Log,
  keys: readonly Key[] = BASE_KEYS,
): Promise<'created' | 'untracked' | 'filled' | 'present'> {
  // Every write is guarded by the resourceVersion just read (a 409 = someone wrote in between:
  // re-read and recompute), so a key the provisioner filled meanwhile is never reset to "__UNSET__".
  for (let attempt = 1; attempt <= 5; attempt++) {
    let cur;
    try {
      cur = await kube.getSecret(name);
    } catch (e) {
      if (!(e instanceof NotFound)) throw e;
      const made = await kube.createSecret(name, Object.fromEntries(keys.map((k) => [k, UNSET])), SECRET_LABELS);
      if (made) {
        log(`Secret ${name} created with "__UNSET__" placeholders`);
        return 'created';
      }
      log(`Secret ${name} appeared meanwhile; re-reading it`);
      continue;
    }
    const argo = ARGO_ANNOTATIONS.filter((a) => a in cur.annotations);
    const missing = keys.filter((k) => !(k in cur.data));
    if (argo.length === 0 && missing.length === 0) return 'present';
    try {
      await kube.patchSecret(
        name,
        missing.length > 0 ? Object.fromEntries(missing.map((k) => [k, UNSET])) : undefined,
        argo.length > 0 ? Object.fromEntries(argo.map((a) => [a, null])) : undefined,
        cur.resourceVersion,
      );
    } catch (e) {
      if (!(e instanceof Conflict)) throw e;
      log(`Secret ${name} changed meanwhile; re-reading it`);
      continue;
    }
    if (missing.length > 0) log(`Secret ${name}: added missing key(s) ${missing.join(', ')} as "__UNSET__"; existing values untouched`);
    if (argo.length > 0) {
      log(`Secret ${name}: dropped Argo CD tracking (${argo.join(', ')}); its data is untouched`);
      return 'untracked';
    }
    return 'filled';
  }
  throw new Error(`Secret ${name} kept changing while being seeded (5 tries); rerun`);
}

/** Annotation on the creds Secret: consumers whose force-sync is still owed. Written in
 *  the SAME patch as the new values, cleared per consumer only after its force-sync
 *  worked, so a failed run (Job retry, next sync) finishes the delivery. */
export const PENDING = 'durian.cloud/pending-force-sync';

/** Write the creds if they differ; force-sync the consumers on a change or when owed. */
export async function deliver(
  kube: Kube,
  secretName: string,
  creds: Creds,
  consumers: string[],
  log: Log,
  stamp = String(Math.floor(Date.now() / 1000)),
): Promise<{ changed: string[]; synced: string[] }> {
  const cur = await kube.getSecret(secretName);
  // only the keys this run manages (ZINC_CLIENT_* only with ZINC_APP=on)
  const changed = (Object.keys(creds) as Key[]).filter((k) => cur.data[k] !== creds[k]);
  let pending = (cur.annotations[PENDING] ?? '').split(',').filter(Boolean);
  if (changed.length > 0) {
    pending = [...new Set([...pending, ...consumers])];
    await kube.patchSecret(secretName, creds, { [PENDING]: pending.join(',') });
    log(`Secret ${secretName}: wrote ${changed.join(', ')}`);
  } else if (pending.length === 0) {
    log(`Secret ${secretName} already up to date`);
    return { changed, synced: [] };
  } else {
    log(`Secret ${secretName} up to date; finishing owed force-syncs: ${pending.join(', ')}`);
  }
  const synced: string[] = [];
  const failed: string[] = [];
  let firstError = '';
  for (const es of pending) {
    try {
      if (await kube.forceSync(es, stamp)) synced.push(es);
      else log(`externalsecret ${es} not there yet (app not synced): it reads the Secret when it is`);
    } catch (e) {
      failed.push(es);
      firstError ||= (e as Error).message;
    }
  }
  await kube.patchSecret(secretName, undefined, { [PENDING]: failed.length > 0 ? failed.join(',') : null });
  if (synced.length > 0) log(`force-synced externalsecrets: ${synced.join(', ')} (Reloader rolls zinc/argon; tin is never rolled automatically)`);
  if (failed.length > 0) throw new Error(`force-sync failed for ${failed.join(', ')} (kept as owed; a rerun finishes it): ${firstError}`);
  return { changed, synced };
}

// ------------------------------------------------------------------ main
function need(env: Record<string, string | undefined>, k: string): string {
  const v = env[k];
  if (!v) throw new Error(`env ${k} is required`);
  return v;
}

function kubeFromEnv(env: Record<string, string | undefined>, fetchFn: Fetch): Kube {
  const sa = env.SA_DIR || '/var/run/secrets/kubernetes.io/serviceaccount';
  return new Kube(
    env.KUBE_API || `https://${need(env, 'KUBERNETES_SERVICE_HOST')}:${env.KUBERNETES_SERVICE_PORT || '443'}`,
    readFileSync(`${sa}/token`, 'utf8').trim(),
    env.NAMESPACE || readFileSync(`${sa}/namespace`, 'utf8').trim(),
    fetchFn,
    readFileSync(`${sa}/ca.crt`, 'utf8'),
  );
}

export async function main(
  env: Record<string, string | undefined> = process.env,
  fetchFn: Fetch = fetch,
  log: Log = (m) => console.log(`[provision] ${m}`),
  mode: string = process.argv[2] ?? 'provision',
): Promise<void> {
  const target = env.TARGET_SECRET || 'nitrite-logto-apps';
  if (mode === 'seed') {
    await ensureSecret(kubeFromEnv(env, fetchFn), target, log, keysFor(zincAppFromEnv(env)));
    log('done (seed)');
    return;
  }
  if (mode !== 'provision') throw new Error(`unknown mode "${mode}" (seed | provision)`);
  const endpoint = (env.LOGTO_ENDPOINT || 'http://lithium').replace(/\/+$/, '');
  const mgmtResource = env.MGMT_RESOURCE || DEFAULT_MGMT_RESOURCE;
  const zincApp = zincAppFromEnv(env);
  const want = desired(need(env, 'API_RESOURCE'), need(env, 'SITE_URL'), env.SIGN_IN_MODE || 'SignIn', emailFromEnv(env), {
    mgmtResource,
    zincApp,
    google: googleFromEnv(env),
    signInAssets: signInAssetsFromEnv(env),
    signInPolicy: signInPolicyFromEnv(env),
    testAccount: testAccountFromEnv(env),
    i18n: logtoI18nFromEnv(env),
  });
  await waitForLogto(endpoint, fetchFn, log);
  const token = await mgmtToken(
    endpoint,
    need(env, 'LOGTO_M2M_APP_ID'),
    need(env, 'LOGTO_M2M_APP_SECRET'),
    mgmtResource,
    fetchFn,
    log,
  );
  const api = new Logto(endpoint, token, fetchFn);
  const creds = await reconcile(api, want, log);
  log(`Logto reconciled (${api.writes} write(s))`);

  const kube = kubeFromEnv(env, fetchFn);
  await ensureSecret(kube, target, log, keysFor(zincApp)); // normally made by the seed hook already
  await deliver(kube, target, creds, (env.CONSUMERS || 'zinc,argon,tin,helium').split(',').filter(Boolean), log);
  log('done');
}

if (import.meta.main) {
  main().catch((e) => {
    console.error(`[provision] FAILED: ${(e as Error).message}`);
    process.exit(1);
  });
}
