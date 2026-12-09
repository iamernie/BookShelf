import type { RequestHandler } from './$types';
import { generateRootCatalog, getOPDSConfig } from '#lib/server/services/opdsService.ts';

const OPDS_MIME = 'application/atom+xml;profile=opds-catalog;kind=navigation';

export const GET: RequestHandler = async ({ url }) => {
	const baseUrl = `${url.protocol}//${url.host}`;
	const config = getOPDSConfig(baseUrl);

	const xml = generateRootCatalog(config);

	return new Response(xml, {
		headers: {
			'Content-Type': OPDS_MIME,
			'Cache-Control': 'private, max-age=0'
		}
	});
};
