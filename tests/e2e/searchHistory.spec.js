const { test, expect } = require('@playwright/test');

async function doBenchmarkSearch(page) {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    // Wait until the district list has been populated by the API.
    await page.waitForFunction(() => document.querySelectorAll('#districtSelect option').length > 1, null, { timeout: 15000 });
    await page.locator('#districtSelect').selectOption({ label: 'Coimbatore' });
    await expect(page.locator('#talukSelect')).toBeEnabled();
    await page.locator('#talukSelect').selectOption({ label: 'Coimbatore South' });
    await page.locator('#villageInput').fill('Alanthurai (TP)');
    await page.locator('#surveyInput').fill('142/1');
    await page.locator('#searchBtn').click();
    await expect(page.locator('#resultsSection')).toBeVisible({ timeout: 8000 });
}

async function backToSearch(page) {
    await page.locator('#newSearchBtn').click();
    await expect(page.locator('#search-section')).toBeVisible();
    await expect(page.locator('#historyCard')).toBeVisible();
}

test.describe('LandGuard Search History', () => {

    test('H1. Recent Searches starts empty, then records a completed search', async ({ page }) => {
        await page.goto('/');
        await expect(page.locator('#historyEmpty')).toBeVisible();
        await expect(page.locator('#historyEmpty')).toContainText('No searches yet');
        await expect(page.locator('#clearHistoryBtn')).toBeDisabled();

        await doBenchmarkSearch(page);
        await backToSearch(page);

        const list = page.locator('#historyList');
        await expect(list).toContainText('Alanthurai (TP)');
        await expect(list).toContainText('142/1');
        await expect(list).toContainText('Demo record');
        await expect(page.locator('#clearHistoryBtn')).toBeEnabled();
    });

    test('H2. View Report re-runs the search and shows the report', async ({ page }) => {
        await doBenchmarkSearch(page);
        await backToSearch(page);

        await page.locator('[data-history-view]').first().click();
        await expect(page.locator('#resultsSection')).toBeVisible({ timeout: 8000 });
        await expect(page.locator('#courtCard')).toContainText('OS No. 342/2022');
    });

    test('H3. Delete removes a single history entry', async ({ page }) => {
        await doBenchmarkSearch(page);
        await backToSearch(page);

        await page.locator('[data-history-delete]').first().click();
        await expect(page.locator('#historyList')).not.toContainText('Alanthurai (TP)');
        await expect(page.locator('#historyEmpty')).toBeVisible();
    });

    test('H4. Clear All History asks for confirmation and empties the list', async ({ page }) => {
        page.on('dialog', dialog => dialog.accept());

        await doBenchmarkSearch(page);
        await backToSearch(page);
        await expect(page.locator('#historyList')).toContainText('142/1');

        // Second search creates a second entry.
        await page.locator('#districtSelect').selectOption({ label: 'Coimbatore' });
        await expect(page.locator('#talukSelect')).toBeEnabled();
        await page.locator('#talukSelect').selectOption({ label: 'Coimbatore South' });
        await page.locator('#villageInput').fill('Alanthurai (TP)');
        await page.locator('#surveyInput').fill('142/1');
        await page.locator('#searchBtn').click();
        await expect(page.locator('#resultsSection')).toBeVisible({ timeout: 8000 });
        await backToSearch(page);
        await expect(page.locator('#historyList .history-item')).toHaveCount(2);

        await page.locator('#clearHistoryBtn').click();
        await expect(page.locator('#historyEmpty')).toBeVisible();
        await expect(page.locator('#historyList .history-item')).toHaveCount(0);
        await expect(page.locator('#clearHistoryBtn')).toBeDisabled();
    });

    test('H5. A different browser context cannot see this history', async ({ browser }) => {
        // Two full browser contexts exceed the default 30s budget on slow networks.
        test.setTimeout(90000);
        const ctxA = await browser.newContext();
        const pageA = await ctxA.newPage();
        await doBenchmarkSearch(pageA);
        await backToSearch(pageA);
        await expect(pageA.locator('#historyList')).toContainText('142/1');
        await ctxA.close();

        const ctxB = await browser.newContext();
        const pageB = await ctxB.newPage();
        await pageB.goto('http://127.0.0.1:8765/', { waitUntil: 'domcontentloaded' });
        await pageB.waitForFunction(() => document.querySelectorAll('#districtSelect option').length > 1, null, { timeout: 15000 });
        await expect(pageB.locator('#historyEmpty')).toBeVisible();
        await expect(pageB.locator('#historyList')).not.toContainText('142/1');
        await ctxB.close();
    });
});
