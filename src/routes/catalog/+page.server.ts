import type { PageServerLoad } from './$types';
import { getAuthors } from '#lib/server/services/authorService.ts';
import { getGenres } from '#lib/server/services/genreService.ts';
import { getTags } from '#lib/server/services/tagService.ts';
import { getAllSeries } from '#lib/server/services/seriesService.ts';
import { getNarrators } from '#lib/server/services/narratorService.ts';
import { getFormats } from '#lib/server/services/formatService.ts';
import { getStatuses } from '#lib/server/services/statusService.ts';
import { canManageEntities, hasPermission, isAdmin, Permission } from '#lib/server/services/permissionService.ts';

export const load: PageServerLoad = async ({ url, locals }) => {
	const tab = url.searchParams.get('tab') || 'authors';
	const search = url.searchParams.get('search') || '';
	const page = parseInt(url.searchParams.get('page') || '1');
	const limit = 50;

	// Load data based on active tab
	let items: unknown[] = [];
	let total = 0;

	switch (tab) {
		case 'authors': {
			const result = await getAuthors({ search, page, limit, viewer: locals.user });
			items = result.items;
			total = result.total;
			break;
		}
		case 'genres': {
			const result = await getGenres({ search, viewer: locals.user });
			items = result.items;
			total = result.total;
			break;
		}
		case 'tags': {
			const result = await getTags({ search, viewer: locals.user });
			items = result.items;
			total = result.total;
			break;
		}
		case 'series': {
			const result = await getAllSeries({ search, page, limit, viewer: locals.user });
			items = result.items;
			total = result.total;
			break;
		}
		case 'narrators': {
			const result = await getNarrators({ search, viewer: locals.user });
			items = result.items;
			total = result.total;
			break;
		}
		case 'formats': {
			const result = await getFormats({ search, viewer: locals.user });
			items = result.items;
			total = result.total;
			break;
		}
		case 'statuses': {
			const statusList = await getStatuses(locals.user?.id);
			items = statusList;
			total = statusList.length;
			break;
		}
	}

	return {
		tab,
		search,
		page,
		limit,
		items,
		total,
		// Entity, genre, tag and format edit and delete are catalog-editor writes; creating stays open
		// to book adders; merging is admin-only, as /api/catalog/merge
		canEdit: canManageEntities(locals.user ?? null),
		canCreate: hasPermission(locals.user ?? null, Permission.ADD_BOOKS),
		canMerge: isAdmin(locals.user ?? null)
	};
};
