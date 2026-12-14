import { locale, text } from "@/i18n/text";

const dayFormat = new Intl.DateTimeFormat(locale, {
  month: "long",
  day: "numeric",
  weekday: "short",
});
const olderDayFormat = new Intl.DateTimeFormat(locale, {
  year: "numeric",
  month: "long",
  day: "numeric",
});

/** The heading of the local day `date` falls on: Today, Yesterday, or its date. */
export function dayLabel(date: Date, today: Date) {
  const start = (value: Date) =>
    new Date(value.getFullYear(), value.getMonth(), value.getDate()).getTime();
  const days = Math.round((start(today) - start(date)) / 86_400_000);
  if (days === 0) return text("general.day.today");
  if (days === 1) return text("general.day.yesterday");
  return (date.getFullYear() === today.getFullYear() ? dayFormat : olderDayFormat).format(date);
}
