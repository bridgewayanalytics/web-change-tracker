/**
 * Format an ISO-ish date string as "November 30th, 8:26 PM" (Eastern time).
 * Returns the input unchanged if it can't be parsed as a date.
 *
 * Used by AlertsTable and DocExtractionsTable CellValue renderers for the
 * `alert_date_time`, `alert_datetime_et`, `data_extraction_datetime`,
 * and `data_extraction_date_time` columns.
 */
export function formatLongDateTime(input: string): string {
  const d = new Date(input);
  if (isNaN(d.getTime())) return input;

  const tz = "America/New_York";
  const month = d.toLocaleString("en-US", { month: "long", timeZone: tz });
  const dayStr = d.toLocaleString("en-US", { day: "numeric", timeZone: tz });
  const day = parseInt(dayStr, 10);
  const year = d.toLocaleString("en-US", { year: "numeric", timeZone: tz });
  const nowYear = new Date().toLocaleString("en-US", { year: "numeric", timeZone: tz });
  const time = d.toLocaleString("en-US", {
    hour: "numeric",
    minute: "2-digit",
    hour12: true,
    timeZone: tz,
  });

  const yearSegment = year === nowYear ? "" : `, ${year}`;
  return `${month} ${day}${ordinalSuffix(day)}${yearSegment}, ${time}`;
}

function ordinalSuffix(n: number): string {
  if (n >= 11 && n <= 13) return "th";
  switch (n % 10) {
    case 1: return "st";
    case 2: return "nd";
    case 3: return "rd";
    default: return "th";
  }
}

/** True if `col` is one of the datetime columns we want to long-format. */
export function isLongDateTimeCol(col: string): boolean {
  // Explicit list — covers every schema-key variant across the two generations.
  if (
    col === "alert_date_time" ||
    col === "alert_date_time_et" ||
    col === "alert_datetime_et" ||
    col === "data_extraction_datetime" ||
    col === "data_extraction_date_time"
  ) return true;
  // Defensive fallback — any column whose name clearly denotes a date/time stamp.
  // Deliberately excludes `event_*` columns which are user-authored strings that
  // may not be ISO parseable ("December 14, 2026 at 10:00 AM ET").
  return (
    (col.endsWith("_date_time") || col.endsWith("_datetime") ||
     col.endsWith("_date_time_et") || col.endsWith("_datetime_et")) &&
    !col.startsWith("event_") &&
    !col.startsWith("meeting_")
  );
}
