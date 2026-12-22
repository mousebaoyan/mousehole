// Business errors; the global error handler turns them into `{ error: { code, message } }`, with
// `details` beside `error` when the caller needs more, such as the ID of what already exists.
export class AppError extends Error {
  readonly status: 400 | 401 | 403 | 404 | 409 | 410 | 413 | 422 | 429 | 502 | 503;
  readonly code: string;
  // Seconds, sent as Retry-After with 429.
  readonly retryAfter: number | undefined;
  readonly details: Record<string, number | string | null>;

  constructor(
    status: AppError["status"],
    code: string,
    message: string,
    options: {
      cause?: unknown;
      retryAfter?: number;
      details?: Record<string, number | string | null>;
    } = {},
  ) {
    super(message, { cause: options.cause });
    this.status = status;
    this.code = code;
    this.retryAfter = options.retryAfter;
    this.details = options.details ?? {};
  }
}

export function forbidden(message: string) {
  return new AppError(403, "forbidden", message);
}
