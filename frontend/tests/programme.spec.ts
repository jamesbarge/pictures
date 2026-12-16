import { expect, test } from '@playwright/test';
import { dismissConsent } from './base-url';
import { addDaysToDateString, londonDateString, londonDateTime } from '../src/lib/london-date';

test('a distant date loads its own programme and recovers from a failed request', async ({ page, context }) => {
	await dismissConsent(context);
	const today = londonDateString(new Date());
	const date = addDaysToDateString(today, 20);
	let requests = 0;
	await page.route('**/api/screenings?**', async (route) => {
		const query = new URL(route.request().url()).searchParams;
		if (query.get('startDate') !== londonDateTime(date).toISOString()) return route.continue();
		if (++requests === 1) return route.fulfill({ status: 503 });
		await route.fulfill({ json: { screenings: [{
			id: 'future', datetime: londonDateTime(date, 19).toISOString(),
			film: { id: 'distant', title: 'A Distant Screening', year: 1980, directors: ['A. Director'] },
			cinema: { id: 'rio', name: 'Rio' }, bookingUrl: 'https://example.org/tickets'
		}] } });
	});
	await page.goto('/');
	const menu = page.getByRole('button', { name: /^Open menu/ });
	if (await menu.isVisible()) await menu.click();
	await page.getByRole('button', { name: 'Pick a date' }).click();
	if (today.slice(0, 7) !== date.slice(0, 7)) {
		await page.getByRole('button', { name: 'Next month' }).click();
	}
	await page.getByRole('button', { name: date, exact: true }).click();
	const done = page.getByRole('button', { name: /^Done/ });
	await expect(page.locator('.empty-action button')).toBeAttached();
	if (await done.isVisible()) {
		await expect(done).toHaveText('Done');
		await done.click();
	}
	await expect(page.getByText('No screenings found', { exact: true })).toHaveCount(0);
	await page.getByRole('button', { name: 'Try again' }).click();
	await expect(page.getByRole('heading', { name: /A Distant Screening/i })).toBeVisible();
	expect(requests).toBe(2);
});
