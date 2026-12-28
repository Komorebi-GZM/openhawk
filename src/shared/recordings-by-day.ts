export const recordingsByDay = (days: number): string =>
  `select toDate(first_timestamp) as day, count() as value
from session_recordings
where first_timestamp >= today() - interval ${days} day
group by day
order by day`;

// Never execute supplied text on Postgres.
export const recordingWindow = (text: string): number | undefined => {
  const days = Number(
    /interval (?<days>\d{1,3}) day\b/u.exec(text)?.groups?.["days"],
  );
  return days >= 1 && days <= 365 && text.trim() === recordingsByDay(days)
    ? days
    : undefined;
};
