const { test, expect } = require('@playwright/test');

async function gotoSearchReady(page) {
    await page.goto('/', { waitUntil: 'domcontentloaded' });
    await page.waitForFunction(() => document.querySelectorAll('#districtSelect option').length > 1, null, { timeout: 15000 });
}

async function fillBenchmark(page) {
    await page.locator('#districtSelect').selectOption({ label: 'Coimbatore' });
    await expect(page.locator('#talukSelect')).toBeEnabled();
    await page.locator('#talukSelect').selectOption({ label: 'Coimbatore South' });
    await page.locator('#villageInput').fill('Alanthurai (TP)');
    await page.locator('#surveyInput').fill('142/1');
}

test.describe('LandGuard Litigation Alerts', () => {

    test('A1. Subscribe from the search form and see the active subscription', async ({ page }) => {
        await gotoSearchReady(page);
        await expect(page.locator('#alertsEmpty')).toBeVisible();

        await fillBenchmark(page);
        await page.locator('#alertEmailInput').fill('owner@example.com');
        await page.locator('#subscribeAlertsBtn').click();

        await expect(page.locator('#alertsSubList')).toContainText('Alanthurai (TP)');
        await expect(page.locator('#alertsSubList')).toContainText('142/1');
        await expect(page.locator('#alertsSubList')).toContainText('owner@example.com');
        await expect(page.locator('#alertsEmpty')).toBeHidden();
    });

    test('A2. Duplicate subscription is rejected with guidance', async ({ page }) => {
        await gotoSearchReady(page);
        await fillBenchmark(page);
        await page.locator('#subscribeAlertsBtn').click();
        await expect(page.locator('#alertsSubList')).toContainText('142/1');

        await page.locator('#subscribeAlertsBtn').click();
        await expect(page.locator('#validationAlert')).toBeVisible();
        await expect(page.locator('#validationAlert')).toContainText('already exists');
        await expect(page.locator('#alertsSubList .history-item')).toHaveCount(1);
    });

    test('A3. Subscribing without a district shows a validation alert', async ({ page }) => {
        await gotoSearchReady(page);
        await page.locator('#subscribeAlertsBtn').click();
        await expect(page.locator('#validationAlert')).toBeVisible();
        await expect(page.locator('#validationAlert')).toContainText('District');
    });

    test('A4. Unsubscribe removes the active subscription', async ({ page }) => {
        await gotoSearchReady(page);
        await fillBenchmark(page);
        await page.locator('#subscribeAlertsBtn').click();
        await expect(page.locator('#alertsSubList')).toContainText('142/1');

        await page.locator('[data-alerts-unsubscribe]').first().click();
        await expect(page.locator('#alertsSubList')).not.toContainText('142/1');
        await expect(page.locator('#alertsEmpty')).toBeVisible();
    });

    test('A5. Check Now runs without errors and shows no alerts for demo data', async ({ page }) => {
        await gotoSearchReady(page);
        await fillBenchmark(page);
        await page.locator('#subscribeAlertsBtn').click();
        await expect(page.locator('#alertsSubList')).toContainText('142/1');

        await page.locator('#runAlertsCheckBtn').click();
        // Demo benchmark records must never produce an alert.
        await expect(page.locator('#alertsNone')).toBeVisible({ timeout: 8000 });
        await expect(page.locator('#alertsList')).not.toContainText('342/2022');
    });

    test('A6. A different browser context sees no subscriptions', async ({ browser }) => {
        const ctxA = await browser.newContext();
        const pageA = await ctxA.newPage();
        await gotoSearchReady(pageA);
        await fillBenchmark(pageA);
        await pageA.locator('#subscribeAlertsBtn').click();
        await expect(pageA.locator('#alertsSubList')).toContainText('142/1');
        await ctxA.close();

        const ctxB = await browser.newContext();
        const pageB = await ctxB.newPage();
        await pageB.goto('http://127.0.0.1:8765/', { waitUntil: 'domcontentloaded' });
        await expect(pageB.locator('#alertsEmpty')).toBeVisible({ timeout: 10000 });
        await expect(pageB.locator('#alertsSubList')).not.toContainText('142/1');
        await ctxB.close();
    });
});
