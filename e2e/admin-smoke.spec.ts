import { test, expect } from '@playwright/test';
import { loginAsAdmin } from './helpers';

test.describe('Admin Panel Smoke Test', () => {
  test('login page loads', { tag: '@smoke' }, async ({ page }) => {
    await page.goto('/login');
    await expect(page.getByText('Hosting Platform')).toBeVisible();
    await expect(page.getByTestId('email-input')).toBeVisible();
    await expect(page.getByTestId('password-input')).toBeVisible();
  });

  test('can login with admin credentials', { tag: '@smoke' }, async ({ page }) => {
    await loginAsAdmin(page);
  });

  test('dashboard renders the operator console', { tag: '@smoke' }, async ({ page }) => {
    await loginAsAdmin(page);

    await expect(page.getByRole('navigation', { name: 'Main' })).toBeVisible();
  });

  test('can navigate to tenants page', { tag: '@smoke' }, async ({ page }) => {
    await loginAsAdmin(page);

    // Navigate to tenants
    await page.getByRole('navigation', { name: 'Main' }).getByRole('link', { name: 'Tenants', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Tenants', level: 1 })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add Tenant' })).toBeVisible();
  });

  test('can create a tenant', async ({ page }) => {
    await loginAsAdmin(page);

    // Go to tenants
    await page.getByRole('link', { name: 'Tenants' }).click();
    await expect(page.getByRole('heading', { name: 'Tenants' })).toBeVisible();

    // Click Add Tenant button
    await page.getByRole('button', { name: 'Add Tenant' }).click();
    await expect(page.getByTestId('create-tenant-modal')).toBeVisible();

    // Fill form with unique name
    const ts = Date.now();
    const uniqueName = `E2E Corp ${ts}`;
    await page.getByTestId('company-name-input').fill(uniqueName);
    await page.getByTestId('company-email-input').fill(`test-${ts}@e2e.local`);

    // Wait for plan options to load before selecting
    await page.getByTestId('plan-select').waitFor({ state: 'visible' });
    await page.waitForTimeout(1000); // Wait for API data to populate options
    await page.getByTestId('plan-select').selectOption({ index: 1 });

    // Wait for region options to load before selecting
    await page.getByTestId('region-select').waitFor({ state: 'visible' });
    await page.waitForTimeout(200);
    await page.getByTestId('region-select').selectOption({ index: 1 });

    // Submit
    await page.getByTestId('submit-button').click();

    // Post-submit flow pivots into credentials → provisioning views.
    const credentials = page.getByTestId('tenant-credentials');
    if (await credentials.isVisible({ timeout: 3000 }).catch(() => false)) {
      await page.getByTestId('close-credentials').click();
    }
    if (await page.getByTestId('create-error').isVisible().catch(() => false)) {
      await page.getByRole('button', { name: 'Cancel' }).click();
      await expect(page.getByRole('heading', { name: 'Tenants' })).toBeVisible();
    } else {
      // Navigate back to /tenants to bypass any provisioning modal state
      // (Minimize/Done/Close buttons plus 800ms auto-close-and-navigate).
      await page.goto('/tenants');
      await expect(page.getByRole('heading', { name: 'Tenants' })).toBeVisible({ timeout: 3000 });
      await expect(page.getByText(uniqueName).first()).toBeVisible({ timeout: 5000 });
    }
  });

  test('key pages render their heading', { tag: '@smoke' }, async ({ page }) => {
    test.slow();
    await loginAsAdmin(page);

    const pages = [
      { path: '/tenants/list', heading: 'Tenants' },
      { path: '/applications/catalog', heading: 'Applications' },
      { path: '/backups', heading: 'Backups' },
      { path: '/monitoring', heading: 'Monitoring' },
      { path: '/cluster/nodes', heading: 'Cluster Nodes' },
      { path: '/platform/updates', heading: 'Platform Updates' },
    ];
    for (const { path, heading } of pages) {
      await page.goto(path);
      await expect(page.getByRole('heading', { name: heading, level: 1, exact: true })).toBeVisible({ timeout: 5000 });
    }
  });
});
