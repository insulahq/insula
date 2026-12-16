import { test, expect } from '@playwright/test';
import { loginAsAdminTenant } from './helpers';

test.describe('Tenant Panel Smoke Tests', () => {
  test('login page loads', { tag: '@smoke' }, async ({ page }) => {
    await page.goto('/login');
    await expect(page.getByRole('heading', { level: 1 })).toBeVisible();
    await expect(page.getByTestId('email-input')).toBeVisible();
    await expect(page.getByTestId('password-input')).toBeVisible();
    await expect(page.getByTestId('login-button')).toBeVisible();
  });

  test('can login with admin credentials', { tag: '@smoke' }, async ({ page }) => {
    await loginAsAdminTenant(page);
  });

  test('dashboard shows the hosting overview', { tag: '@smoke' }, async ({ page }) => {
    await loginAsAdminTenant(page);

    await expect(page.getByTestId('dashboard-refresh')).toBeVisible({ timeout: 2000 });
  });

  test('can navigate to Domains page', { tag: '@smoke' }, async ({ page }) => {
    await loginAsAdminTenant(page);

    await page.getByTestId('sidebar').getByRole('link', { name: 'Domains', exact: true }).click();
    await expect(page.getByTestId('domains-heading')).toBeVisible({ timeout: 2000 });

    // Should show loading, empty state, error, or table
    const content = page.getByTestId('domains-loading')
      .or(page.getByTestId('domains-empty'))
      .or(page.getByTestId('domains-error'))
      .or(page.getByTestId('domains-table'));
    await expect(content).toBeVisible({ timeout: 2000 });
  });

  test('can navigate to Applications page', { tag: '@smoke' }, async ({ page }) => {
    await loginAsAdminTenant(page);

    await page.getByTestId('sidebar').getByRole('link', { name: 'Applications', exact: true }).click();
    await expect(page.getByTestId('applications-heading')).toBeVisible({ timeout: 2000 });
  });

  test('can navigate to Settings page', { tag: '@smoke' }, async ({ page }) => {
    await loginAsAdminTenant(page);

    await page.getByTestId('sidebar').getByRole('link', { name: 'Settings', exact: true }).click();
    await expect(page.getByRole('heading', { name: /Settings/i, level: 1 })).toBeVisible({ timeout: 2000 });
  });

  test('sidebar navigation items are present', { tag: '@smoke' }, async ({ page }) => {
    await loginAsAdminTenant(page);

    const sidebar = page.getByTestId('sidebar');
    await expect(sidebar).toBeVisible();

    // All nav items should be visible
    for (const label of ['Dashboard', 'Domains', 'Applications', 'File Manager', 'Email', 'Backups', 'Settings']) {
      await expect(sidebar.getByRole('link', { name: label, exact: true })).toBeVisible();
    }
  });

  test('user menu is accessible', { tag: '@smoke' }, async ({ page }) => {
    await loginAsAdminTenant(page);

    const userMenuBtn = page.getByTestId('user-menu-button').or(page.getByLabel('User menu'));
    await expect(userMenuBtn).toBeVisible();
  });
});
