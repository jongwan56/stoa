const dayMs = 86_400_000;

function calendarDay(date: Date) {
  return Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / dayMs;
}

let timeFormat: Intl.DateTimeFormat | undefined;
let weekdayFormat: Intl.DateTimeFormat | undefined;
let dateFormat: Intl.DateTimeFormat | undefined;

export function formatMessageTimestamp(date: Date, now = new Date()): string {
  timeFormat ??= new Intl.DateTimeFormat(undefined, { hour: "numeric", minute: "2-digit" });
  const clock = timeFormat.format(date);
  const days = calendarDay(now) - calendarDay(date);
  if (days === 0) return clock;
  if (days > 0 && days < 7) {
    weekdayFormat ??= new Intl.DateTimeFormat(undefined, { weekday: "long" });
    return `${weekdayFormat.format(date)} ${clock}`;
  }
  dateFormat ??= new Intl.DateTimeFormat(undefined, {
    day: "numeric",
    month: "short",
    year: "numeric",
  });
  return `${dateFormat.format(date)}, ${clock}`;
}

export function formatDuration(milliseconds: number): string {
  if (!Number.isFinite(milliseconds) || milliseconds < 0) return "0s";
  const seconds = Math.floor(milliseconds / 1_000);
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const result = (whole: number, unit: string, remaining: number, subunit: string) =>
    `${whole}${unit}${remaining ? ` ${remaining}${subunit}` : ""}`;
  return minutes < 60
    ? result(minutes, "m", seconds % 60, "s")
    : result(Math.floor(minutes / 60), "h", minutes % 60, "m");
}
