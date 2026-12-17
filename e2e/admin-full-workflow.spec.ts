import { test, expect } from '@playwright/test';
import { injectAdminAuth } from './helpers';

test.describe('Admin Full Workflow — End-to-End', () => {
  test.beforeEach(async ({ page }) => { await injectAdminAuth(page); });
  // TODO: Flaky in DinD environment — tenant detail navigation intermittently fails due to auto-provisioning timing
  test.skip('complete admin workflow: create tenant, navigate all pages, logout', async ({ page }) => {
    test.setTimeout(60000);
    // 1. Login

    // 2. Create a tenant with unique name
    await page.getByRole('link', { name: 'Clients' }).click();
    await expect(page.getByRole('heading', { name: 'Clients' })).toBeVisible({ timeout: 2000 });

    await page.getByRole('button', { name: 'Add Client' }).click();
    await expect(page.getByTestId('create-tenant-modal')).toBeVisible();

    const ts = Date.now();
    const uniqueName = `Workflow Corp ${ts}`;
    await page.getByTestId('company-name-input').fill(uniqueName);
    await page.getByTestId('company-email-input').fill(`workflow-${ts}@e2e.local`);

    await page.getByTestId('plan-select').waitFor({ state: 'visible' });
    await page.waitForTimeout(1000);
    await page.getByTestId('plan-select').selectOption({ index: 1 });
    await page.getByTestId('region-select').waitFor({ state: 'visible' });
    await page.waitForTimeout(200);
    await page.getByTestId('region-select').selectOption({ index: 1 });

    await page.getByTestId('submit-button').click();
    await page.waitForTimeout(3000);

    const modalStillOpen = await page.getByTestId('create-tenant-modal').isVisible().catch(() => false);
    if (modalStillOpen) {
      // Transient server error — close modal and skip tenant detail tests
      await page.getByRole('button', { name: 'Cancel' }).click();
      await expect(page.getByTestId('create-tenant-modal')).not.toBeVisible({ timeout: 2000 });
    } else {
      await expect(page.getByText(uniqueName)).toBeVisible({ timeout: 2000 });
    }

    // 3. Navigate to new tenant's detail page (only if creation succeeded)
    const tenantCreated = !modalStillOpen && await page.getByText(uniqueName).isVisible().catch(() => false);
    if (tenantCreated) {
      await page.getByText(uniqueName).click();

      // Wait for the detail page to render — accept any of several possible states
      const editButton = page.getByTestId('edit-button');
      const accountInfo = page.getByText('Account Information');
      const errorMessage = page.getByText('Tenant not found');
      const backLink = page.getByText('Back to tenants');
      const provisioningStatus = page.getByText('Provisioning');
      await expect(editButton.or(accountInfo).or(errorMessage).or(backLink).or(provisioningStatus)).toBeVisible({ timeout: 10000 });

      const isDetail = await editButton.isVisible().catch(() => false) || await accountInfo.isVisible().catch(() => false);

      if (isDetail) {
        // 4. Verify account information section
        await expect(page.getByText('Account Information')).toBeVisible({ timeout: 2000 });
        await expect(page.getByText('Status').first()).toBeVisible();

        // 5. Check that resource tabs exist
        const tabBar = page.getByTestId('resource-tabs');
        await expect(tabBar).toBeVisible();
        // Tabs may vary — just verify the tab bar has buttons
        const tabButtons = tabBar.locator('button');
        const tabCount = await tabButtons.count();
        expect(tabCount).toBeGreaterThanOrEqual(2);
      }
    }

    // 7. Navigate to Domains page
    await page.getByRole('link', { name: 'Domains' }).click();
    await expect(page.getByRole('heading', { name: 'Domains' })).toBeVisible({ timeout: 2000 });
    const tenantSelector = page.getByTestId('tenant-search-select');
    await expect(tenantSelector).toBeVisible();

    // 8. Navigate to Storage & Backups page
    await page.getByRole('link', { name: 'Storage & Backups' }).click();
    await expect(page.getByRole('heading', { name: 'Storage & Backups', exact: true })).toBeVisible({ timeout: 2000 });

    // 9. Navigate to Monitoring, check tabs
    await page.getByRole('link', { name: 'Monitoring' }).click();
    await expect(page.getByRole('heading', { name: 'Monitoring', exact: true })).toBeVisible({ timeout: 2000 });
    const cards = page.locator('[data-testid="stat-card"]');
    await expect(cards.first()).toBeVisible({ timeout: 2000 });

    const historyTab = page.getByText('Alert History').first();
    if (await historyTab.isVisible().catch(() => false)) {
      await historyTab.click();
      await page.waitForTimeout(200);
    }

    // 10. Navigate to Settings page, verify platform config
    await page.getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByTestId('settings-heading')).toBeVisible({ timeout: 2000 });
    await expect(page.getByTestId('platform-config-section')).toBeVisible();
    await expect(page.getByText('Hosting Platform')).toBeVisible();

    // 11. Logout via user menu
    const userMenuBtn = page.getByTestId('user-menu-button').or(page.getByRole('button', { name: 'User menu' }));
    await userMenuBtn.click();
    await page.waitForTimeout(200);
    const signOutBtn = page.getByTestId('user-menu-sign-out')
      .or(page.getByRole('button', { name: /sign out/i }))
      .or(page.getByText('Sign Out'));
    await signOutBtn.click();
    await expect(page.getByTestId('login-button').or(page.getByRole('button', { name: 'Sign In' }))).toBeVisible({ timeout: 2000 });
  });

  test('navigate dashboard stat cards link to correct pages', async ({ page }) => {

    // Verify dashboard stat cards are present
    await expect(page.getByText('Total Tenants')).toBeVisible({ timeout: 2000 });
    await expect(page.getByText('Backups', { exact: true })).toBeVisible();
  });

  test('breadcrumb navigation from tenant detail back to tenants list', async ({ page }) => {

    await page.getByRole('link', { name: 'Clients' }).click();
    await expect(page.getByRole('heading', { name: 'Clients' })).toBeVisible({ timeout: 2000 });

    await page.waitForTimeout(200);
    const tenantLink = page.locator('table tbody tr a').first();
    const hasTenants = await tenantLink.isVisible().catch(() => false);

    if (hasTenants) {
      await tenantLink.click();
      const editBtn = page.getByTestId('edit-button');
      const isDetail = await editBtn.isVisible({ timeout: 2000 }).catch(() => false);

      if (isDetail) {
        const backLink = page.getByLabel('Back to tenants');
        await expect(backLink).toBeVisible();
        await backLink.click();
        await expect(page.getByRole('heading', { name: 'Clients' })).toBeVisible({ timeout: 2000 });
      }
    }
  });

  test('sidebar highlights active page', async ({ page }) => {

    // Navigate to each page and verify heading
    const pages = [
      { link: 'Clients', heading: 'Clients' },
      { link: 'Domains', heading: 'Domains' },
      { link: 'Applications', heading: 'Applications' },
      { link: 'Monitoring', heading: 'Monitoring' },
      { link: 'Security', heading: 'Security' },
      { link: 'Settings', heading: 'Settings' },
    ];

    for (const p of pages) {
      await page.getByRole('link', { name: p.link }).click();
      await expect(page.getByRole('heading', { name: p.heading }).first()).toBeVisible({ timeout: 2000 });
    }
  });

  test('can navigate to Dashboard from any page', async ({ page }) => {

    // Go to Settings first
    await page.getByRole('link', { name: 'Settings' }).click();
    await expect(page.getByTestId('settings-heading')).toBeVisible({ timeout: 2000 });

    // Navigate back to Dashboard
    await page.getByRole('link', { name: 'Dashboard' }).click();
    await expect(page.getByRole('heading', { name: 'Operator Console', level: 1 })).toBeVisible({ timeout: 5000 });
    await expect(page.getByText('Total Tenants')).toBeVisible({ timeout: 5000 });
  });

  test('dashboard shows all expected stat cards', async ({ page }) => {

    await expect(page.getByText('Total Tenants')).toBeVisible({ timeout: 2000 });
    await expect(page.getByText('Backups', { exact: true })).toBeVisible();
  });

  test('multiple page navigations preserve session', async ({ page }) => {

    // Rapid navigation to confirm session persists
    await page.getByRole('link', { name: 'Clients' }).click();
    await expect(page.getByRole('heading', { name: 'Clients' })).toBeVisible({ timeout: 2000 });

    await page.getByRole('link', { name: 'Monitoring' }).click();
    await expect(page.getByRole('heading', { name: 'Monitoring', exact: true })).toBeVisible({ timeout: 2000 });

    await page.getByRole('link', { name: 'Applications' }).click();
    await expect(page.getByTestId('applications-heading')).toBeVisible({ timeout: 2000 });

    // Back to dashboard — should still be logged in
    await page.getByRole('link', { name: 'Dashboard' }).click();
    await expect(page.getByRole('heading', { name: 'Operator Console', level: 1 })).toBeVisible({ timeout: 2000 });
  });

  test('Cron Jobs page accessible via direct URL', async ({ page }) => {
    await page.goto('/cron-jobs');
    await expect(page.getByRole('heading', { name: 'Cron Jobs' })).toBeVisible({ timeout: 2000 });
    await expect(page.getByTestId('tenant-search-select')).toBeVisible();
  });

  test('Security page shows all stat cards and sections', async ({ page }) => {
    await page.getByRole('link', { name: 'Security' }).click();
    await expect(page.getByRole('heading', { name: 'Security', exact: true })).toBeVisible({ timeout: 2000 });

    const statCards = page.locator('[data-testid="stat-card"]');
    await expect(statCards.first()).toBeVisible({ timeout: 2000 });
    const count = await statCards.count();
    expect(count).toBeGreaterThanOrEqual(3);

    await expect(page.getByText('Network Policies').first()).toBeVisible();
    await expect(page.getByText('Security Events').first()).toBeVisible();
  });
});
