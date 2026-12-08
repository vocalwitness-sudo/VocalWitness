// tests/e2e-flow.spec.js
import { test, expect } from '@playwright/test';

const BASE = process.env.E2E_BASE_URL || 'http://localhost:5000';

async function expandComposer(page) {
  // Wait for the page to be past splash / ready
  await page.waitForLoadState('domcontentloaded');

  const collapsed = page.locator('#composer-collapsed');
  const composer = page.getByTestId('composer');

  // Only click if still collapsed
  if (await collapsed.isVisible().catch(() => false)) {
    await collapsed.click();
  }

  // Now the real input must become visible
  await expect(composer).toBeVisible({ timeout: 10000 });
  return composer;
}

/**
 * Optional auth for sealed-path tests.
 * Set one of:
 *   E2E_EMAIL + E2E_PASSWORD  (Firebase email/password test user)
 *   E2E_CUSTOM_TOKEN          (Firebase custom token; signed in via client SDK on page)
 * If none are set, sealed tests are skipped (public UI tests still run).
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
    // Assumes Firebase is on window (same as production app). Adjust if your app exposes a different API.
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

  // UI login path — selectors may need a one-line tweak to match your Sign in modal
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

  // Wait until composer is usable as a signed-in user (or profile control appears)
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
    await expect(page.getByTestId('composer')).toBeVisible({ timeout: 15000 });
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
    await context.setOffline(true);
    const composer = page.getByTestId('composer');
    await composer.fill('Offline integrity test – ' + Date.now());
    await expect(composer).toHaveValue(/Offline integrity test/);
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
    await expect(page.getByTestId('composer')).toBeVisible({ timeout: 15000 });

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
