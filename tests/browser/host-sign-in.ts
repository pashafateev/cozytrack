import { test, type Page } from "@playwright/test";
import { AUTH_COOKIES, issueHostSessionCookie } from "../../src/lib/auth";

/**
 * Signs a page in as the host without the sign-in page, which allows only 10
 * attempts per 10 minutes: fewer than the browser suite needs.
 */
export async function signInAsHost(page: Page) {
  await page.context().addCookies([
    {
      name: AUTH_COOKIES.host,
      value: await issueHostSessionCookie(),
      url: test.info().project.use.baseURL!,
    },
  ]);
}
