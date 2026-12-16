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

interface SimilarFilm {
	id: string;
	title: string;
	year: number | null;
	posterUrl: string | null;
}

interface SimilarResponse {
	similar: SimilarFilm[];
}

export const load: PageServerLoad = async ({ params, fetch, setHeaders }) => {
	setHeaders({ 'cache-control': 'public, s-maxage=3600, stale-while-revalidate=86400' });

	// Load the full programme once. Related films are optional.
	const [detail, related] = await Promise.all([
		apiFetch<FilmDetailResponse>(`/api/films/${params.id}`, fetch).catch((cause) => {
			if (cause instanceof ApiError && cause.status === 404) error(404, 'Film not found');
			error(502, 'Could not load this film');
		}),
		apiFetch<SimilarResponse>(`/api/films/${params.id}/similar`, fetch).catch(() => ({ similar: [] }))
	]);
	return { ...detail, similar: related.similar };
};
