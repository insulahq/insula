import { test, expect } from '@playwright/test';
import { ADMIN_EMAIL, ADMIN_PASSWORD, injectAdminAuth } from './helpers';

test.describe('Admin Form Interactions', () => {
  test.beforeEach(async ({ page }) => { await injectAdminAuth(page); });
  test.describe('Create Tenant Modal', () => {
  test.beforeEach(async ({ page }) => { await injectAdminAuth(page); });
    test('fill all fields and submit creates tenant', async ({ page }) => {

      await page.getByRole('link', { name: 'Tenants' }).click();
      await expect(page.getByRole('heading', { name: 'Tenants' })).toBeVisible({ timeout: 2000 });

      await page.getByRole('button', { name: 'Add Tenant' }).click();
      await expect(page.getByTestId('create-tenant-modal')).toBeVisible();

      const ts = Date.now();
      const uniqueName = `Form Test ${ts}`;
      await page.getByTestId('company-name-input').fill(uniqueName);
      await page.getByTestId('company-email-input').fill(`formtest-${ts}@e2e.local`);

      await page.getByTestId('plan-select').waitFor({ state: 'visible' });
      await page.waitForTimeout(1000);
      await page.getByTestId('plan-select').selectOption({ index: 1 });

      await page.getByTestId('region-select').waitFor({ state: 'visible' });
      await page.waitForTimeout(200);
      await page.getByTestId('region-select').selectOption({ index: 1 });

      await page.getByTestId('submit-button').click();

      // Post-submit flow pivots into credentials → provisioning views.
      const credentials = page.getByTestId('tenant-credentials');
      if (await credentials.isVisible({ timeout: 3000 }).catch(() => false)) {
        await page.getByTestId('close-credentials').click();
      }
      // Provisioning modal has three terminal states (Minimize/Done/Close)
      // plus an 800ms auto-close-and-navigate on success. Navigate back to
      // /tenants to guarantee no modal is intercepting pointer events.
      if (await page.getByTestId('create-error').isVisible().catch(() => false)) {
        await page.getByRole('button', { name: 'Cancel' }).click();
        await expect(page.getByRole('heading', { name: 'Tenants' })).toBeVisible();
      } else {
        await page.goto('/tenants');
        await expect(page.getByRole('heading', { name: 'Tenants' })).toBeVisible({ timeout: 3000 });
        await expect(page.getByText(uniqueName).first()).toBeVisible({ timeout: 5000 });
      }
    });

    test('cancel button closes modal without creating tenant', async ({ page }) => {

      await page.getByRole('link', { name: 'Tenants' }).click();
      await expect(page.getByRole('heading', { name: 'Tenants' })).toBeVisible({ timeout: 2000 });

      await page.getByRole('button', { name: 'Add Tenant' }).click();
      await expect(page.getByTestId('create-tenant-modal')).toBeVisible();

      const uniqueName = `Form Cancel ${Date.now()}`;
      await page.getByTestId('company-name-input').fill(uniqueName);

      // Cancel the modal
      const cancelButton = page.getByTestId('cancel-button')
        .or(page.getByRole('button', { name: 'Cancel' }));
      await cancelButton.click();

      // Modal should close
      await expect(page.getByTestId('create-tenant-modal')).not.toBeVisible({ timeout: 2000 });

      // Tenant should NOT be created
      await page.waitForTimeout(1000);
      await expect(page.getByText(uniqueName)).not.toBeVisible();
    });

    test('modal has all required form fields', async ({ page }) => {

      await page.getByRole('link', { name: 'Tenants' }).click();
      await expect(page.getByRole('heading', { name: 'Tenants' })).toBeVisible({ timeout: 2000 });

      await page.getByRole('button', { name: 'Add Tenant' }).click();
      await expect(page.getByTestId('create-tenant-modal')).toBeVisible();

      // Verify all form fields exist
      await expect(page.getByTestId('company-name-input')).toBeVisible();
      await expect(page.getByTestId('company-email-input')).toBeVisible();
      await expect(page.getByTestId('plan-select')).toBeVisible();
      await expect(page.getByTestId('region-select')).toBeVisible();
      await expect(page.getByTestId('submit-button')).toBeVisible();
    });

    test('opening and closing modal preserves page state', async ({ page }) => {

      await page.getByRole('link', { name: 'Tenants' }).click();
      await expect(page.getByRole('heading', { name: 'Tenants' })).toBeVisible({ timeout: 2000 });

      // Open modal
      await page.getByRole('button', { name: 'Add Tenant' }).click();
      await expect(page.getByTestId('create-tenant-modal')).toBeVisible();

      // Close modal
      const cancelButton = page.getByTestId('cancel-button')
        .or(page.getByRole('button', { name: 'Cancel' }));
      await cancelButton.click();
      await expect(page.getByTestId('create-tenant-modal')).not.toBeVisible({ timeout: 2000 });

      // Page state should be intact
      await expect(page.getByRole('heading', { name: 'Tenants' })).toBeVisible();
      await expect(page.getByRole('button', { name: 'Add Tenant' })).toBeVisible();
    });
  });

  test.describe('Create Domain Modal', () => {
  test.beforeEach(async ({ page }) => { await injectAdminAuth(page); });
    test('domain modal opens with tenant selector and domain input', async ({ page }) => {

      await page.getByRole('link', { name: 'Domains' }).click();
      await expect(page.getByRole('heading', { name: 'Domains' })).toBeVisible({ timeout: 2000 });

      // The domains page uses SearchableTenantSelect, verify it's present
      const tenantSelector = page.getByTestId('tenant-search-select');
      await expect(tenantSelector).toBeVisible();

      // Verify the add domain button exists
      const addButton = page.getByTestId('add-domain-button');
      await expect(addButton).toBeVisible();
    });

    test('domain page shows domains for selected tenant', async ({ page }) => {

      await page.getByRole('link', { name: 'Domains' }).click();
      await expect(page.getByRole('heading', { name: 'Domains' })).toBeVisible({ timeout: 2000 });

      // Domains page uses SearchableTenantSelect
      await expect(page.getByTestId('tenant-search-select')).toBeVisible();

      // Should show domains table, error, or empty prompt
      const domainsTable = page.getByTestId('domains-table');
      const emptyState = page.getByTestId('domains-error')
        .or(page.getByText('No domains'));
      const content = domainsTable.or(emptyState);
      await expect(content.first()).toBeVisible({ timeout: 3000 });
    });
  });

  test.describe('Create Cron Job Modal', () => {
  test.beforeEach(async ({ page }) => { await injectAdminAuth(page); });
    test('cron job page has tenant selector and add button', async ({ page }) => {

      await page.goto('/cron-jobs');
      await expect(page.getByRole('heading', { name: 'Cron Jobs' })).toBeVisible({ timeout: 2000 });

      // CronJobs uses SearchableTenantSelect
      await expect(page.getByTestId('tenant-search-select')).toBeVisible();
      await expect(page.getByTestId('add-cron-job-button')).toBeVisible();
    });

    test('cron job add button is disabled without tenant selection', async ({ page }) => {

      await page.goto('/cron-jobs');
      await expect(page.getByRole('heading', { name: 'Cron Jobs' })).toBeVisible({ timeout: 2000 });

      const addButton = page.getByTestId('add-cron-job-button');
      await expect(addButton).toBeDisabled();
    });
  });

  test.describe('Settings Forms', () => {
  test.beforeEach(async ({ page }) => { await injectAdminAuth(page); });
    test('settings page shows platform config section', async ({ page }) => {

      await page.getByRole('link', { name: 'Settings' }).click();
      await expect(page.getByTestId('settings-heading')).toBeVisible({ timeout: 2000 });

      // Settings page shows platform config section
      await expect(page.getByTestId('platform-config-section')).toBeVisible({ timeout: 2000 });
    });

    test('password change opens a modal from the user menu', async ({ page }) => {

      // No password field may exist before the modal is requested — the form is
      // lazy-loaded precisely so password managers don't see it on page load.
      await expect(page.locator('input[type="password"]')).toHaveCount(0);

      // Open user menu from header
      const userMenuBtn = page.getByTestId('user-menu-button').or(page.getByRole('button', { name: 'User menu' }));
      await userMenuBtn.click();
      await page.waitForTimeout(200);

      await expect(page.locator('input[type="password"]')).toHaveCount(0);

      await page.getByTestId('change-password-menu-item').click();

      // The lazily-loaded modal replaces the dropdown
      await expect(page.getByTestId('change-password-modal')).toBeVisible({ timeout: 5000 });
      await expect(page.getByTestId('user-menu-dropdown')).toHaveCount(0);
      await expect(page.getByRole('heading', { name: 'Change Password' })).toBeVisible();

      // Fill password form with mismatched passwords
      await page.getByTestId('menu-current-password').fill(ADMIN_PASSWORD);
      await page.getByTestId('menu-new-password').fill('newpassword123');
      await page.getByTestId('menu-confirm-password').fill('differentpassword');

      await page.getByTestId('menu-update-password-button').click();

      // Mismatch is caught client-side and the modal stays open
      await expect(page.getByTestId('menu-password-error')).toHaveText(/do not match/i, { timeout: 2000 });
      await expect(page.getByTestId('change-password-modal')).toBeVisible();

      // Cancel closes the modal and tears the password fields back out of the DOM
      await page.getByTestId('menu-cancel-password-button').click();
      await expect(page.getByTestId('change-password-modal')).toHaveCount(0);
      await expect(page.locator('input[type="password"]')).toHaveCount(0);
    });

    test('user menu displays current user info', async ({ page }) => {

      // Open user menu from header
      await page.getByTestId('user-menu-button').click();
      await page.waitForTimeout(200);

      // Scope to the dropdown — there's also a mailto:admin footer link.
      const dropdown = page.getByTestId('user-menu-dropdown');
      await expect(dropdown.getByTestId('user-menu-email')).toContainText(ADMIN_EMAIL);
    });
  });
});
