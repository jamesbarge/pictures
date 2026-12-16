import { expect, it } from 'vitest';
import { nextTicket, ticketLabel } from './tickets';
import { toCardScreening } from './components/calendar/card-shapes';

const sold = {
	bookingUrl: 'https://example.org/1', availabilityStatus: 'sold_out' as const,
	availabilityCheckedAt: '2026-07-01T15:03:00Z'
};
const open = { bookingUrl: 'https://example.org/2', availabilityStatus: 'available' as const };
const returns = { bookingUrl: 'https://example.org/3', availabilityStatus: 'returns' as const };

it('skips sold-out bookings and prefers an ordinary showing to returns', () => {
	expect(nextTicket([sold, returns, open])).toBe(open);
	expect(nextTicket([sold, returns])).toBe(returns);
	expect(nextTicket([sold, { ...open, bookingUrl: '' }])).toBeUndefined();
});

it('does not claim current inventory from a cached or incomplete response', () => {
	expect(ticketLabel(open)).toBe('Check tickets');
	expect(ticketLabel({})).toBe('Check tickets');
	expect(ticketLabel(returns)).toBe('Check returns');
	expect(ticketLabel({ ...sold, availabilityCheckedAt: 'invalid' })).toBe('Sold out at last check');
});

it('carries the venue observation through the card adapter in London time', () => {
	const row = toCardScreening({ ...sold, id: '1', datetime: '2026-07-10T09:00:00Z', cinema: null });
	expect(ticketLabel(row)).toMatch(/Sold out when checked 1 Jul.*16:03/);
});
