import { ApiError } from '$lib/api/client';
import type { Film, Screening } from '$lib/types';
import { error } from '@sveltejs/kit';
import type { PageServerLoad } from './$types';
import { apiFetch } from '$lib/server/api';
import type { Config } from '@sveltejs/adapter-vercel';

export const config: Config = {
	isr: { expiration: 3600, allowQuery: [] }
};

interface FilmDetailResponse {
	film: Film;
	screenings: Array<Pick<Screening, 'id' | 'datetime' | 'format' | 'screen' | 'bookingUrl' | 'availabilityStatus'> & {
		availabilityCheckedAt?: string | null;
		cinema: { id: string; name: string; shortName: string | null };
	}>;
	meta: { screeningCount: number };
}

export const load: PageServerLoad = async ({ params, fetch, setHeaders }) => {
	setHeaders({ 'cache-control': 'public, s-maxage=3600, stale-while-revalidate=86400' });

	try {
		return await apiFetch<FilmDetailResponse>(`/api/films/${params.id}`, fetch);
	} catch (cause) {
		if (cause instanceof ApiError) {
			if (cause.status === 400 || cause.status === 404) error(404, 'Film not found');
			if (cause.status >= 400 && cause.status < 500) error(cause.status, 'Could not load this film');
		}
		error(502, 'Could not load this film');
	}
};
