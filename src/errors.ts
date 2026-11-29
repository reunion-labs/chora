export type ExitCode = 0 | 1 | 2 | 3 | 4 | 5 | 6;

/**
 * Brand of a core error: `Symbol.for` returns the same symbol in every copy of the core, so a plugin that resolved
 * another copy of this package still has its `validationError(...)` recognised (`instanceof` would fail across copies).
 * The key is neutral on purpose: it is part of the plugin contract and does not follow a rename of the product.
 */
export const CLI_ERROR_BRAND = Symbol.for('task-workspace-cli.cli-error');

export class CliError extends Error {
  readonly code: string;
  readonly hint?: string;
  readonly details?: Record<string, unknown>;
  readonly exitCode: ExitCode;

  constructor(
    code: string,
    message: string,
    exitCode: ExitCode,
    hint?: string,
    details?: Record<string, unknown>
  ) {
    super(message);
    this.name = 'CliError';
    this.code = code;
    this.hint = hint;
    this.details = details;
    this.exitCode = exitCode;
  }
}

Object.defineProperty(CliError.prototype, CLI_ERROR_BRAND, { value: true });

/** Whether `value` is a core error: an instance of this copy of the class, or branded by any copy. */
export function isCliError(value: unknown): value is CliError {
  if (value instanceof CliError) return true;
  try {
    const candidate = value as Record<PropertyKey, unknown> | null;
    return typeof candidate === 'object' && candidate !== null && candidate[CLI_ERROR_BRAND] === true
      && typeof candidate.code === 'string' && typeof candidate.message === 'string' && typeof candidate.exitCode === 'number';
  } catch {
    return false;
  }
}

export function validationError(message: string, hint?: string, details?: Record<string, unknown>) {
  return new CliError('VALIDATION_ERROR', message, 1, hint, details);
}

export function blockingError(message: string, hint?: string, details?: Record<string, unknown>) {
  return new CliError('BLOCKING_STATE', message, 2, hint, details);
}

export function configError(message: string, hint?: string, details?: Record<string, unknown>) {
  return new CliError('CONFIG_ERROR', message, 3, hint, details);
}

export function gitError(message: string, hint?: string, details?: Record<string, unknown>) {
  return new CliError('GIT_CACHE_ERROR', message, 4, hint, details);
}

export function unexpectedError(message: string, details?: Record<string, unknown>) {
  return new CliError('UNEXPECTED_ERROR', message, 5, undefined, details);
}

export function asCliError(error: unknown): CliError {
  if (isCliError(error)) {
    return error;
  }
  return unexpectedError(describeThrown(error));
}

// The message of an error with the hint it carries, which for a failed git
// command is what git printed.
export function errorSummary(error: unknown): string {
  const failure = asCliError(error);
  return [failure.message, failure.hint].filter(Boolean).join(': ');
}

// Whatever was thrown, as text: String() itself throws for values such as Object.create(null), and an
// Error's message may be a throwing getter.
export function describeThrown(value: unknown): string {
  try {
    return value instanceof Error ? value.message : String(value);
  } catch {
    return 'Unknown error';
  }
}
