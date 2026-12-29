export const MINUTE_MS = 60_000;

/** The end is exclusive and is also the opening time of the live minute. */
export function backtestCandleWindow(now = Date.now()) {
  const end = Math.floor(now / MINUTE_MS) * MINUTE_MS;
  const start = new Date(end);
  const month = start.getUTCMonth();
  start.setUTCFullYear(start.getUTCFullYear() - 2);
  if (start.getUTCMonth() !== month) start.setUTCDate(0); // February 29 -> February 28
  return { targetFrom: start, targetTo: new Date(end) };
}

export const outsideBacktestRetention = (from: Date) => from < backtestCandleWindow().targetFrom;

export const RETENTION_ERROR = "No data, unable to run: choose a start date within the last two years.";
