export const MINUTE = 60_000;
export const DAY = 24 * 60 * MINUTE;
const OPENS = 9 * 60 * MINUTE;
const CLOSES = 17 * 60 * MINUTE;

/** The farthest ahead a guest may book. */
export const HORIZON = 90 * DAY;

export const startOfDay = (time: number) => time - (time % DAY);

/** The start times of one day, back to back from 09:00 to 17:00 UTC. */
export const daySlots = (day: number, durationMinutes: number) => {
  const length = durationMinutes * MINUTE;
  const midnight = startOfDay(day);
  const starts: number[] = [];
  for (
    let at = midnight + OPENS;
    at + length <= midnight + CLOSES;
    at += length
  )
    starts.push(at);
  return starts;
};

export const isSlot = (startsAt: number, durationMinutes: number) =>
  daySlots(startsAt, durationMinutes).includes(startsAt);

export const overlaps = (
  a: { startsAt: number; endsAt: number },
  b: { startsAt: number; endsAt: number },
) => a.startsAt < b.endsAt && b.startsAt < a.endsAt;
