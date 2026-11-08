// durations: exactly one non-negative integer and one unit, for
// example `500ms`, `30s`, `5m`, `48h` or `14d`. `d` is exactly 24 hours.
// Bare numbers, fractions, compound values (`1h30m`), whitespace and
// uppercase are rejected.

import { z } from 'zod/v3';

const DURATION = /^(0|[1-9][0-9]*)(ms|s|m|h|d)$/;

export const SECOND_MS = 1_000;
export const MINUTE_MS = 60 * SECOND_MS;
export const HOUR_MS = 60 * MINUTE_MS;
export const DAY_MS = 24 * HOUR_MS;

const UNIT_MS = { ms: 1, s: SECOND_MS, m: MINUTE_MS, h: HOUR_MS, d: DAY_MS } as const;

/** Parse a duration string into milliseconds. Throws on anything else. */
export function parseDuration(value: unknown): number {
  if (typeof value !== 'string') throw new Error('must be a duration string such as "30s"');
  const match = DURATION.exec(value);
  if (!match) throw new Error('must be one integer and one unit (ms, s, m, h, d), such as "30s"');
  const ms = Number(match[1]) * UNIT_MS[match[2] as keyof typeof UNIT_MS];
  if (!Number.isSafeInteger(ms)) throw new Error('is too large');
  return ms;
}

/** Render milliseconds in the largest whole unit, for messages and docs. */
export function formatDuration(ms: number): string {
  for (const unit of ['d', 'h', 'm', 's'] as const) {
    if (ms !== 0 && ms % UNIT_MS[unit] === 0) return `${ms / UNIT_MS[unit]}${unit}`;
  }
  return ms === 0 ? '0s' : `${ms}ms`;
}

/**
 * A zod schema that accepts a duration string and yields milliseconds,
 * optionally narrowed to an inclusive range and a whole-unit granularity.
 */
export function durationSchema(opts: { min?: number; max?: number; multipleOf?: number } = {}) {
  return z.string().transform((value, ctx) => {
    let ms: number;
    try { ms = parseDuration(value); }
    catch (e) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: (e as Error).message });
      return z.NEVER;
    }
    if (opts.multipleOf !== undefined && ms % opts.multipleOf !== 0) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `must be a whole number of ${formatDuration(opts.multipleOf)}` });
      return z.NEVER;
    }
    if ((opts.min !== undefined && ms < opts.min) || (opts.max !== undefined && ms > opts.max)) {
      const range = [opts.min, opts.max].map((v) => (v === undefined ? '' : formatDuration(v)));
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: `must be in ${range[0]}..${range[1]}` });
      return z.NEVER;
    }
    return ms;
  });
}
