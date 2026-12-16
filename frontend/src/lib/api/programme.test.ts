import { afterEach, describe, expect, it, vi } from 'vitest';
import { parseQuery } from '$lib/search/parse-query';
import { lastLondonDay } from '$lib/london-date';
import { loadExtraDates, missingDates } from './programme';
import { load as filmPage } from '../../routes/film/[id]/+page';
import { load as film } from '../../routes/film/[id]/+page.server';
import { load as weekend } from '../../routes/this-weekend/+page.server';
import { load as tonight } from '../../routes/tonight/+page.server';
import { load as reachable } from '../../routes/reachable/+page.server';

vi.mock('$env/dynamic/private', () => ({ env: {} }));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

describe('programme coverage', () => {
	it.each([weekend, tonight, reachable])('keeps every screening in the bounded server request', async (load) => {
		const screenings = Array.from({ length: 699 }, (_, i) => ({
			id: String(i), film: { id: 'one' }, cinema: { id: 'rio' }
		}));
		const fetch = vi.fn(async (url: string) => {
			const query = new URL(url).searchParams;
			expect(query.has('startDate') && query.has('endDate')).toBe(true);
			const limit = Number(query.get('limit')) || screenings.length;
			return Response.json({ screenings: screenings.slice(0, limit) });
		});
		const result = await load({ fetch, setHeaders: vi.fn() } as never);
		expect(result?.screenings.map((s: { id: string }) => s.id)).toEqual(screenings.map((s) => s.id));
	});

	it.each([['next week', '2026-05-27'], ['next weekend', '2026-05-24']])(
		'stops at the last requested day for %s', (query, last) => {
			const parsed = parseQuery(query, new Date('2026-05-14T12:00:00Z'));
			expect(lastLondonDay(parsed.dateTo!)).toBe(last);
		}
	);

	it('fetches a film only once and keeps its showings if similar films fail', async () => {
		const fetch = vi.fn(async (url: string) => url.endsWith('/similar')
			? new Response(null, { status: 503 })
			: Response.json({ film: { id: 'one' }, screenings: [{ id: 'late' }] }));
		const params = { id: 'one' };
		const data = await film({ params, fetch, setHeaders: vi.fn() } as never);
		const result = await filmPage({ data, params, fetch } as never);
		expect(fetch.mock.calls.filter(([url]) => url.endsWith('/films/one'))).toHaveLength(1);
		expect(result).toMatchObject({ screenings: [{ id: 'late' }], similar: [] });
	});

	it.each([[400, 404], [404, 404], [429, 429], [503, 502]])('maps film API %i to %i', async (status, expected) => {
		const fetch = vi.fn(async () => new Response(null, { status }));
		await expect(film({ params: { id: 'one' }, fetch, setHeaders: vi.fn() } as never))
			.rejects.toMatchObject({ status: expected });
	});

	it('only requests dates missing from the initial fortnight', () => {
		const through = '2026-12-29';
		expect(missingDates(through, '2026-12-16', null)).toBeNull();
		expect(missingDates(through, '2026-12-17', null)).toEqual({ first: '2026-12-30', last: '2026-12-30' });
		expect(missingDates(through, through, through)).toBeNull();
		expect(missingDates(through, '2026-12-27', '2026-12-31')).toEqual({ first: '2026-12-30', last: '2026-12-31' });
		expect(missingDates(through, '2027-01-01', null)).toEqual({ first: '2027-01-01', last: '2027-01-14' });
	});

	it.each([
		['2026-03-29', '2026-03-29T00:00:00.000Z', '2026-03-29T22:59:59.999Z'],
		['2026-10-25', '2026-10-24T23:00:00.000Z', '2026-10-25T23:59:59.999Z']
	])('loads the full London day on %s', async (day, start, end) => {
		const fetch = vi.fn(async () => Response.json({ screenings: [] }));
		vi.stubGlobal('fetch', fetch);
		const { signal } = new AbortController();
		await loadExtraDates(day, day, signal);
		expect(fetch).toHaveBeenCalledWith(`/api/screenings?startDate=${start}&endDate=${end}`, expect.objectContaining({ signal }));
	});

	it('does not present the first fortnight as complete if the second fails', async () => {
		vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ screenings: [] }))
			.mockResolvedValueOnce(new Response(null, { status: 502 })));
		await expect(loadExtraDates('2026-12-01', '2026-12-15', new AbortController().signal)).rejects.toThrow('502');
	});
});
