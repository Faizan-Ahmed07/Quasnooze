/**
 * timezone.js — unified, dependency-free IANA timezone & calendar date-range
 * engine shared across tasks, reminders, workflows, document filtering, and
 * natural-language date/time interpretation.
 *
 * Resolution precedence (never silently guesses when an invalid zone is passed):
 *   1. Explicit timezone supplied by the user for this request
 *   2. Configured owner timezone preference (`config.timezone` / `OWNER_TIMEZONE`)
 *   3. Documented local system clock fallback
 */

const WEEKDAY_NAMES = Object.freeze(["sun", "mon", "tue", "wed", "thu", "fri", "sat"]);
const FULL_WEEKDAYS = Object.freeze({
  sunday: 0, sun: 0,
  monday: 1, mon: 1,
  tuesday: 2, tue: 2, tues: 2,
  wednesday: 3, wed: 3,
  thursday: 4, thu: 4, thurs: 4,
  friday: 5, fri: 5,
  saturday: 6, sat: 6,
});

/** Validate an IANA timezone name via Intl. Returns trimmed string or null. */
export function validateTimeZone(tz) {
  const clean = String(tz || "").trim();
  if (!clean) return null;
  try {
    // Reject bare numeric offsets or nonsense; Intl accepts valid IANA zones (and "UTC").
    Intl.DateTimeFormat(undefined, { timeZone: clean });
    return clean;
  } catch {
    return null;
  }
}

/**
 * Resolve the effective timezone following documented precedence.
 * Throws only if `explicit` was non-empty and invalid? No — returns `{ timezone, valid, source }`.
 */
export function resolveEffectiveTimeZone({ explicit = "", configured = "", fallback = "" } = {}) {
  const exp = String(explicit || "").trim();
  if (exp) {
    const valid = validateTimeZone(exp);
    if (!valid) return { timezone: null, valid: false, source: "explicit", invalid: exp };
    return { timezone: valid, valid: true, source: "explicit" };
  }
  const cfg = String(configured || "").trim();
  if (cfg) {
    const valid = validateTimeZone(cfg);
    if (!valid) return { timezone: null, valid: false, source: "configured", invalid: cfg };
    return { timezone: valid, valid: true, source: "configured" };
  }
  const sys = String(fallback || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC").trim();
  const validSys = validateTimeZone(sys) || "UTC";
  return { timezone: validSys, valid: true, source: "system" };
}

/** Extract wall-clock calendar & clock parts for a UTC Date in `timeZone`. */
export function zonedWallParts(date, timeZone = undefined) {
  const d = date instanceof Date ? date : new Date(date);
  if (!timeZone) {
    return {
      year: d.getFullYear(),
      month: d.getMonth() + 1,
      day: d.getDate(),
      hour: d.getHours(),
      minute: d.getMinutes(),
      second: d.getSeconds(),
      weekday: d.getDay(),
    };
  }
  const fmt = new Intl.DateTimeFormat("en-GB", {
    timeZone,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    weekday: "short",
    hour12: false,
  });
  const parts = Object.fromEntries(fmt.formatToParts(d).map((p) => [p.type, p.value]));
  return {
    year: Number(parts.year),
    month: Number(parts.month),
    day: Number(parts.day),
    hour: Number(parts.hour) % 24,
    minute: Number(parts.minute),
    second: Number(parts.second),
    weekday: WEEKDAY_NAMES.indexOf(String(parts.weekday).toLowerCase().slice(0, 3)),
  };
}

/**
 * Signed UTC offset minutes at `utcMs` in `timeZone` (e.g. +330 for IST, -240 for EDT).
 */
export function zonedOffsetMinutes(utcMs, timeZone) {
  if (!timeZone) return -new Date(utcMs).getTimezoneOffset();
  const p = zonedWallParts(utcMs, timeZone);
  const asUtc = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second, 0);
  const roundedMs = Math.floor(utcMs / 1000) * 1000;
  return Math.round((asUtc - roundedMs) / 60_000);
}

/** Format compact filename-safe UTC offset label, e.g. "+0530", "-0400", "Z". */
export function zonedOffsetLabel(utcMs, timeZone) {
  const mins = zonedOffsetMinutes(utcMs, timeZone);
  if (mins === 0) return "Z";
  const sign = mins >= 0 ? "+" : "-";
  const abs = Math.abs(mins);
  return `${sign}${String(Math.floor(abs / 60)).padStart(2, "0")}${String(abs % 60).padStart(2, "0")}`;
}

/**
 * Convert wall-clock Y/M/D H:M:S in `timeZone` to UTC epoch ms, detecting DST
 * spring-forward gaps and fall-back repeated times explicitly.
 *
 * Returns:
 *   { utcMs, dstGap: boolean, dstAmbiguous: boolean, offsets: number[] }
 */
export function zonedWallToUtcDetailed(year, month, day, hour = 0, minute = 0, second = 0, timeZone = undefined) {
  if (!timeZone) {
    const dt = new Date(year, month - 1, day, hour, minute, second, 0);
    return { utcMs: dt.getTime(), dstGap: false, dstAmbiguous: false, offsets: [-dt.getTimezoneOffset()] };
  }
  const wallUtc = Date.UTC(year, month - 1, day, hour, minute, second, 0);
  // Sample nearby instants across a ±18h window to catch DST transitions cleanly
  const offBefore = zonedOffsetMinutes(wallUtc - 18 * 3_600_000, timeZone);
  const offAfter = zonedOffsetMinutes(wallUtc + 18 * 3_600_000, timeZone);
  const candidates = [...new Set([offBefore, offAfter])];
  const matches = [];
  for (const off of candidates) {
    const ts = wallUtc - off * 60_000;
    const p = zonedWallParts(ts, timeZone);
    if (p.year === year && p.month === month && p.day === day && p.hour === hour && p.minute === minute) {
      matches.push({ ts, off });
    }
  }
  matches.sort((a, b) => a.ts - b.ts);
  if (matches.length >= 2) {
    return {
      utcMs: matches[0].ts,
      secondUtcMs: matches[1].ts,
      dstGap: false,
      dstAmbiguous: true,
      offsets: matches.map((m) => m.off),
    };
  }
  if (matches.length === 1) {
    return {
      utcMs: matches[0].ts,
      dstGap: false,
      dstAmbiguous: false,
      offsets: [matches[0].off],
    };
  }
  // Exact wall-clock time fell inside a DST spring-forward gap (never occurred in this zone).
  // Compute a shifted candidate using the pre-transition offset so callers can report it or reject.
  const shiftedTs = wallUtc - offBefore * 60_000;
  return {
    utcMs: shiftedTs,
    dstGap: true,
    dstAmbiguous: false,
    offsets: candidates,
  };
}

/** Simple UTC epoch ms conversion (returns the earlier instant on repeated DST times). */
export function zonedWallToUtcMs(year, month, day, hour = 0, minute = 0, timeZone = undefined, second = 0) {
  return zonedWallToUtcDetailed(year, month, day, hour, minute, second, timeZone).utcMs;
}

/** True when `utcMs` falls within ±2h of a DST offset change in `timeZone`. */
export function isNearDstTransition(utcMs, timeZone) {
  if (!timeZone) return false;
  const o0 = zonedOffsetMinutes(utcMs, timeZone);
  const oPrev = zonedOffsetMinutes(utcMs - 2 * 3_600_000, timeZone);
  const oNext = zonedOffsetMinutes(utcMs + 2 * 3_600_000, timeZone);
  return o0 !== oPrev || o0 !== oNext;
}

/** Format YYYY-MM-DD in `timeZone`. */
export function formatYmd(utcMs, timeZone = undefined) {
  const p = zonedWallParts(utcMs, timeZone);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}

/**
 * Resolve natural-language calendar-aware date ranges in `timeZone`.
 *
 * Supported phrases:
 *   - "this week"                → [weekStart 00:00:00, weekEnd 23:59:59.999] (calendar week, NOT rolling 7d)
 *   - "last week" / "previous week" → previous full calendar week
 *   - "last seven days" / "last 7 days" / "past 7 days" → rolling [now - 7d, now]
 *   - "this month"               → [1st 00:00:00, last day 23:59:59.999]
 *   - "last month" / "previous month" → previous full calendar month
 *   - "previous financial year" / "last financial year" / "last fy" → prior Apr 1–Mar 31
 *   - "this financial year" / "current financial year" / "current fy" → current Apr 1–Mar 31
 *   - "since <weekday>" (e.g. "since monday") → [most recent <weekday> 00:00:00, now]
 *
 * Returns null if no recognized range phrase appears.
 */
export function resolveCalendarDateRange(phrase, { now = new Date(), timeZone = undefined, weekStartsOn = 1 } = {}) {
  const raw = String(phrase || "").toLowerCase().trim();
  if (!raw) return null;
  const nowDate = now instanceof Date ? now : new Date(now);
  const nowMs = nowDate.getTime();
  const tz = timeZone || undefined;
  const p = zonedWallParts(nowMs, tz);
  const weekStart = ((Number(weekStartsOn) % 7) + 7) % 7; // 1 = Monday default, 0 = Sunday

  const dayStartUtc = (y, m, d) => zonedWallToUtcMs(y, m, d, 0, 0, tz, 0);
  const dayEndUtc = (y, m, d) => zonedWallToUtcMs(y, m, d, 23, 59, tz, 59) + 999;

  const makeResult = (kind, label, startMs, endMs, matchedPhrase) => ({
    kind,
    label,
    timeZone: tz || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC",
    startMs,
    endMs,
    startIso: new Date(startMs).toISOString(),
    endIso: new Date(endMs).toISOString(),
    startDate: formatYmd(startMs, tz),
    endDate: formatYmd(endMs, tz),
    matchedPhrase,
  });

  // 1. Rolling "last seven days" / "last N days" / "past N days"
  const rollingMatch = /\b(?:last|past)\s+(seven|7|\d{1,3})\s+days?\b/i.exec(raw);
  if (rollingMatch) {
    const n = rollingMatch[1] === "seven" ? 7 : Math.max(1, Math.min(365, Number(rollingMatch[1])));
    return makeResult("rolling_days", `last ${n} days`, nowMs - n * 86_400_000, nowMs, rollingMatch[0]);
  }

  // 2. "since <weekday>" (e.g. "since monday")
  const sinceMatch = /\bsince\s+(sunday|sun|monday|mon|tuesday|tues?|wednesday|wed|thursday|thurs?|friday|fri|saturday|sat)\b/i.exec(raw);
  if (sinceMatch) {
    const targetDow = FULL_WEEKDAYS[sinceMatch[1].toLowerCase()];
    const delta = (p.weekday - targetDow + 7) % 7;
    const base = new Date(Date.UTC(p.year, p.month - 1, p.day - delta));
    const startMs = dayStartUtc(base.getUTCFullYear(), base.getUTCMonth() + 1, base.getUTCDate());
    return makeResult("since_weekday", `since ${sinceMatch[1].toLowerCase()}`, startMs, nowMs, sinceMatch[0]);
  }

  // 3. Calendar "this week"
  const thisWeek = /\bthis\s+week\b/i.exec(raw);
  if (thisWeek) {
    const daysSinceStart = (p.weekday - weekStart + 7) % 7;
    const s = new Date(Date.UTC(p.year, p.month - 1, p.day - daysSinceStart));
    const e = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate() + 6));
    return makeResult(
      "this_week",
      "this week",
      dayStartUtc(s.getUTCFullYear(), s.getUTCMonth() + 1, s.getUTCDate()),
      dayEndUtc(e.getUTCFullYear(), e.getUTCMonth() + 1, e.getUTCDate()),
      thisWeek[0],
    );
  }

  // 4. Calendar "last week" / "previous week"
  const lastWeek = /\b(?:last|previous|prior)\s+week\b/i.exec(raw);
  if (lastWeek) {
    const daysSinceStart = (p.weekday - weekStart + 7) % 7;
    const s = new Date(Date.UTC(p.year, p.month - 1, p.day - daysSinceStart - 7));
    const e = new Date(Date.UTC(s.getUTCFullYear(), s.getUTCMonth(), s.getUTCDate() + 6));
    return makeResult(
      "last_week",
      "last week",
      dayStartUtc(s.getUTCFullYear(), s.getUTCMonth() + 1, s.getUTCDate()),
      dayEndUtc(e.getUTCFullYear(), e.getUTCMonth() + 1, e.getUTCDate()),
      lastWeek[0],
    );
  }

  // 5. Calendar "this month"
  const thisMonth = /\bthis\s+month\b/i.exec(raw);
  if (thisMonth) {
    const lastDay = new Date(Date.UTC(p.year, p.month, 0)).getUTCDate();
    return makeResult("this_month", "this month", dayStartUtc(p.year, p.month, 1), dayEndUtc(p.year, p.month, lastDay), thisMonth[0]);
  }

  // 6. Calendar "last month" / "previous month"
  const lastMonth = /\b(?:last|previous|prior)\s+month\b/i.exec(raw);
  if (lastMonth) {
    const prev = new Date(Date.UTC(p.year, p.month - 2, 1));
    const y = prev.getUTCFullYear();
    const m = prev.getUTCMonth() + 1;
    const lastDay = new Date(Date.UTC(y, m, 0)).getUTCDate();
    return makeResult("last_month", "last month", dayStartUtc(y, m, 1), dayEndUtc(y, m, lastDay), lastMonth[0]);
  }

  // 7. Indian financial year (April 1 – March 31)
  const prevFy = /\b(?:last|previous|prior)\s+(?:financial|fiscal)\s+year|\blast\s+fy\b/i.exec(raw);
  if (prevFy) {
    const startYear = (p.month >= 4 ? p.year : p.year - 1) - 1;
    const endYear = startYear + 1;
    return makeResult(
      "previous_financial_year",
      `FY ${startYear}-${String(endYear).slice(-2)}`,
      dayStartUtc(startYear, 4, 1),
      dayEndUtc(endYear, 3, 31),
      prevFy[0],
    );
  }
  const curFy = /\b(?:this|current)\s+(?:financial|fiscal)\s+year|\bcurrent\s+fy\b/i.exec(raw);
  if (curFy) {
    const startYear = p.month >= 4 ? p.year : p.year - 1;
    const endYear = startYear + 1;
    return makeResult(
      "current_financial_year",
      `FY ${startYear}-${String(endYear).slice(-2)}`,
      dayStartUtc(startYear, 4, 1),
      dayEndUtc(endYear, 3, 31),
      curFy[0],
    );
  }

  return null;
}

/**
 * Remove pure calendar-range boilerplate phrases from a search query so
 * "documents updated this week" evaluates as a date-bounded listing instead of
 * failing BM25 keyword overlap on the words "updated", "this", "week".
 */
export function stripDateRangeBoilerplate(query) {
  let cleaned = String(query || "")
    .replace(/\b(?:last|past)\s+(?:seven|\d{1,3})\s+days?\b/gi, " ")
    .replace(/\bsince\s+(?:sunday|sun|monday|mon|tuesday|tues?|wednesday|wed|thursday|thurs?|friday|fri|saturday|sat)\b/gi, " ")
    .replace(/\b(?:this|last|previous|prior)\s+(?:week|month)\b/gi, " ")
    .replace(/\b(?:last|previous|prior|this|current)\s+(?:financial|fiscal)\s+year\b/gi, " ")
    .replace(/\b(?:last|current)\s+fy\b/gi, " ")
    .replace(/\b(?:find|show|list|get|give\s+me|all|my|the|any|docs?|documents?|files?|updated|modified|created|changed|during|from|in|within|for|of)\b/gi, " ")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned;
}
