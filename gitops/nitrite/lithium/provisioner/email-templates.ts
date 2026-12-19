/** Logto code emails: zinc's header/body/footer structure in argon's current seal theme.
 * Sources: zinc App/Templates/Email/emails/lib/{layout,header,footer,call-to-action}.tsx;
 * argon src/app/{palettes,globals}.css. Keep styles inline and layout in tables.
 * Zinc's booking marketing claims and placeholder support contacts do not apply here.
 */
// Hi-res email seal (argon PR 96): 288x288 PNG, shown at 96x96 (3x). PNG, not WebP: Outlook desktop has no WebP;
// its transparent palette entry is the header navy, so clients that drop alpha show no black corners.
export const EMAIL_SEAL_PATH = '/brand/email/seal@3x.png';
export const EMAIL_LANGS = ['en', 'ms-MY', 'zh-CN'] as const;

type Language = (typeof EMAIL_LANGS)[number];
const USAGE_TYPES = [
  'Register', 'SignIn', 'ForgotPassword', 'BindNewIdentifier', 'UserPermissionValidation',
  'MfaVerification', 'BindMfa', 'OrganizationInvitation', 'Generic',
] as const;
type UsageType = (typeof USAGE_TYPES)[number];
type Copy = { subject: string; title: string; lead: string };

const TEXT: Record<Language, Record<UsageType, Copy>> = {
  en: {
    Register: { subject: 'Confirm your email for SnatcherSeal', title: 'Confirm your email', lead: 'Welcome aboard! Enter this code to finish creating your SnatcherSeal account.' },
    SignIn: { subject: 'Your SnatcherSeal sign-in code', title: 'Your sign-in code', lead: 'Enter this code to sign in to SnatcherSeal.' },
    ForgotPassword: { subject: 'Reset your SnatcherSeal password', title: 'Reset your password', lead: 'Enter this code to choose a new password.' },
    BindNewIdentifier: { subject: 'Confirm your email for SnatcherSeal', title: 'Confirm your email', lead: 'Enter this code to add this email to your SnatcherSeal account. We use it to send your tickets and booking updates.' },
    UserPermissionValidation: { subject: 'Your SnatcherSeal security code', title: 'Confirm it is you', lead: 'Enter this code to confirm this change to your SnatcherSeal account.' },
    MfaVerification: { subject: 'Your SnatcherSeal security code', title: 'Your security code', lead: 'Enter this code to finish signing in to SnatcherSeal.' },
    BindMfa: { subject: 'Your SnatcherSeal security code', title: 'Your security code', lead: 'Enter this code to turn on extra sign-in security.' },
    OrganizationInvitation: { subject: "You're invited to SnatcherSeal", title: "You're invited", lead: 'Open the link below to accept the invitation.' },
    Generic: { subject: 'Your SnatcherSeal code', title: 'Your code', lead: 'Here is your SnatcherSeal verification code.' },
  },
  'ms-MY': {
    Register: { subject: 'Sahkan e-mel anda untuk SnatcherSeal', title: 'Sahkan e-mel anda', lead: 'Selamat datang! Masukkan kod ini untuk melengkapkan pendaftaran akaun SnatcherSeal anda.' },
    SignIn: { subject: 'Kod log masuk SnatcherSeal anda', title: 'Kod log masuk anda', lead: 'Masukkan kod ini untuk log masuk ke SnatcherSeal.' },
    ForgotPassword: { subject: 'Tetapkan semula kata laluan SnatcherSeal anda', title: 'Tetapkan semula kata laluan', lead: 'Masukkan kod ini untuk memilih kata laluan baharu.' },
    BindNewIdentifier: { subject: 'Sahkan e-mel anda untuk SnatcherSeal', title: 'Sahkan e-mel anda', lead: 'Masukkan kod ini untuk menambah e-mel ini pada akaun SnatcherSeal anda. Kami akan menghantar tiket dan maklumat terkini tempahan anda ke alamat ini.' },
    UserPermissionValidation: { subject: 'Kod keselamatan SnatcherSeal anda', title: 'Sahkan identiti anda', lead: 'Masukkan kod ini untuk mengesahkan perubahan pada akaun SnatcherSeal anda.' },
    MfaVerification: { subject: 'Kod keselamatan SnatcherSeal anda', title: 'Kod keselamatan anda', lead: 'Masukkan kod ini untuk melengkapkan log masuk ke SnatcherSeal.' },
    BindMfa: { subject: 'Kod keselamatan SnatcherSeal anda', title: 'Kod keselamatan anda', lead: 'Masukkan kod ini untuk mengaktifkan perlindungan tambahan semasa log masuk.' },
    OrganizationInvitation: { subject: 'Anda dijemput ke SnatcherSeal', title: 'Anda dijemput!', lead: 'Buka pautan di bawah untuk menerima jemputan.' },
    Generic: { subject: 'Kod SnatcherSeal anda', title: 'Kod anda', lead: 'Ini kod pengesahan SnatcherSeal anda.' },
  },
  'zh-CN': {
    Register: { subject: '验证您的 SnatcherSeal 邮箱', title: '验证您的邮箱', lead: '欢迎加入！请输入此验证码，完成 SnatcherSeal 账号注册。' },
    SignIn: { subject: '您的 SnatcherSeal 登录验证码', title: '您的登录验证码', lead: '请输入此验证码，登录 SnatcherSeal。' },
    ForgotPassword: { subject: '重设您的 SnatcherSeal 密码', title: '重设密码', lead: '请输入此验证码，设置新密码。' },
    BindNewIdentifier: { subject: '验证您的 SnatcherSeal 邮箱', title: '验证您的邮箱', lead: '请输入此验证码，将此邮箱添加到您的 SnatcherSeal 账号。我们会通过此邮箱发送车票和预订动态。' },
    UserPermissionValidation: { subject: '您的 SnatcherSeal 安全验证码', title: '确认是您本人', lead: '请输入此验证码，确认对 SnatcherSeal 账号的这项更改。' },
    MfaVerification: { subject: '您的 SnatcherSeal 安全验证码', title: '您的安全验证码', lead: '请输入此验证码，完成 SnatcherSeal 登录。' },
    BindMfa: { subject: '您的 SnatcherSeal 安全验证码', title: '您的安全验证码', lead: '请输入此验证码，为登录开启额外安全保护。' },
    OrganizationInvitation: { subject: '邀您加入 SnatcherSeal', title: '您收到了一份邀请', lead: '请打开下方链接，接受邀请。' },
    Generic: { subject: '您的 SnatcherSeal 验证码', title: '您的验证码', lead: '这是您的 SnatcherSeal 验证码。' },
  },
};

const LABELS: Record<Language, {
  tagline: string; accept: string; expiry: string; safetyTitle: string; safety: string;
  invitationSafety: string; ignore: string; help: string; helpText: string; visit: string;
  policies: string; privacy: string; terms: string; rights: string; transactional: string;
}> = {
  en: {
    tagline: 'Never miss a KTMB train ticket', accept: 'Accept invitation', expiry: 'This code works for 10 minutes.',
    safetyTitle: 'Keep your account safe', safety: 'Never share this code. SnatcherSeal will never ask you for it.',
    invitationSafety: 'Keep this invitation private. Only accept it if you recognise the sender.',
    ignore: "Didn't ask for this? You can ignore this email.", help: 'Need Help?',
    helpText: 'Visit SnatcherSeal for help with your account.', visit: 'Visit SnatcherSeal',
    policies: 'Policies', privacy: 'Privacy', terms: 'Terms', rights: 'All rights reserved.',
    transactional: 'This is an account security email from SnatcherSeal.',
  },
  'ms-MY': {
    tagline: 'Jangan terlepas tiket tren KTMB', accept: 'Terima jemputan', expiry: 'Kod ini sah selama 10 minit.',
    safetyTitle: 'Lindungi akaun anda', safety: 'Jangan kongsi kod ini dengan sesiapa. SnatcherSeal tidak akan meminta kod ini daripada anda.',
    invitationSafety: 'Jangan kongsi jemputan ini. Terima hanya jika anda mengenali pengirimnya.',
    ignore: 'Tidak membuat permintaan ini? Abaikan sahaja e-mel ini.', help: 'Perlukan bantuan?',
    helpText: 'Layari SnatcherSeal untuk bantuan berkaitan akaun anda.', visit: 'Layari SnatcherSeal',
    policies: 'Dasar', privacy: 'Privasi', terms: 'Terma', rights: 'Hak cipta terpelihara.',
    transactional: 'Ini e-mel keselamatan akaun daripada SnatcherSeal.',
  },
  'zh-CN': {
    tagline: 'KTMB 火车票，不再错过', accept: '接受邀请', expiry: '此验证码在 10 分钟内有效。',
    safetyTitle: '保护您的账号安全', safety: '请勿向任何人透露此验证码。SnatcherSeal 绝不会向您索取验证码。',
    invitationSafety: '请勿转发此邀请。只有在您认识发件人时才接受邀请。',
    ignore: '如果这不是您发起的请求，请忽略此邮件。', help: '需要帮助？',
    helpText: '请前往 SnatcherSeal 获取账号帮助。', visit: '前往 SnatcherSeal',
    policies: '政策', privacy: '隐私', terms: '条款', rights: '保留所有权利。',
    transactional: '这是一封来自 SnatcherSeal 的账号安全邮件。',
  },
};

const escapeHtml = (value: string): string => value
  .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;').replace(/'/g, '&#39;');

// Installed fonts are used where available; email clients generally block webfonts.
const BODY_FONT = "Figtree,-apple-system,'Segoe UI','PingFang SC','Microsoft YaHei','Noto Sans CJK SC',Arial,sans-serif";
const HEADING_FONT = `'Bricolage Grotesque',${BODY_FONT}`;

function emailHtml(site: string, language: Language, usage: UsageType): string {
  const text = TEXT[language][usage];
  const labels = LABELS[language];
  const e = escapeHtml;
  const invitation = usage === 'OrganizationInvitation';
  // {{link}} is a Logto-owned substitution, never an input from the caller.
  const action = invitation
    ? `<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td align="center" style="padding:32px 0"><table role="presentation" cellpadding="0" cellspacing="0"><tr><td bgcolor="#15295a" style="background-color:#15295a;border:2px solid #0b1a3a;border-radius:12px;text-align:center;mso-padding-alt:16px 28px"><a href="{{link}}" style="display:inline-block;padding:16px 28px;font-size:18px;line-height:24px;font-weight:700;color:#fbf5ec;text-decoration:none">${e(labels.accept)}</a></td></tr></table></td></tr></table>`
    : `<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="margin:24px 0"><tr><td align="center" bgcolor="#fbf5ec" style="background-color:#fbf5ec;padding:18px 8px;border:2px dashed #c5cad3;border-radius:12px;color:#15295a;font-family:Consolas,'Liberation Mono',Menlo,monospace;font-size:34px;font-weight:700;line-height:44px;letter-spacing:6px;white-space:nowrap;direction:ltr">{{code}}</td></tr></table><p style="margin:0 0 24px;font-size:14px;line-height:22px;color:#4f5a72">${e(labels.expiry)}</p>`;
  const legalLinks = [
    ['/policy', labels.policies], ['/privacy', labels.privacy], ['/terms', labels.terms],
  ].map(([path, label]) => `<a href="${e(site + path)}" style="display:inline-block;padding:8px 10px;color:#fbf3e6;text-decoration:underline;font-size:13px;line-height:20px">${e(label!)}</a>`).join('');

  return `<!doctype html>
<html lang="${e(language)}" dir="ltr"><head><meta charset="UTF-8"><meta name="viewport" content="width=device-width, initial-scale=1.0"><meta name="x-apple-disable-message-reformatting"><title>${e(text.subject)}</title></head>
<body style="margin:0;padding:0;background-color:#fbf5ec;font-family:${e(BODY_FONT)};color:#0b1a3a;-webkit-text-size-adjust:100%;-ms-text-size-adjust:100%">
<div style="display:none;max-height:0;overflow:hidden;mso-hide:all">${e(text.lead)}</div>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#fbf5ec" style="width:100%;background-color:#fbf5ec"><tr><td align="center" style="padding:24px 8px">
<!--[if mso]><table role="presentation" width="600" align="center" cellpadding="0" cellspacing="0"><tr><td><![endif]-->
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" align="center" bgcolor="#fffdf9" style="width:100%;max-width:600px;background-color:#fffdf9;border:2px solid #0b1a3a;border-radius:16px;border-spacing:0;box-shadow:6px 6px 0 #0b1a3a">
<tr><td align="center" bgcolor="#15295a" style="background-color:#15295a;padding:48px 20px 40px;border-radius:13px 13px 0 0;border-bottom:6px solid #f26b5b">
<a href="${e(site)}" style="display:inline-block;color:#fbf5ec;text-decoration:none"><img src="${e(site + EMAIL_SEAL_PATH)}" alt="SnatcherSeal" width="96" height="96" style="display:block;margin:0 auto 12px;width:96px;height:96px;border:0"><span style="font-family:${e(HEADING_FONT)};font-size:36px;line-height:44px;font-weight:800;letter-spacing:-1px">SnatcherSeal</span></a>
<p style="margin:12px 0 0;color:#fbf3e6;font-size:18px;line-height:26px;font-weight:500">${e(labels.tagline)}</p>
</td></tr>
<tr><td style="padding:40px 24px">
<h1 style="margin:0 0 24px;font-family:${e(HEADING_FONT)};font-size:28px;line-height:35px;font-weight:800;letter-spacing:-0.5px;color:#0b1a3a">${e(text.title)}</h1>
<p style="margin:0;font-size:18px;line-height:30px;font-weight:500;color:#0b1a3a">${e(text.lead)}</p>
${action}
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" bgcolor="#e4e8f1" style="background-color:#e4e8f1;border:1px solid #c5cad3;border-radius:16px"><tr><td style="padding:24px">
<h2 style="margin:0 0 10px;font-family:${e(HEADING_FONT)};font-size:18px;line-height:25px;font-weight:700;color:#15295a">${e(labels.safetyTitle)}</h2>
<p style="margin:0;font-size:14px;line-height:23px;color:#15295a">${e(invitation ? labels.invitationSafety : labels.safety)}</p>
</td></tr></table>
<p style="margin:24px 0 0;color:#4f5a72;font-size:14px;line-height:23px">${e(labels.ignore)}</p>
</td></tr>
<tr><td align="center" bgcolor="#0b1a3a" style="padding:40px 20px;background-color:#0b1a3a">
<h2 style="margin:0 0 8px;font-family:${e(HEADING_FONT)};font-size:20px;line-height:28px;font-weight:700;color:#fbf3e6">${e(labels.help)}</h2>
<p style="margin:0 0 24px;color:#c5cad3;font-size:14px;line-height:22px">${e(labels.helpText)}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:380px;background-color:#15295a;border:1px solid #4f5a72;border-radius:12px"><tr><td align="center" style="padding:20px"><a href="${e(site)}" style="display:inline-block;padding:12px 20px;border-radius:8px;background-color:#f26b5b;color:#0b1a3a;font-size:15px;line-height:22px;font-weight:700;text-decoration:none">${e(labels.visit)}</a></td></tr></table>
<p style="margin:24px 0 16px">${legalLinks}</p>
<table role="presentation" width="100%" cellpadding="0" cellspacing="0"><tr><td style="border-top:1px solid #4f5a72;padding-top:24px;text-align:center"><p style="margin:0;color:#c5cad3;font-size:12px;line-height:19px"><strong style="color:#fbf3e6;text-transform:uppercase">SnatcherSeal</strong><br>60 Paya Lebar Road, #07-54<br>Paya Lebar Square, Singapore 409051</p></td></tr></table>
</td></tr>
<tr><td align="center" bgcolor="#0b1a3a" style="padding:0 20px 24px;background-color:#0b1a3a;border-radius:0 0 13px 13px"><p style="margin:0;color:#c5cad3;font-size:11px;line-height:18px">© ${e(String(new Date().getFullYear()))} SnatcherSeal. ${e(labels.rights)}<br>${e(labels.transactional)}</p></td></tr>
</table>
<!--[if mso]></td></tr></table><![endif]-->
</td></tr></table></body></html>`;
}

/** All nine Logto 1.46 usage types in each supported email language (27 entries).
 * Caller attaches these to Logto's emailTemplates API, whose fields are languageTag
 * and templateType; connector templates use a different usageType shape.
 */
export function logtoEmailTemplates(site: string): {
  languageTag: Language; templateType: string; subject: string; content: string;
}[] {
  const url = new URL(site);
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.search || url.hash) {
    throw new Error('Email site must be an HTTP(S) base URL without credentials, a query or a fragment');
  }
  const base = url.href.replace(/\/+$/, '');
  return EMAIL_LANGS.flatMap((languageTag) => USAGE_TYPES.map((templateType) => ({
    languageTag, templateType, subject: TEXT[languageTag][templateType].subject,
    content: emailHtml(base, languageTag, templateType),
  })));
}
