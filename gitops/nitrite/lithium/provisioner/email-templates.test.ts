import { describe, expect, test } from 'bun:test';
import { EMAIL_LANGS, logtoEmailTemplates } from './email-templates';

const TYPES = [
  'Register', 'SignIn', 'ForgotPassword', 'BindNewIdentifier', 'UserPermissionValidation',
  'MfaVerification', 'BindMfa', 'OrganizationInvitation', 'Generic',
];
const templates = logtoEmailTemplates('https://staging.snatcherseal.com/');

describe('localized Logto email templates', () => {
  test('covers each of the nine usage types once in each language', () => {
    expect(EMAIL_LANGS).toEqual(['en', 'ms-MY', 'zh-CN']);
    expect(templates).toHaveLength(27);
    for (const language of EMAIL_LANGS) {
      expect(templates.filter((t) => t.languageTag === language).map((t) => t.templateType).sort()).toEqual([...TYPES].sort());
    }
  });

  for (const template of templates) {
    test(`${template.languageTag}/${template.templateType}: subject, HTML, substitution and brand`, () => {
      const { subject, content, languageTag, templateType } = template;
      expect(subject.trim().length).toBeGreaterThan(0);
      expect(subject).not.toMatch(/[\r\n]/);
      expect(content).toMatch(/^<!doctype html>\s*<html /);
      expect(content).toContain(`<html lang="${languageTag}"`);
      expect(content).toContain('<meta charset="UTF-8">');
      expect(content).toContain('</head>');
      expect(content).toContain('<body ');
      expect(content).toEndWith('</body></html>');
      expect(content.match(/<table\b/g)?.length).toBe(content.match(/<\/table>/g)?.length);
      expect(content.match(/<tr\b/g)?.length).toBe(content.match(/<\/tr>/g)?.length);
      expect(content.match(/<td\b/g)?.length).toBe(content.match(/<\/td>/g)?.length);
      expect(content.match(/<h1\b/g)).toHaveLength(1);
      const placeholder = templateType === 'OrganizationInvitation' ? '{{link}}' : '{{code}}';
      expect(content.match(/{{[^}]+}}/g)).toEqual([placeholder]);
      if (templateType === 'OrganizationInvitation') expect(content).toContain('href="{{link}}"');
      expect(content).not.toMatch(/<script\b|<style\b|<link\b|\son\w+\s*=/i);
      expect(content).not.toContain('javascript:');
      expect(content).not.toContain('snatcherseal.example');
      expect(content).toContain('https://staging.snatcherseal.com/brand/email/seal-v4@3x.png');
      expect(content).toMatch(/<img src="[^"]+\/brand\/email\/seal-v4@3x\.png" alt="SnatcherSeal" width="96" height="96"/);
      expect(content).not.toMatch(/\.webp|icon\.png|logo-128/);
      for (const path of ['/policy', '/privacy', '/terms']) expect(content).toContain(`href="https://staging.snatcherseal.com${path}"`);
      for (const token of ['#fbf5ec', '#fffdf9', '#15295a', '#0b1a3a', '#f26b5b', 'Figtree', 'Bricolage Grotesque']) expect(content).toContain(token);
      expect(content).toContain('60 Paya Lebar Road, #07-54');
    });
  }

  test('keeps code privacy, expiry and unsolicited email guidance in each language', () => {
    const guidance = {
      en: ['Never share this code.', 'SnatcherSeal will never ask you for it.', "Didn&#39;t ask for this?", '10 minutes'],
      'ms-MY': ['Jangan kongsi kod ini', 'SnatcherSeal tidak akan meminta kod ini', 'Abaikan sahaja e-mel ini.', '10 minit'],
      'zh-CN': ['请勿向任何人透露此验证码。', 'SnatcherSeal 绝不会向您索取验证码。', '请忽略此邮件。', '10 分钟'],
    };
    for (const template of templates.filter((t) => t.templateType !== 'OrganizationInvitation')) {
      for (const phrase of guidance[template.languageTag]) expect(template.content).toContain(phrase);
    }
    for (const template of templates.filter((t) => t.templateType === 'OrganizationInvitation')) {
      expect(template.content).not.toMatch(/10 minutes|10 minit|10 分钟/);
    }
  });

  test('escapes caller-controlled URLs in attributes without changing Logto placeholders', () => {
    const hostile = 'https://example.com/a\'"<script>alert(1)</script>&tail';
    for (const template of logtoEmailTemplates(hostile)) {
      expect(template.content).not.toMatch(/<script\b|\sonerror=/i);
      expect(template.content).not.toContain('"<script>');
      expect(template.content).toContain('&amp;tail/brand/email/seal-v4@3x.png');
      expect(template.content).toContain('&#39;');
      expect(template.content).toContain('%22%3Cscript%3E');
      expect(template.content.match(/{{[^}]+}}/g)).toHaveLength(1);
    }
  });

  test('rejects unsafe schemes and invalid site bases without echoing credentials', () => {
    for (const site of ['javascript:alert(1)', 'data:text/html,hello', 'https://name:password@example.com', 'https://example.com?next=x', 'https://example.com#x']) {
      expect(() => logtoEmailTemplates(site)).toThrow('Email site must be an HTTP(S) base URL');
    }
  });
});
