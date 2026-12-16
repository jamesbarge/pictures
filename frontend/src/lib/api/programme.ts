import { addDaysToDateString, londonDateTime } from '$lib/london-date';
import type { ApiScreening } from '$lib/server/api';
import { apiGet } from './client';

// This endpoint returns the entire bounded interval when limit and cursor are
// omitted. Supplying limit without walking the cursor silently drops later days.
export function programmePath(start: Date, end: Date) {
	return `/api/screenings?startDate=${start.toISOString()}&endDate=${end.toISOString()}`;
}

export function missingDates(through: string, from: string | null, to: string | null) {
	if (!from && !to) return null;
	const next = addDaysToDateString(through, 1);
	const first = from && from > next ? from : next;
	// An open-ended filter anchors a rolling fortnight, just like initial load.
	const last = to ?? addDaysToDateString(from!, 13);
	return last < first ? null : { first, last };
}

export async function loadExtraDates(first: string, last: string, signal: AbortSignal) {
	const rows = [];
	// Keep every interval within the same bounds as the initial request, even
	// if a search spans the API's 60-day clamp or a clock change.
	for (let day = first; day <= last;) {
		const next = addDaysToDateString(day, 14);
		const until = next > last ? addDaysToDateString(last, 1) : next;
		const end = new Date(londonDateTime(until).getTime() - 1);
		const path = programmePath(londonDateTime(day), end);
		const { screenings } = await apiGet<{ screenings: ApiScreening[] }>(path, { signal });
		for (const s of screenings) {
			rows.push({
				...s,
				film: { ...s.film, director: s.film.directors?.[0] ?? null, genres: s.film.genres ?? [] }
			});
		}
		day = until;
	}
	return rows;
}
