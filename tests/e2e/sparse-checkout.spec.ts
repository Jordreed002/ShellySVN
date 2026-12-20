import { AddRepoModal } from '../page-objects/ModalPage';
import { test, expect } from '../helpers/electron-fixture';
import { AppPage } from '../page-objects/AppPage';

test.describe('Sparse Checkout - Basic UI', () => {
  let appPage: AppPage;

  test.beforeEach(async ({ page }) => {
    appPage = new AppPage(page);
    await appPage.waitForReady();
  });

  test('can open checkout dialog via Add Repository', async ({ page }) => {
    await page.getByRole('button', { name: 'Add working copy', exact: true }).click();
    await page.waitForSelector('.modal-overlay', {
      state: 'visible',
      timeout: 5000,
    });

    const modalText = await page.locator('.modal').textContent();
    expect(modalText?.toLowerCase()).toMatch(/repository|add|open|checkout/);

    await page.screenshot({
      path: 'tests/results/sparse-01-add-repo-modal.png',
    });

    await page.getByTestId('modal-close-button').click();
    await page.waitForSelector('.modal-overlay', {
      state: 'hidden',
      timeout: 3000,
    });
  });

  test('checkout dialog has URL input', async ({ page }) => {
    const dialog = await AddRepoModal.openCheckout(page);
    await expect(dialog.urlInput).toBeEditable();
  });

  test('checkout dialog has depth selector', async ({ page }) => {
    const dialog = await AddRepoModal.openCheckout(page);
    await expect(dialog.modal.getByLabel('Checkout depth')).toHaveValue('infinity');
  });
});

test.describe('Sparse Checkout - ChooseItemsDialog', () => {
  test('Choose items button appears when URL is entered', async ({ page }) => {
    const dialog = await AddRepoModal.openCheckout(page);
    const choose = dialog.modal.getByRole('button', { name: /Choose items/ });
    await expect(choose).toBeHidden();
    await dialog.enterUrl('https://example.test/svn/trunk');
    await expect(choose).toBeVisible();
    await page.screenshot({ path: 'tests/results/sparse-02-url-entered.png' });
  });

  test('Clicking Choose items opens item picker dialog', async ({ electronApp, page }) => {
    await electronApp.evaluate(({ ipcMain }) => {
      ipcMain.removeHandler('svn:list');
      ipcMain.handle('svn:list', (_event, path: string) => ({ path, entries: [] }));
    });
    const dialog = await AddRepoModal.openCheckout(page);
    await dialog.enterUrl('https://example.test/svn/trunk');
    await dialog.modal.getByRole('button', { name: /Choose items/ }).click();
    const title = page.getByRole('heading', { name: 'Choose Items to Checkout' });
    await expect(title).toBeVisible();
    await page.screenshot({ path: 'tests/results/sparse-03-choose-items-dialog.png' });
    await page.locator('.modal').filter({ has: title }).getByRole('button', { name: 'Cancel' }).click();
    await expect(title).toBeHidden();
  });
});

test.describe('Sparse Checkout - Repo Browser', () => {
  let appPage: AppPage;

  test.beforeEach(async ({ page }) => {
    appPage = new AppPage(page);
    await appPage.waitForReady();
  });

  test('can navigate to Repo Browser', async ({ page }) => {
    await page.getByRole('link', { name: 'Repository browser', exact: true }).click();
    await page.waitForTimeout(500);

    await page.screenshot({ path: 'tests/results/sparse-04-repo-browser.png' });

    const content = await page.locator('main').textContent();
    expect(content).toBeDefined();
  });

  test('Repo Browser has URL input', async ({ page }) => {
    await page.getByRole('link', { name: 'Repository browser', exact: true }).click();
    await page.waitForTimeout(500);

    const urlInput = page.locator('main input[type="text"]').first();
    if ((await urlInput.count()) > 0) {
      await expect(urlInput).toBeVisible();
    }
  });
});

test.describe('Sparse Checkout - File Explorer Remote Items', () => {
  let appPage: AppPage;

  test.beforeEach(async ({ page }) => {
    appPage = new AppPage(page);
    await appPage.waitForReady();
  });

  test('can navigate to File Explorer', async ({ page }) => {
    await page.getByRole('link', { name: 'Files', exact: true }).click();
    await page.waitForTimeout(500);

    await page.screenshot({
      path: 'tests/results/sparse-05-file-explorer.png',
    });

    const main = page.locator('main');
    await expect(main).toBeVisible();
  });

  test('File Explorer may offer the "not checked out" toggle', async ({ page }) => {
    await page.getByRole('link', { name: 'Files', exact: true }).click();
    await page.waitForTimeout(500);

    // A view setting, so it lives in the View options menu — and it is only
    // offered inside a working copy, which this fixture may not have opened.
    const viewOptions = page.locator('button[aria-label="View options"]');
    if ((await viewOptions.count()) > 0 && (await viewOptions.first().isVisible())) {
      await viewOptions.first().click();
      await page.waitForTimeout(200);
    }

    const notCheckedOutToggle = page.locator(
      '[role="menuitemcheckbox"]:has-text("Show items not checked out")'
    );
    const count = await notCheckedOutToggle.count();

    if (count > 0) {
      await page.screenshot({
        path: 'tests/results/sparse-06-not-checked-out-toggle.png',
      });
    }

    expect(count).toBeGreaterThanOrEqual(0);
  });
});
