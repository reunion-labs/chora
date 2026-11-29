import { describe, expect, it } from 'vitest';
import { CliError, asCliError, blockingError, configError, errorSummary, gitError, unexpectedError, validationError } from './errors.js';

describe('asCliError', () => {
  it('returns CliError instances unchanged whatever their code', () => {
    const errors = [
      validationError('invalid', 'hint', { field: 'slug' }),
      blockingError('blocked'),
      configError('config'),
      gitError('git', 'retry', { repo: 'repo-a' }),
      unexpectedError('unexpected', { taskRoot: '/tmp/task' }),
      new CliError('CUSTOM_CODE', 'custom', 3)
    ];
    for (const error of errors) {
      expect(asCliError(error)).toBe(error);
    }
  });

  it('wraps Error instances as UNEXPECTED_ERROR keeping only the message', () => {
    const cause = Object.assign(new TypeError('bad type'), { code: 'EBAD', details: { ignored: true } });
    const wrapped = asCliError(cause);
    expect(wrapped).toBeInstanceOf(CliError);
    expect(wrapped).not.toBe(cause);
    expect(wrapped).toMatchObject({ name: 'CliError', code: 'UNEXPECTED_ERROR', exitCode: 5, message: 'bad type' });
    expect(wrapped.hint).toBeUndefined();
    expect(wrapped.details).toBeUndefined();
  });

  it.each([
    ['a string', 'string failure', 'string failure'],
    ['a number', 42, '42'],
    ['null', null, 'null'],
    ['undefined', undefined, 'undefined'],
    ['a plain object', { message: 'looks like an Error' }, '[object Object]']
  ])('wraps %s as UNEXPECTED_ERROR with String() as the message', (_label, value, message) => {
    const wrapped = asCliError(value);
    expect(wrapped).toBeInstanceOf(CliError);
    expect(wrapped).toMatchObject({ code: 'UNEXPECTED_ERROR', exitCode: 5, message });
    expect(wrapped.details).toBeUndefined();
  });

  it('falls back to "Unknown error" when String() itself throws', () => {
    const throwingToString = {
      toString() {
        throw new Error('toString exploded');
      }
    };
    for (const value of [Object.create(null), throwingToString]) {
      expect(() => String(value)).toThrow();
      const wrapped = asCliError(value);
      expect(wrapped).toBeInstanceOf(CliError);
      expect(wrapped).toMatchObject({ code: 'UNEXPECTED_ERROR', exitCode: 5, message: 'Unknown error' });
    }
    expect(asCliError('boom')).toMatchObject({ code: 'UNEXPECTED_ERROR', message: 'boom' });
  });
});

describe('errorSummary', () => {
  it('adds the hint of an error to its message, as a failed git command carries what git printed', () => {
    expect(errorSummary(gitError('git fetch failed', 'fatal: no such remote'))).toBe('git fetch failed: fatal: no such remote');
    expect(errorSummary(gitError('git fetch failed', ''))).toBe('git fetch failed');
    expect(errorSummary(configError('bad config'))).toBe('bad config');
    expect(errorSummary(new Error('plain'))).toBe('plain');
    expect(errorSummary('text')).toBe('text');
  });
});
