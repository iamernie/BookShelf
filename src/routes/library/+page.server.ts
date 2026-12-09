import type { PageServerLoad } from './$types';
import { db, books, authors, bookAuthors, bookSeries, series, genres, statuses, userBooks } from '#lib/server/db/index.ts';
import { eq, sql, and, desc, asc, or, like } from 'drizzle-orm';
import { getLibraryOverview } from '#lib/server/services/statsService.ts';
import { createLogger } from '#lib/server/services/loggerService.ts';
import { getSettingAs } from '#lib/server/services/settingsService.ts';
import { personalCols } from '#lib/server/services/personalState.ts';
import { reachableBookCond, sharedByForViewer } from '#lib/server/services/libraryShareService.ts';

const log = createLogger('library-page');

export const load: PageServerLoad = async ({ url, locals }) => {
	const page = parseInt(url.searchParams.get('page') || '1');
	const limit = parseInt(url.searchParams.get('limit') || '24');
	const publicLibraryEnabled = await getSettingAs<boolean>('library.enable_public_library', 'boolean');
	// Default to personal library if public library is disabled
	const defaultFilter = publicLibraryEnabled ? 'public' : 'personal';
	const requestedFilter = url.searchParams.get('library') || defaultFilter;
	// Unknown values fall back to the personal library
	const libraryFilter = ['public', 'personal', 'all'].includes(requestedFilter) ? requestedFilter : 'personal';
	const search = url.searchParams.get('q') || '';
	const sortField = url.searchParams.get('sort') || 'createdAt';
	const sortOrder = url.searchParams.get('order') || 'desc';
	const genreId = url.searchParams.get('genre') ? parseInt(url.searchParams.get('genre')!) : null;

	const userId = locals.user?.id;

	log.debug(`Library page load: filter=${libraryFilter}, userId=${userId}`);

	// Build base query
	const conditions = [];

	// Library filter
	if (libraryFilter === 'public') {
		// Show books in the public library
		conditions.push(eq(books.libraryType, 'public'));
	} else if (libraryFilter === 'all') {
		// Every book the viewer can see: for members public, own, shared and ownerless; for admins and librarians every book
		conditions.push(reachableBookCond(locals.user));
	} else if (!userId) {
		conditions.push(sql`1=0`);
	} else {
		// Show only books that the user has added to their personal library (user_books table)
		log.debug(`Filtering personal library for user ${userId}`);

		// Debug: Check how many books are in user's library
		const userBookCount = await db
			.select({ count: sql<number>`count(*)` })
			.from(userBooks)
			.where(eq(userBooks.userId, userId));
		log.debug(`User ${userId} has ${userBookCount[0]?.count || 0} books in their library`);

		conditions.push(
			sql`${books.id} IN (SELECT bookId FROM user_books WHERE userId = ${userId})`
		);
	}

	// Search filter
	if (search) {
		conditions.push(
			or(
				like(books.title, `%${search}%`),
				sql`EXISTS (
					SELECT 1 FROM bookauthors ba
					JOIN authors a ON ba.authorId = a.id
					WHERE ba.bookId = books.id AND a.name LIKE ${'%' + search + '%'}
				)`
			)
		);
	}

	// Genre filter
	if (genreId) {
		conditions.push(eq(books.genreId, genreId));
	}

	// Rating on the cards and the rating sort are the viewer's own, never the owner's row
	const personal = personalCols(userId);

	// Count total
	const countQuery = db
		.select({ count: sql<number>`count(*)` })
		.from(books);

	if (conditions.length > 0) {
		countQuery.where(and(...conditions));
	}

	const totalResult = await countQuery;
	const total = totalResult[0]?.count || 0;

	// Get paginated books
	let booksQuery = db
		.select({
			id: books.id,
			title: books.title,
			coverImageUrl: books.coverImageUrl,
			originalCoverUrl: books.originalCoverUrl,
			rating: personal.cols.rating,
			libraryType: books.libraryType,
			ownerId: books.ownerId,
			pageCount: books.pageCount,
			createdAt: books.createdAt,
			absItemId: books.absItemId,
			// Whether there is an ebook; the server file path itself is never sent
			hasEbook: sql<boolean>`(${books.ebookPath} IS NOT NULL AND ${books.ebookPath} != '')`,
			releaseDate: books.releaseDate,
			genreId: books.genreId,
			genreName: genres.name,
			genreColor: genres.color
		})
		.from(books)
		.leftJoin(personal.table, personal.on)
		.leftJoin(genres, eq(books.genreId, genres.id));

	if (conditions.length > 0) {
		booksQuery = booksQuery.where(and(...conditions)) as typeof booksQuery;
	}

	// Sort - use explicit column mapping
	type SortableBookColumn = typeof books.title | typeof books.createdAt | typeof personal.cols.rating;
	let sortColumn: SortableBookColumn;
	switch (sortField) {
		case 'title': sortColumn = books.title; break;
		case 'rating': sortColumn = personal.cols.rating; break;
		default: sortColumn = books.createdAt;
	}
	booksQuery = booksQuery
		.orderBy(sortOrder === 'desc' ? desc(sortColumn) : asc(sortColumn))
		.limit(limit)
		.offset((page - 1) * limit) as typeof booksQuery;

	const bookResults = await booksQuery;

	// Get authors for each book
	const bookIds = bookResults.map(b => b.id);
	const authorsData = bookIds.length > 0
		? await db
				.select({
					bookId: bookAuthors.bookId,
					authorName: authors.name
				})
				.from(bookAuthors)
				.innerJoin(authors, eq(bookAuthors.authorId, authors.id))
				.where(sql`${bookAuthors.bookId} IN (${sql.join(bookIds.map(id => sql`${id}`), sql`, `)})`)
		: [];

	// Group authors by book
	const authorsByBook = new Map<number, string[]>();
	for (const a of authorsData) {
		if (!authorsByBook.has(a.bookId)) {
			authorsByBook.set(a.bookId, []);
		}
		authorsByBook.get(a.bookId)!.push(a.authorName);
	}

	// Primary series per book (the junction's own number), for the card's series line
	const seriesData = bookIds.length > 0
		? await db
				.select({
					bookId: bookSeries.bookId,
					seriesName: series.title,
					bookNum: bookSeries.bookNum
				})
				.from(bookSeries)
				.innerJoin(series, eq(bookSeries.seriesId, series.id))
				.where(sql`${bookSeries.bookId} IN (${sql.join(bookIds.map(id => sql`${id}`), sql`, `)})`)
				.orderBy(desc(bookSeries.isPrimary), asc(bookSeries.displayOrder))
		: [];
	const seriesByBook = new Map<number, { seriesName: string; bookNum: number | null }>();
	for (const s of seriesData) {
		if (!seriesByBook.has(s.bookId)) {
			seriesByBook.set(s.bookId, { seriesName: s.seriesName, bookNum: s.bookNum });
		}
	}

	// Check which books are in user's library (if logged in)
	let userLibraryBookIds = new Set<number>();
	if (userId && bookIds.length > 0) {
		const userLibrary = await db
			.select({ bookId: userBooks.bookId })
			.from(userBooks)
			.where(
				and(
					eq(userBooks.userId, userId),
					sql`${userBooks.bookId} IN (${sql.join(bookIds.map(id => sql`${id}`), sql`, `)})`
				)
			);
		userLibraryBookIds = new Set(userLibrary.map(ub => ub.bookId));
	}

	// "Shared by" on public cards is admin-only; the owner id itself never leaves the server
	const sharedBy = await sharedByForViewer(locals.user, bookResults);

	// Format books for display
	const booksWithDetails = bookResults.map(({ ownerId: _ownerId, hasEbook, ...book }) => ({
		...book,
		hasEbook: !!hasEbook,
		seriesName: seriesByBook.get(book.id)?.seriesName ?? null,
		bookNum: seriesByBook.get(book.id)?.bookNum ?? null,
		authors: authorsByBook.get(book.id) || [],
		inUserLibrary: userLibraryBookIds.has(book.id),
		sharedBy: sharedBy.get(book.id) ?? null
	}));

	// Get library overview stats
	const libraryStats = locals.user ? await getLibraryOverview(locals.user) : null;

	// Get all genres for filter
	const allGenres = await db
		.select({
			id: genres.id,
			name: genres.name,
			color: genres.color
		})
		.from(genres)
		.orderBy(asc(genres.displayOrder), asc(genres.name));

	return {
		books: booksWithDetails,
		pagination: {
			page,
			limit,
			total,
			totalPages: Math.ceil(total / limit)
		},
		filters: {
			library: libraryFilter,
			search,
			sort: sortField,
			order: sortOrder,
			genre: genreId
		},
		libraryStats,
		genres: allGenres,
		user: locals.user,
		publicLibraryEnabled
	};
};
