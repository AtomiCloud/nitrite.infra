import { describe, expect, test } from 'bun:test';

import english from './phrases-en.snapshot.json';
import { MS_PHRASES } from './phrases-ms';

function leaves(value: unknown, path = ''): Record<string, string> {
  if (typeof value === 'string') {
    expect(value.trim().length, `${path} must not be empty`).toBeGreaterThan(0);
    return { [path]: value };
  }

  expect(value, `${path} must be a string or a nested object`).not.toBeNull();
  expect(typeof value, `${path} must be a string or a nested object`).toBe('object');
  expect(Array.isArray(value), `${path} must not be an array`).toBe(false);
  const entries = Object.entries(value as Record<string, unknown>);
  expect(entries.length, `${path} must not be an empty object`).toBeGreaterThan(0);
  return Object.assign({}, ...entries.map(([key, child]) =>
    leaves(child, path ? `${path}.${key}` : key)
  ));
}

// Compare the complete interpolation token, including i18next formatters such
// as `list(type: disjunction;)`, and its number of occurrences, not just names.
function placeholders(value: string): string[] {
  return (value.match(/\{\{[^{}]+\}\}/g) ?? []).sort();
}

function tags(value: string): string[] {
  return value.match(/<\/?[a-zA-Z][^>]*>/g) ?? [];
}

describe('Malay experience custom phrases', () => {
  const source = leaves(english);
  const translated = leaves(MS_PHRASES);

  test('contains every English key with a non-empty string and no extra keys', () => {
    expect(Object.keys(translated).sort()).toEqual(Object.keys(source).sort());
  });

  for (const [key, value] of Object.entries(source)) {
    test(`${key}: preserves interpolation tokens and markup`, () => {
      const translation = translated[key];
      expect(translation, `${key} must be translated`).toBeDefined();
      expect(placeholders(translation!)).toEqual(placeholders(value));
      expect(tags(translation!)).toEqual(tags(value));
      // No unmatched braces: a malformed interpolation must not silently pass.
      expect(translation!.replace(/\{\{[^{}]+\}\}/g, '')).not.toMatch(/[{}]/);
    });
  }

  test('uses Malay except established loanwords, punctuation and a placeholder-only phrase', () => {
    const unchanged = Object.keys(source).filter((key) => source[key] === translated[key]);
    expect(unchanged.sort()).toEqual([
      'account_center.username.policy_description', // Only {{requirements}}.
      'action.edit', // "Edit" is also standard Malaysian UI Malay.
      'list.separator', // Punctuation.
      'profile.avatar', // "Avatar" is the same Malay loanword.
    ]);
  });
});
