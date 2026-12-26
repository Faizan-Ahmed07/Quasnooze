/**
 * indian-context.js — pure, dependency-free helpers for Indian English amounts,
 * INR formatting, and April–March Indian financial year date ranges.
 */

const SMALL_WORDS = Object.freeze({
  zero: 0, one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9,
  ten: 10, eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16,
  seventeen: 17, eighteen: 18, nineteen: 19,
});
const TENS_WORDS = Object.freeze({
  twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60, seventy: 70, eighty: 80, ninety: 90,
});
const SCALES = Object.freeze({
  hundred: 100,
  thousand: 1_000,
  lakh: 100_000,
  lakhs: 100_000,
  lac: 100_000,
  lacs: 100_000,
  crore: 10_000_000,
  crores: 10_000_000,
  cr: 10_000_000,
});

/**
 * Parse Indian currency/number expressions such as:
 * - "one lakh twenty thousand" -> 120000
 * - "2.5 lakh" -> 250000
 * - "1 crore 25 lakh" -> 12500000
 * - "₹1,20,000" / "Rs. 45,000.50" -> 120000 / 45000.5
 * Returns null if no numeric amount is present.
 */
export function parseIndianAmount(text) {
  const raw = String(text || "").trim();
  if (!raw) return null;

  // 1. Explicit INR / Rs. / formatted numeric or chained Indian scales ("1 crore 25 lakh", "2.5 lakh", "₹1,20,000")
  const chained = /\b(\d[\d,]*(?:\.\d+)?)\s*(crores?|cr|lakhs?|lacs?|thousand)\b/gi;
  let chainedTotal = 0;
  let chainedHits = 0;
  for (const m of raw.matchAll(chained)) {
    const base = Number(m[1].replace(/,/g, ""));
    const mult = SCALES[m[2].toLowerCase()] || 1;
    if (Number.isFinite(base)) {
      chainedTotal += base * mult;
      chainedHits += 1;
    }
  }
  if (chainedHits > 0) return Math.round(chainedTotal * 100) / 100;

  const currency = /(?:₹|\brs\.?|\binr)\s*(\d[\d,]*(?:\.\d+)?)\b|\b(\d{1,3}(?:,\d{2})*,\d{3}(?:\.\d+)?)\b/i.exec(raw);
  if (currency) {
    const base = Number((currency[1] || currency[2]).replace(/,/g, ""));
    if (Number.isFinite(base)) return Math.round(base * 100) / 100;
  }

  // 2. Word-form Indian numbers ("one lakh twenty thousand", "two crore five lakh")
  const tokens = raw.toLowerCase().replace(/[^a-z\s]/g, " ").split(/\s+/).filter(Boolean);
  let total = 0;
  let current = 0;
  let sawNumberWord = false;
  let sawScale = false;
  for (const tok of tokens) {
    if (tok === "and") continue;
    if (Object.hasOwn(SMALL_WORDS, tok)) {
      current += SMALL_WORDS[tok];
      sawNumberWord = true;
    } else if (Object.hasOwn(TENS_WORDS, tok)) {
      current += TENS_WORDS[tok];
      sawNumberWord = true;
    } else if (Object.hasOwn(SCALES, tok)) {
      const scale = SCALES[tok];
      if (!sawNumberWord && current === 0) continue;
      if (scale === 100) {
        current = (current || 1) * 100;
      } else {
        total += (current || 1) * scale;
        current = 0;
      }
      sawScale = true;
    } else if (sawNumberWord || sawScale) {
      break;
    }
  }
  const result = total + current;
  return (sawNumberWord && (sawScale || result > 0)) ? result : null;
}

/** Format a number using Indian digit grouping (₹1,20,000). */
export function formatInr(amount) {
  if (typeof amount !== "number" || !Number.isFinite(amount)) return "";
  return `₹${amount.toLocaleString("en-IN")}`;
}

/**
 * Compute April 1 – March 31 Indian financial year range.
 * @param {Date} refDate
 * @param {{ offsetYears?: number }} opts  0 = current FY, -1 = last FY
 */
export function indianFinancialYearRange(refDate = new Date(), { offsetYears = 0 } = {}) {
  const y = refDate.getFullYear();
  const m = refDate.getMonth(); // 0=Jan..3=Apr
  const startYear = (m >= 3 ? y : y - 1) + offsetYears;
  const endYear = startYear + 1;
  return {
    startIso: `${startYear}-04-01`,
    endIso: `${endYear}-03-31`,
    label: `FY ${startYear}-${String(endYear).slice(-2)}`,
  };
}
