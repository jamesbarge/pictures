import { apiGet } from '$lib/api/client';
import type { PageLoad } from './$types';

interface SimilarFilm {
	id: string;
	title: string;
	year: number | null;
	posterUrl: string | null;
}

interface SimilarResponse {
	similar: SimilarFilm[];
}

// Reuse the server's full programme. Keep recommendations on their own
// cache lifetime so later navigations can recover after a TMDB outage.
export const load: PageLoad = async ({ data, params, fetch }) => {
	const related = await apiGet<SimilarResponse>(`/api/films/${params.id}/similar`, { fetch })
		.catch(() => ({ similar: [] }));
	return { ...data, similar: related.similar };
};
