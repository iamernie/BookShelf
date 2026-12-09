import { db, bookSeries, books, series, statuses, userBooks } from '#lib/server/db/index.ts';
import { userPreferences } from '#lib/server/db/schema.ts';
import { eq, and, inArray } from 'drizzle-orm';
import { getSetting, getSettingAs } from './settingsService';

// Notification event types
export type NotificationEvent =
	| 'book_added'
	| 'book_completed'
	| 'goal_reached'
	| 'series_completed'
	| 'backup_completed'
	| 'abs_connection_problem'
	| 'test';

// ntfy priority levels
export type NtfyPriority = 1 | 2 | 3 | 4 | 5;

// Notification payload
export interface NotificationPayload {
	title: string;
	message: string;
	priority?: NtfyPriority;
	tags?: string[];
	click?: string;
}

// Map event types to user preference columns
const eventToPreferenceColumn: Record<NotificationEvent, keyof typeof userPreferences.$inferSelect | null> = {
	book_added: 'notifyBookAdded',
	book_completed: 'notifyBookCompleted',
	goal_reached: 'notifyGoalReached',
	series_completed: 'notifySeriesCompleted',
	backup_completed: null, // System event, no user preference
	abs_connection_problem: 'notifyAbsConnection',
	test: null // Always allowed for testing
};

/**
 * Check if ntfy notifications are enabled system-wide
 */
export async function isNtfyEnabled(): Promise<boolean> {
	return await getSettingAs<boolean>('notifications.ntfy_enabled', 'boolean');
}

/**
 * Get ntfy configuration
 */
export async function getNtfyConfig(): Promise<{ url: string; adminTopic: string; enabled: boolean }> {
	const [enabled, url, adminTopic] = await Promise.all([
		getSettingAs<boolean>('notifications.ntfy_enabled', 'boolean'),
		getSetting('notifications.ntfy_url'),
		getSetting('notifications.ntfy_admin_topic')
	]);

	return { enabled, url, adminTopic };
}

/**
 * Get user's notification preferences
 */
export async function getUserNotificationPrefs(userId: number): Promise<{
	ntfyTopic: string | null;
	ntfyEnabled: boolean;
	notifyBookAdded: boolean;
	notifyBookCompleted: boolean;
	notifyGoalReached: boolean;
	notifySeriesCompleted: boolean;
	notifyAbsConnection: boolean;
} | null> {
	const prefs = await db
		.select({
			ntfyTopic: userPreferences.ntfyTopic,
			ntfyEnabled: userPreferences.ntfyEnabled,
			notifyBookAdded: userPreferences.notifyBookAdded,
			notifyBookCompleted: userPreferences.notifyBookCompleted,
			notifyGoalReached: userPreferences.notifyGoalReached,
			notifySeriesCompleted: userPreferences.notifySeriesCompleted,
			notifyAbsConnection: userPreferences.notifyAbsConnection
		})
		.from(userPreferences)
		.where(eq(userPreferences.userId, userId))
		.get();

	if (!prefs) return null;

	return {
		ntfyTopic: prefs.ntfyTopic,
		ntfyEnabled: prefs.ntfyEnabled ?? false,
		notifyBookAdded: prefs.notifyBookAdded ?? true,
		notifyBookCompleted: prefs.notifyBookCompleted ?? true,
		notifyGoalReached: prefs.notifyGoalReached ?? true,
		notifySeriesCompleted: prefs.notifySeriesCompleted ?? true,
		notifyAbsConnection: prefs.notifyAbsConnection ?? true
	};
}

/**
 * Check if a notification should be sent for a specific event
 */
export async function shouldNotify(userId: number, event: NotificationEvent): Promise<boolean> {
	// Check system-wide setting first
	const systemEnabled = await isNtfyEnabled();
	if (!systemEnabled) return false;

	// Test notifications always go through if system is enabled
	if (event === 'test') return true;

	// System events don't need user preferences
	if (event === 'backup_completed') return true;

	// Get user preferences
	const prefs = await getUserNotificationPrefs(userId);
	if (!prefs) return false;

	// Check user's master toggle
	if (!prefs.ntfyEnabled) return false;

	// Check user has a topic configured
	if (!prefs.ntfyTopic) return false;

	// Check event-specific preference
	const prefColumn = eventToPreferenceColumn[event];
	if (prefColumn && prefColumn in prefs) {
		return prefs[prefColumn as keyof typeof prefs] as boolean;
	}

	return true;
}

// ASCII passes through; anything else becomes an RFC 2047 UTF-8 encoded word
function encodeHeaderValue(value: string): string {
	return /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value, 'utf8').toString('base64')}?=`;
}

/**
 * Send a notification via ntfy
 */
async function sendNtfy(
	url: string,
	topic: string,
	payload: NotificationPayload
): Promise<{ success: boolean; error?: string }> {
	try {
		// Remove trailing slash from URL if present
		const baseUrl = url.replace(/\/$/, '');

		const response = await fetch(`${baseUrl}/${topic}`, {
			method: 'POST',
			headers: {
				// Header values must be Latin-1 for fetch; ntfy decodes RFC 2047 encoded titles (emoji)
				'Title': encodeHeaderValue(payload.title),
				...(payload.priority && { 'Priority': payload.priority.toString() }),
				...(payload.tags && payload.tags.length > 0 && { 'Tags': payload.tags.join(',') }),
				...(payload.click && { 'Click': payload.click })
			},
			body: payload.message
		});

		if (!response.ok) {
			const errorText = await response.text();
			return { success: false, error: `ntfy error: ${response.status} ${errorText}` };
		}

		return { success: true };
	} catch (err) {
		const message = err instanceof Error ? err.message : 'Unknown error';
		console.error('[notifications] Failed to send ntfy notification:', message);
		return { success: false, error: message };
	}
}

/**
 * Send a notification to a user
 */
export async function sendNotification(
	userId: number,
	event: NotificationEvent,
	payload: NotificationPayload
): Promise<{ success: boolean; error?: string }> {
	// Check if we should send this notification
	const shouldSend = await shouldNotify(userId, event);
	if (!shouldSend) {
		return { success: false, error: 'Notification disabled or not configured' };
	}

	// Get config
	const config = await getNtfyConfig();
	const prefs = await getUserNotificationPrefs(userId);

	if (!prefs?.ntfyTopic) {
		return { success: false, error: 'User has no ntfy topic configured' };
	}

	return sendNtfy(config.url, prefs.ntfyTopic, payload);
}

/**
 * Send a system notification (to admin topic)
 */
export async function sendSystemNotification(
	payload: NotificationPayload
): Promise<{ success: boolean; error?: string }> {
	const config = await getNtfyConfig();

	if (!config.enabled) {
		return { success: false, error: 'ntfy notifications are disabled' };
	}

	if (!config.adminTopic) {
		return { success: false, error: 'No admin topic configured' };
	}

	return sendNtfy(config.url, config.adminTopic, payload);
}

/**
 * Send a test notification to a user
 */
export async function sendTestNotification(
	userId: number
): Promise<{ success: boolean; error?: string }> {
	return sendNotification(userId, 'test', {
		title: '📚 BookShelf Test',
		message: 'If you see this, notifications are working!',
		priority: 3,
		tags: ['white_check_mark', 'book']
	});
}

/**
 * Send a test notification to admin topic
 */
export async function sendAdminTestNotification(): Promise<{ success: boolean; error?: string }> {
	return sendSystemNotification({
		title: '📚 BookShelf Admin Test',
		message: 'Admin notifications are configured correctly!',
		priority: 3,
		tags: ['white_check_mark', 'gear']
	});
}

// ==================== Event-specific notification helpers ====================

const ABS_PROBLEM_TEXT: Record<string, string> = {
	key_rejected: 'Audiobookshelf no longer accepts your key, so your listening has stopped syncing. Replace the key on your Account page.',
	identity_changed: 'Your Audiobookshelf key now belongs to a different account, so your listening has stopped syncing. Replace the key on your Account page.',
	decrypt_failed: "Your saved Audiobookshelf key can't be read any more, so your listening has stopped syncing. Replace the key on your Account page."
};

/**
 * Tell a member once that their Audiobookshelf connection stopped working (the sync calls this
 * only when the error changes, never every run). Own preference, default on.
 */
export async function notifyAbsConnectionProblem(userId: number, code: string, baseUrl?: string): Promise<void> {
	await sendNotification(userId, 'abs_connection_problem', {
		title: '🎧 Audiobookshelf sync stopped',
		message: ABS_PROBLEM_TEXT[code] ?? 'Your Audiobookshelf listening has stopped syncing. Check the connection on your Account page.',
		priority: 3,
		tags: ['headphones', 'warning'],
		click: baseUrl ? `${baseUrl}/account/settings#audiobookshelf` : undefined
	});
}

/**
 * Notify when a book is added to library
 */
export async function notifyBookAdded(
	userId: number,
	book: { id: number; title: string; author?: string },
	baseUrl?: string
): Promise<void> {
	const message = book.author
		? `"${book.title}" by ${book.author} has been added to your library.`
		: `"${book.title}" has been added to your library.`;

	await sendNotification(userId, 'book_added', {
		title: '📖 Book Added',
		message,
		priority: 2,
		tags: ['book', 'heavy_plus_sign'],
		click: baseUrl ? `${baseUrl}/books/${book.id}` : undefined
	});
}

/**
 * Notify when a book is marked as completed
 */
export async function notifyBookCompleted(
	userId: number,
	book: { id: number; title: string },
	baseUrl?: string
): Promise<void> {
	await sendNotification(userId, 'book_completed', {
		title: '✅ Book Completed',
		message: `Congratulations! You finished reading "${book.title}".`,
		priority: 3,
		tags: ['book', 'white_check_mark'],
		click: baseUrl ? `${baseUrl}/books/${book.id}` : undefined
	});
}

/**
 * Notify when a reading goal is reached
 */
export async function notifyGoalReached(
	userId: number,
	goal: { target: number; type: string; year: number },
	baseUrl?: string
): Promise<void> {
	await sendNotification(userId, 'goal_reached', {
		title: '🎉 Goal Reached!',
		message: `Amazing! You've reached your ${goal.year} reading goal of ${goal.target} ${goal.type}!`,
		priority: 4,
		tags: ['tada', 'trophy'],
		click: baseUrl ? `${baseUrl}/stats/goals` : undefined
	});
}

/**
 * Notify when a series is completed
 */
export async function notifySeriesCompleted(
	userId: number,
	series: { id: number; title: string; bookCount: number },
	baseUrl?: string
): Promise<void> {
	await sendNotification(userId, 'series_completed', {
		title: '📚 Series Completed!',
		message: `You've finished the "${series.title}" series (${series.bookCount} books)!`,
		priority: 4,
		tags: ['books', 'star'],
		click: baseUrl ? `${baseUrl}/series/${series.id}` : undefined
	});
}

/**
 * Notify admin when backup is completed
 */
export async function notifyBackupCompleted(
	backupPath: string
): Promise<void> {
	await sendSystemNotification({
		title: '💾 Backup Completed',
		message: `Database backup created: ${backupPath}`,
		priority: 2,
		tags: ['floppy_disk', 'white_check_mark']
	});
}

/**
 * Check if completing books completes any series and send notifications
 * Call this after marking books as READ; each series is checked once for the whole batch
 */
export async function checkAndNotifySeriesCompletion(
	userId: number,
	bookIds: number[],
	baseUrl?: string
): Promise<void> {
	if (bookIds.length === 0) return;
	try {
		// Get the READ status ID
		const readStatus = await db
			.select({ id: statuses.id })
			.from(statuses)
			.where(eq(statuses.key, 'READ'))
			.limit(1);

		const readStatusId = readStatus[0]?.id;
		if (!readStatusId) return;

		// Get every series that contains one of these books, each once
		const bookSeriesLinks = await db
			.selectDistinct({
				seriesId: bookSeries.seriesId,
				seriesTitle: series.title
			})
			.from(bookSeries)
			.innerJoin(series, eq(bookSeries.seriesId, series.id))
			.where(inArray(bookSeries.bookId, bookIds));
		const completedIds = new Set(bookIds);

		for (const link of bookSeriesLinks) {
			// The user's own books in this series, with their own status
			const seriesBooks = await db
				.select({
					bookId: bookSeries.bookId,
					statusId: userBooks.statusId
				})
				.from(bookSeries)
				.innerJoin(userBooks, and(eq(userBooks.bookId, bookSeries.bookId), eq(userBooks.userId, userId)))
				.where(eq(bookSeries.seriesId, link.seriesId));

			const totalBooks = seriesBooks.length;
			if (totalBooks === 0) continue;

			// Count how many are read (include the ones we just marked)
			const readBooks = seriesBooks.filter(b =>
				b.statusId === readStatusId || completedIds.has(b.bookId)
			).length;

			// If all books are now read, the series is complete!
			if (readBooks === totalBooks) {
				await notifySeriesCompleted(userId, {
					id: link.seriesId,
					title: link.seriesTitle,
					bookCount: totalBooks
				}, baseUrl);
			}
		}
	} catch (err) {
		console.error('[notifications] Failed to check series completion:', err);
	}
}
