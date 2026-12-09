import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import adapter from '@sveltejs/adapter-node';
import { defineConfig } from 'vite';
import { readFileSync } from 'fs';

// Read version from package.json at build time
const pkg = JSON.parse(readFileSync('./package.json', 'utf-8'));

export default defineConfig({
	plugins: [
		sveltekit({
			adapter: adapter(),
			preprocess: vitePreprocess(),
			// Allow all origins for self-hosted deployments
			// Users may access via different origins (IP, hostname, reverse proxy)
			// API routes are protected by session authentication
			csrf: {
				trustedOrigins: ['*']
			}
		})
	],
	define: {
		// Inject version as a global constant at build time
		__APP_VERSION__: JSON.stringify(pkg.version)
	},
	build: {
		target: 'es2022'
	},
	server: {
		port: 5173,
		host: true
	}
});
