import type { PageServerLoad } from './$types';
import { error } from '@sveltejs/kit';
import { canReachBook } from '#lib/server/services/libraryShareService.ts';
import { getBookById, getStatuses, getGenres, getFormats, getNarrators, getTags, getAllAuthors, getAllSeries } from '#lib/server/services/bookService.ts';
import { getAllMediaSources, getBookMediaSources } from '#lib/server/services/mediaSourceService.ts';
import { getAbsLinkBaseUrl } from '#lib/server/services/absService.ts';

export const load: PageServerLoad = async ({ params, locals }) => {
	const id = parseInt(params.id);
	if (isNaN(id)) {
		throw error(404, 'Book not found');
	}

	// A book the viewer can't reach doesn't open; personal fields on it are the viewer's own
	if (!locals.user || !(await canReachBook(locals.user.id, id))) {
		throw error(404, 'Book not found');
	}

	const book = await getBookById(id, locals.user.id);
	if (!book) {
		throw error(404, 'Book not found');
	}

	const [statuses, genres, formats, narrators, tags, authors, series, mediaSources, bookMediaSources, absBaseUrl] = await Promise.all([
		getStatuses(),
		getGenres(),
		getFormats(),
		getNarrators(locals.user),
		getTags(),
		getAllAuthors(locals.user),
		getAllSeries(locals.user),
		getAllMediaSources(locals.user?.id),
		getBookMediaSources(id),
		getAbsLinkBaseUrl()
	]);

	return {
		book,
		bookMediaSources,
		absBaseUrl,
		isAdmin: locals.user?.role === 'admin',
		options: {
			statuses,
			genres,
			formats,
			narrators,
			tags,
			authors,
			series,
			mediaSources
		}
	};
};
