import { describe, expect, it } from 'vitest';

import { formatLeaveBy, getReachableScreenings } from './travel-time';

describe('formatLeaveBy', () => {
	it('formats departure times in London', () => {
		expect(formatLeaveBy(new Date('2026-06-09T17:12:00Z'), 60)).toBe(
			'Leave by 6:12 pm'
		);
	});
});

it('keeps sold-out and returns-only listings out of departure recommendations', () => {
	const row = {
		id: 'show', datetime: '2026-12-18T18:30Z',
		cinema: { id: 'rio', name: 'Rio', shortName: null },
		film: { id: 'one', title: 'Tenet', runtime: 150 }
	};
	const results = getReachableScreenings(
		[{ ...row, id: 'sold', availabilityStatus: 'sold_out' }, { ...row, id: 'returns', availabilityStatus: 'returns' }, row],
		{ rio: { minutes: 20, mode: 'walking' } },
		new Date('2026-12-18T23:00Z'), new Date('2026-12-18T18:05Z')
	);
	expect(results.map(r => r.id)).toEqual(['show']);
});
