import type { PageServerLoad } from './$types';
import { error } from '@sveltejs/kit';
import { getShelfById, getShelfBooks } from '#lib/server/services/magicShelfService.ts';
import { getBooksCardData } from '#lib/server/services/bookService.ts';
import { db, statuses, genres, formats, authors, series, tags, narrators } from '#lib/server/db/index.ts';
import { asc, sql } from 'drizzle-orm';
import { reachableEntityCond } from '#lib/server/services/libraryShareService.ts';

export const load: PageServerLoad = async ({ params, url, locals }) => {
	const id = parseInt(params.id);
	if (isNaN(id)) {
		throw error(400, 'Invalid shelf ID');
	}

	const shelf = await getShelfById(id);
	if (!shelf) {
		throw error(404, 'Shelf not found');
	}

	// Check access
	if (!locals.user) {
		throw error(401, 'Unauthorized');
	}
	if (!shelf.isPublic && shelf.userId !== locals.user.id) {
		throw error(403, 'Access denied');
	}

	const page = parseInt(url.searchParams.get('page') || '1');
	const limit = parseInt(url.searchParams.get('limit') || '24');

	// Load shelf books and filter options in parallel
	const [result, statusList, genreList, formatList, authorList, seriesList, tagList, narratorList] = await Promise.all([
		getShelfBooks(id, { page, limit, userId: locals.user.id }),
		db.select({ id: statuses.id, name: statuses.name }).from(statuses).orderBy(asc(statuses.sortOrder)),
		db.select({ id: genres.id, name: genres.name }).from(genres).orderBy(asc(genres.name)),
		db.select({ id: formats.id, name: formats.name }).from(formats).orderBy(asc(formats.name)),
		// Entity pickers list only what the viewer can see
		db.select({ id: authors.id, name: authors.name }).from(authors).where(reachableEntityCond(locals.user, 'author', sql`${authors.id}`)).orderBy(asc(authors.name)),
		db.select({ id: series.id, name: series.title }).from(series).where(reachableEntityCond(locals.user, 'series', sql`${series.id}`)).orderBy(asc(series.title)),
		db.select({ id: tags.id, name: tags.name }).from(tags).orderBy(asc(tags.name)),
		db.select({ id: narrators.id, name: narrators.name }).from(narrators).where(reachableEntityCond(locals.user, 'narrator', sql`${narrators.id}`)).orderBy(asc(narrators.name))
	]);

	// getShelfBooks returns raw book rows; enrich this page with author/series/status/etc. (order preserved)
	const rawBooks = result?.books || [];
	const cardData = await getBooksCardData(rawBooks.map(b => b.id), locals.user?.id ?? null);
	const cardMap = new Map(cardData.map(b => [b.id, b]));
	const books = rawBooks.map(b => ({ ...b, ...cardMap.get(b.id) }));

	return {
		shelf: {
			...shelf,
			filterJson: JSON.parse(shelf.filterJson)
		},
		books,
		pagination: {
			page: result?.page || 1,
			limit: result?.limit || 24,
			total: result?.total || 0,
			totalPages: result?.totalPages || 0
		},
		statuses: statusList,
		genres: genreList,
		formats: formatList,
		authors: authorList,
		series: seriesList.map(s => ({ id: s.id, name: s.name })),
		tags: tagList,
		narrators: narratorList
	};
};
