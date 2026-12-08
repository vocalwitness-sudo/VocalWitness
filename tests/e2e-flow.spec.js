// tests/e2e-flow.spec.js
import { test, expect } from '@playwright/test';

const BASE = process.env.E2E_BASE_URL || 'http://localhost:5000';

async function expandComposer(page) {
  await page.waitForLoadState('domcontentloaded');

  const collapsed = page.locator('#composer-collapsed, [data-testid="composer-collapsed"]');
  const composer = page.getByTestId('composer');

  if (await collapsed.isVisible().catch(() => false)) {
    await collapsed.click();
  }

  await expect(composer).toBeVisible({ timeout: 10000 });
  return composer;
}

/**
 * Optional auth for sealed-path tests.
 * Set one of:
 *   E2E_EMAIL + E2E_PASSWORD
 *   E2E_CUSTOM_TOKEN
 * If none are set, the sealed test is skipped.
 */
async function loginAsTestUser(page) {
  const email = process.env.E2E_EMAIL;
  const password = process.env.E2E_PASSWORD;
  const customToken = process.env.E2E_CUSTOM_TOKEN;

  if (!email && !password && !customToken) {
    test.skip(true, 'Set E2E_EMAIL/E2E_PASSWORD or E2E_CUSTOM_TOKEN to run sealed path');
  }

  await page.goto(BASE + '/');

  if (customToken) {
    await page.evaluate(async (token) => {
      const { getAuth, signInWithCustomToken } = await import(
        'https://www.gstatic.com/firebasejs/10.11.0/firebase-auth.js'
      );
      const auth = getAuth();
      await signInWithCustomToken(auth, token);
    }, customToken);
    await page.waitForTimeout(1500);
    return;
  }

  // UI login path (adjust selectors if your modal is different)
  const signIn = page.getByRole('button', { name: /sign in|join|log in/i }).first();
  if (await signIn.isVisible({ timeout: 5000 }).catch(() => false)) {
    await signIn.click();
  }

  const emailInput = page.locator(
    'input[type="email"], input[name="email"], input[autocomplete="email"]'
  ).first();
  const passwordInput = page.locator(
    'input[type="password"], input[name="password"]'
  ).first();

  await expect(emailInput).toBeVisible({ timeout: 15000 });
  await emailInput.fill(email);
  await passwordInput.fill(password);

  const submit = page.getByRole('button', { name: /sign in|log in|continue/i }).last();
  await submit.click();

  await expect(page.getByTestId('composer')).toBeVisible({ timeout: 20000 });
}

test.describe('VocalWitness – Critical Integrity Paths', () => {
  test.beforeEach(async ({ page }) => {
    await page.route('**/paystack.co/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
    );
    await page.route('**/static.cloudflareinsights.com/**', (route) => route.abort());
    await page.goto(BASE + '/');
  });

  test('Homepage loads and composer is present', async ({ page }) => {
    await expect(page.locator('body')).toBeVisible();
    await expandComposer(page);
    await expect(page.getByTestId('submit-testimony')).toBeVisible({ timeout: 10000 });
  });

  test('Verify page is reachable and has inputs', async ({ page }) => {
    await page.goto(BASE + '/verify');
    await expect(page.getByTestId('verify-input')).toBeVisible({ timeout: 10000 });
    await expect(page.getByTestId('verify-ledger-btn')).toBeVisible();
  });

  test('Verify JSON tab exposes proof input', async ({ page }) => {
    await page.goto(BASE + '/verify');
    const jsonTab = page.locator('#tabJSON');
    if (await jsonTab.count()) {
      await jsonTab.click();
    }
    await expect(page.getByTestId('verify-proof-input')).toBeVisible({ timeout: 10000 });
  });

  test('Offline: composer still accepts text', async ({ page, context }) => {
    await expandComposer(page);          // expand while still online
    await context.setOffline(true);

    const composer = page.getByTestId('composer');
    const text = 'Offline integrity test – ' + Date.now();
    await composer.fill(text);
    await expect(composer).toHaveValue(new RegExp(text.slice(0, 20)));

    await context.setOffline(false);
  });
});

test.describe('Sealed testimony path (auth required)', () => {
  test('Seal text testimony → success UI → Evidence Pack', async ({ page }) => {
    await page.route('**/paystack.co/**', (route) =>
      route.fulfill({ status: 200, contentType: 'application/json', body: '{}' })
    );
    await page.route('**/static.cloudflareinsights.com/**', (route) => route.abort());

    await loginAsTestUser(page);

    await page.goto(BASE + '/');
    await expandComposer(page);

    const body = 'E2E sealed testimony ' + Date.now();
    await page.getByTestId('composer').fill(body);
    await page.getByTestId('submit-testimony').click();

    await expect(
      page.getByTestId('toast-success').or(page.getByTestId('publish-success'))
    ).toBeVisible({ timeout: 25000 });

    await expect(page.getByTestId('download-evidence-pack').first()).toBeVisible({
      timeout: 10000,
    });
  });
});
