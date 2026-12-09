import type { RequestHandler } from './$types';
import { generateBooksFeed, getOPDSConfig } from '#lib/server/services/opdsService.ts';

const OPDS_MIME = 'application/atom+xml;profile=opds-catalog;kind=acquisition';

export const GET: RequestHandler = async ({ url, locals }) => {
	const baseUrl = `${url.protocol}//${url.host}`;
	const config = getOPDSConfig(baseUrl);

	const page = parseInt(url.searchParams.get('page') || '1');

	const xml = await generateBooksFeed(config, locals.user, { page, orderBy: 'recent' });

	return new Response(xml, {
		headers: {
			'Content-Type': OPDS_MIME,
			'Cache-Control': 'private, max-age=0'
		}
	});
};
