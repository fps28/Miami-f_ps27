import { Temporal } from '@js-temporal/polyfill';

export const today = (zone: string) => Temporal.Now.plainDateISO(zone).toString();
export const addDay = (day: string, days: number) =>
  Temporal.PlainDate.from(day).add({ days }).toString();
export const localInstant = (value: string, zone: string) =>
  Temporal.PlainDateTime.from(value).toZonedDateTime(zone, { disambiguation: 'reject' }).toInstant().toString();

export function bounds(day: string, zone: string) {
  const date = Temporal.PlainDate.from(day);
  return [date, date.add({ days: 1 })].map(d => d.toZonedDateTime(zone).toInstant().toString());
}

export const localInput = (value: string, zone: string) =>
  Temporal.Instant.from(value).toZonedDateTimeISO(zone).toPlainDateTime().toString({ smallestUnit: 'second' });

export function format(value: string, zone: string, withDate = true) {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: zone, ...(withDate ? { day: 'numeric', month: 'short' } : {}),
    hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).format(new Date(value));
}

export function range(starts: string, ends: string, zone: string) {
  const acrossDays = localInput(starts, zone).slice(0, 10) !== localInput(ends, zone).slice(0, 10);
  return format(starts, zone, acrossDays) + ' — ' + format(ends, zone, acrossDays);
}
