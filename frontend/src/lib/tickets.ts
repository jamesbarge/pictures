import type { AvailabilityStatus } from '$lib/types';

export interface TicketObservation {
	availabilityStatus?: AvailabilityStatus | null;
	availabilityCheckedAt?: string | null;
}

/** Preserve the optional API shape on initial loads and later date requests. */
export function ticketFields(row: TicketObservation): TicketObservation {
	return {
		availabilityStatus: row.availabilityStatus,
		availabilityCheckedAt: row.availabilityCheckedAt
	};
}

const checkedAt = new Intl.DateTimeFormat('en-GB', {
	timeZone: 'Europe/London', day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'
});

// Even a freshly generated page can contain old observations. Report what the
// venue said at the last check and leave live inventory to the box office.
export function ticketLabel(row: TicketObservation) {
	if (row.availabilityStatus === 'returns') return 'Check returns';
	if (row.availabilityStatus !== 'sold_out') return 'Check tickets';
	const when = Date.parse(row.availabilityCheckedAt ?? '');
	return Number.isFinite(when) ? `Sold out when checked ${checkedAt.format(when)}` : 'Sold out at last check';
}

export function nextTicket<T extends TicketObservation & { bookingUrl?: string | null }>(rows: T[]) {
	const linked = rows.filter((row) => row.bookingUrl);
	return linked.find((row) => row.availabilityStatus !== 'sold_out' && row.availabilityStatus !== 'returns')
		?? linked.find((row) => row.availabilityStatus === 'returns');
}
