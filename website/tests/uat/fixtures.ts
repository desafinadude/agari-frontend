/**
 * UAT fixtures: per-role login + the Mailpit helper.
 *
 * The live auth flow is magic-link, not OTP (the old OTP screen is gone —
 * `login-flow.spec.ts` is stale). Sequence, verified against the code:
 *
 *   1. SPA `createUserMagicLink(email)` → platform `issue_login_link()`
 *      → email "Your AGARI sign-in link" with `?code=<token>` link.
 *   2. Test reads the link out of Mailpit (`GET /api/v1/messages`).
 *   3. Visits `/?code=<token>` → `MagicLinkCallback` exchanges it for tokens
 *      (`grant_type=authorization_code`) → localStorage
 *      `agari_access_token` / `agari_refresh_token`.
 *   4. `apiClient` refreshes on 401, so a saved storageState stays usable
 *      for the whole run.
 *
 * Usage:
 *
 *   import { test as uat, expect } from './fixtures'
 *   uat('RBAC-01 …', async ({ page, teC1 }) => { … })   // logged-in persona
 *
 * Personas log in through the real UI + Mailpit once and are cached per
 * email in `tests/uat/.auth/<key>.json` (Playwright storageState format),
 * so subsequent runs skip the email round-trip.
 */

import { test as base, expect, type Browser, type BrowserContext, type Page } from '@playwright/test'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export { expect }

/** Guide account ID → seeded email (mirrors `seed_uat_data`). */
export const UAT_EMAILS = {
  'TE-OWNER': 'te-owner@agari.localhost',
  'TE-ORGA': 'te-orga@agari.localhost',
  'TE-ORGC': 'te-orgc@agari.localhost',
  'TE-ORGV': 'te-orgv@agari.localhost',
  'TE-PADM': 'te-padm@agari.localhost',
  'TE-C1': 'te-c1@agari.localhost',
  'TE-C2': 'te-c2@agari.localhost',
  'TE-VIEW': 'te-view@agari.localhost',
  'TE-NONE': 'te-none@agari.localhost',
  'TE-DIS': 'te-dis@agari.localhost',
  'TE-XORG': 'te-xorg@agari.localhost',
  // TE-INV is never pre-seeded: AUTH-02 invites a fresh address itself.
} as const

export type PersonaKey = keyof typeof UAT_EMAILS

/** Personas that can hold a session — TE-DIS is disabled and never can. */
export const SESSION_PERSONAS = (Object.keys(UAT_EMAILS) as PersonaKey[]).filter(
  (key) => key !== 'TE-DIS'
)

/** Mailpit base URL — the stack exposes UI+API on one host. */
export const MAILPIT_URL = process.env.AGARI_MAILPIT_URL || 'http://mailpit.agari.localhost:8080'

/**
 * Demo mode (`yarn test:uat:demo`, or AGARI_UAT_DEMO=1 with --headed): for
 * watching or recording a run. Every action is slowed down (see
 * playwright.uat.config.ts), test timeouts stretch to match, and each email a
 * test uses is shown in Mailpit before the test acts on it. Off by default:
 * normal runs behave exactly as before.
 */
export const DEMO = process.env.AGARI_UAT_DEMO === '1'
/** How much longer every timeout is in demo mode. */
export const DEMO_TIMEOUT_FACTOR = 3
/** How long an email stays on screen in demo mode (ms). */
const DEMO_MAIL_PAUSE = Number(process.env.AGARI_UAT_DEMO_MAIL_MS || 3_000)

/**
 * Marks the start of one guide step inside a test. The list reporter prints it
 * under the test as the run reaches it, the HTML report shows it, and
 * `scripts/uat-tests-doc.mjs` lists every test's steps in tests/uat/TESTS.md.
 * Use a plain string literal so the doc generator can read it.
 */
export async function step(title: string): Promise<void> {
  await base.step(title, async () => {})
}

/**
 * Demo mode only: open `messageId` in Mailpit in a new tab of the persona's
 * browser, leave it up long enough to read, then return to the app tab.
 * A no-op otherwise, so tests can call it unconditionally.
 */
export async function showEmail(page: Page, messageId: string | undefined): Promise<void> {
  if (!DEMO || !messageId) return
  const tab = await page.context().newPage()
  keepActiveWindowInFront(tab)
  try {
    await tab.goto(`${MAILPIT_URL}/view/${messageId}`)
    await tab.waitForTimeout(DEMO_MAIL_PAUSE)
  } finally {
    await tab.close()
    frontPage = page
    await page.bringToFront()
  }
}

/**
 * Demo mode only: each persona has its own browser window, and Playwright does
 * not raise a window when it acts in it, so the action can happen behind
 * another window. Before every page action, bring that page's window to the
 * front if it is not already there. Patched once, on the shared prototypes, so
 * it covers persona pages and pages a test opens itself.
 */
let frontPage: Page | undefined
const FRONT_PAGE_METHODS = ['goto', 'reload', 'goBack', 'goForward']
const FRONT_LOCATOR_METHODS = [
  'click', 'dblclick', 'tap', 'hover', 'fill', 'clear', 'press', 'pressSequentially', 'type',
  'check', 'uncheck', 'setChecked', 'selectOption', 'setInputFiles', 'dragTo', 'focus',
]
let frontPatched = false

async function raise(page: Page): Promise<void> {
  if (frontPage === page || page.isClosed()) return
  frontPage = page
  await page.bringToFront().catch(() => {})
}

function patchFront(proto: any, methods: string[], pageOf: (self: any) => Page): void {
  for (const name of methods) {
    const original = proto[name]
    if (typeof original !== 'function') continue
    proto[name] = async function (this: any, ...args: unknown[]) {
      await raise(pageOf(this))
      return original.apply(this, args)
    }
  }
}

function keepActiveWindowInFront(page: Page): void {
  if (!DEMO || frontPatched) return
  frontPatched = true
  patchFront(Object.getPrototypeOf(page), FRONT_PAGE_METHODS, (self) => self)
  patchFront(Object.getPrototypeOf(page.locator('body')), FRONT_LOCATOR_METHODS, (self) => self.page())
}

const AUTH_DIR = path.join(path.dirname(fileURLToPath(import.meta.url)), '.auth')

/** Path of the cached storageState for a persona. */
export function storageStatePath(key: PersonaKey): string {
  return path.join(AUTH_DIR, `${key}.json`)
}

// ---------------------------------------------------------------------------
// Mailpit helper
// ---------------------------------------------------------------------------

interface MailpitMessage {
  ID: string
  To: Array<{ Address: string }>
  Subject: string
}

interface MailpitMessageFull extends MailpitMessage {
  Text?: string
  HTML?: string
}

/** Message IDs currently in the mailbox for `email` (for ignore-sets). */
async function listMessageIds(email: string): Promise<Set<string>> {
  try {
    const res = await fetch(`${MAILPIT_URL}/api/v1/messages`)
    if (!res.ok) return new Set()
    const data = (await res.json()) as { messages?: MailpitMessage[] }
    const target = email.toLowerCase()
    return new Set(
      (data.messages ?? [])
        .filter((m) => (m.To ?? []).some((t) => t.Address.toLowerCase() === target))
        .map((m) => m.ID)
    )
  } catch {
    return new Set()
  }
}

/**
 * Newest message addressed to `email`, or null before `timeoutMs` elapses.
 * Mailpit lists newest-first, so the first address match is what we want.
 *
 * `ignoreIds` excludes messages that arrived *before* the current request —
 * without it, a second login for the same address (AUTH-04's re-request)
 * would pick up the previous, already-consumed link.
 */
export async function waitForEmail(
  email: string,
  {
    timeoutMs = 15_000,
    pollMs = 500,
    ignoreIds,
  }: { timeoutMs?: number; pollMs?: number; ignoreIds?: Iterable<string> } = {}
): Promise<MailpitMessageFull | null> {
  const deadline = Date.now() + timeoutMs
  const target = email.toLowerCase()
  const ignore = new Set(ignoreIds ?? [])
  for (;;) {
    try {
      const res = await fetch(`${MAILPIT_URL}/api/v1/messages`)
      if (res.ok) {
        const data = (await res.json()) as { messages?: MailpitMessage[] }
        const match = (data.messages ?? []).find(
          (m) => !ignore.has(m.ID) && (m.To ?? []).some((t) => t.Address.toLowerCase() === target)
        )
        if (match) {
          const full = await fetch(`${MAILPIT_URL}/api/v1/message/${match.ID}`)
          if (full.ok) return (await full.json()) as MailpitMessageFull
        }
      }
    } catch {
      // Mailpit not up yet — keep polling until the deadline.
    }
    if (Date.now() >= deadline) return null
    await new Promise((r) => setTimeout(r, pollMs))
  }
}

/**
 * The `code=` value from the sign-in link in a message body.
 * Link shape: `<frontend>?userid=…&token=<code>&code=<code>`
 *
 * Django autoescapes `{{ link }}` even in .txt bodies, so the raw message
 * carries `&amp;code=…` — decode before matching (and anything reusing an
 * extracted URL must decode too).
 */
export function extractLoginCode(message: MailpitMessageFull): string {
  const body = `${message.Text ?? ''}\n${message.HTML ?? ''}`.replace(/&amp;/g, '&')
  const match = body.match(/[?&]code=([A-Za-z0-9._-]+)/)
  if (!match) {
    throw new Error(
      `No code= link found in email "${message.Subject}" — looked at Text/HTML bodies`
    )
  }
  return match[1]
}

// ---------------------------------------------------------------------------
// Login
// ---------------------------------------------------------------------------

/**
 * Step 1 of a magic-link login: open the login screen and request a link.
 * Returns the message IDs already in the mailbox so the caller can ignore
 * them while waiting for the NEW message this request triggers.
 */
export async function requestLoginLink(page: Page, email: string): Promise<Set<string>> {
  const seen = await listMessageIds(email)
  // The landing page lives at "/" now; the form is its own route.
  await page.goto('/login')

  // LoginForm: <Input type="email" placeholder="Email"> + submit "Continue".
  const emailInput = page.getByPlaceholder('Email', { exact: true })
  const continueButton = page.getByRole('button', { name: 'Continue' })
  await expect(emailInput).toBeVisible()
  await expect(async () => {
    await emailInput.fill(email)
    await expect(continueButton).toBeEnabled({ timeout: 1_000 })
  }).toPass({ timeout: 20_000 })
  await continueButton.click()
  return seen
}

/**
 * Full magic-link login through the real UI + Mailpit, landing signed-in.
 * Resolves once tokens are in localStorage and the callback has routed away.
 */
export async function loginViaMagicLink(page: Page, email: string): Promise<void> {
  const seen = await requestLoginLink(page, email)
  const message = await waitForEmail(email, { ignoreIds: seen })
  if (!message) {
    throw new Error(`No sign-in email arrived for ${email} within timeout — is Mailpit running?`)
  }
  const code = extractLoginCode(message)
  await showEmail(page, message.ID)

  // The callback lives on the index route and consumes ?code=.
  await page.goto(`/?code=${code}`)

  await page.waitForFunction(() => localStorage.getItem('agari_access_token') !== null, null, {
    timeout: 15_000,
  })
  await page.waitForURL((url) => !url.searchParams.has('code'), { timeout: 15_000 })
}

// ---------------------------------------------------------------------------
// API helpers — for assertions the UI cannot show (accepted_terms, emails)
// ---------------------------------------------------------------------------

/**
 * API origin for a SPA origin. The local stack rewrites the platform URL to
 * `api.<host>` at image build time (agari-stack/images/Dockerfile.frontend);
 * staging/production put the API on another domain, so set
 * `AGARI_UAT_API_URL` explicitly when running against those.
 */
export function apiOrigin(spaOrigin: string): string {
  const override = process.env.AGARI_UAT_API_URL
  if (override) return override.replace(/\/$/, '')
  const url = new URL(spaOrigin)
  if (url.hostname.startsWith('agari.')) url.hostname = `api.${url.hostname}`
  return url.origin
}

export const API_ORIGIN = apiOrigin(process.env.AGARI_UAT_BASE_URL || 'http://agari.localhost:8080')

/**
 * A session whose access token is actually valid. Cached personas age
 * overnight (access tokens die long before the refresh token), and Node-side
 * fetches bypass the app's own 401→refresh interceptor — so when the token
 * is expired we make the APP refresh it by loading an authenticated screen
 * (boot → 401 → apiClient refresh → fresh token in localStorage).
 */
async function freshSession(page: Page): Promise<{ token: string; origin: string }> {
  const file = CONTEXT_STORAGE.get(page.context())
  let healed = false
  let lastError: unknown
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const session = await page.evaluate(() => ({
        token: localStorage.getItem('agari_access_token'),
        origin: window.location.origin,
      }))
      const exp = jwtExp(session.token)
      if (session.token && exp !== null && exp * 1000 > Date.now() + 5_000) {
        return { token: session.token, origin: session.origin }
      }
      // Tokens missing or stale. The app's clearToken() wipes BOTH tokens
      // on ANY refresh failure — including a transient network blip — and
      // the context can never recover on its own (boot has no refresh
      // token left). Re-seed localStorage from the cached storageState
      // file (its refresh token stays valid: the compat endpoint does
      // not rotate), then let the boot refresh proceed.
      if (!healed && file && fs.existsSync(file)) {
        healed = true
        const state = JSON.parse(fs.readFileSync(file, 'utf8'))
        const items: Array<{ name: string; value: string }> =
          state.origins?.[0]?.localStorage ?? []
        if (items.length > 0) {
          await page.goto('/', { waitUntil: 'domcontentloaded' }).catch(() => {})
          await page.evaluate((kv) => {
            for (const { name, value } of kv) localStorage.setItem(name, value)
          }, items)
        }
      }
      // Expired/missing — let the app's boot sequence refresh it.
      await page.goto('/projects', { waitUntil: 'domcontentloaded' }).catch(() => {})
      await page.waitForTimeout(1_500)
    } catch (error) {
      lastError = error
      const message = String(error)
      if (
        !message.includes('Execution context was destroyed') &&
        !message.includes('Cannot find context with specified id')
      ) {
        throw error
      }
      await page.waitForLoadState('domcontentloaded').catch(() => {})
      await page.waitForTimeout(300)
    }
  }
  throw new Error(
    `no fresh session after retries (refresh token dead? delete tests/uat/.auth and re-run): ${String(lastError)}`
  )
}

/** API base + authed fetch headers from a persona page's session. */
export async function apiHeaders(page: Page) {
  const session = await freshSession(page)
  return {
    origin: session.origin,
    base: apiOrigin(session.origin),
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${session.token}`,
    },
  }
}

export interface WhoAmIUser {
  user_id?: string
  email?: string
  accepted_terms?: boolean
  organisation_id?: string[]
  roles?: string[]
  [key: string]: unknown
}

/**
 * `/info/whoami` as the page's own session sees it — the durable check for
 * "correct account" (AUTH-01) and "account becomes active" (AUTH-02/03),
 * which no screen necessarily displays.
 */
export async function whoami(page: Page): Promise<WhoAmIUser> {
  const { base, headers } = await apiHeaders(page)
  const res = await fetch(`${base}/info/whoami`, { headers })
  if (!res.ok) throw new Error(`whoami failed: ${res.status} ${await res.text()}`)
  const data = (await res.json()) as { user?: WhoAmIUser }
  return data.user ?? (data as WhoAmIUser)
}

/** `exp` (epoch seconds) from a JWT payload, or null if unparseable. */
function jwtExp(token: string | null | undefined): number | null {
  if (!token) return null
  try {
    const payload = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    return typeof payload.exp === 'number' ? payload.exp : null
  } catch {
    return null
  }
}

/**
 * True when a cached state's *refresh* token has expired — the access token
 * may be expired too, but `apiClient` refreshes those on 401, so only the
 * refresh token's death forces a full re-login.
 */
export function storageStateExpired(statePath: string): boolean {
  try {
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8')) as {
      origins?: Array<{ origin: string; localStorage?: Array<{ name: string; value: string }> }>
    }
    const refresh = state.origins
      ?.flatMap((o) => o.localStorage ?? [])
      .find((i) => i.name === 'agari_refresh_token')?.value
    const exp = jwtExp(refresh)
    return exp === null || exp * 1000 <= Date.now()
  } catch {
    return true
  }
}

// ---------------------------------------------------------------------------
// Test extension: one logged-in page per guide persona
// ---------------------------------------------------------------------------

type PersonaName =
  | 'teOwner'
  | 'teOrga'
  | 'teOrgc'
  | 'teOrgv'
  | 'tePadm'
  | 'teC1'
  | 'teC2'
  | 'teView'
  | 'teNone'
  | 'teXorg'

const PERSONA_KEYS: Record<PersonaName, PersonaKey> = {
  teOwner: 'TE-OWNER',
  teOrga: 'TE-ORGA',
  teOrgc: 'TE-ORGC',
  teOrgv: 'TE-ORGV',
  tePadm: 'TE-PADM',
  teC1: 'TE-C1',
  teC2: 'TE-C2',
  teView: 'TE-VIEW',
  teNone: 'TE-NONE',
  teXorg: 'TE-XORG',
}

/** Which storageState file each context was built from (for self-heal). */
const CONTEXT_STORAGE = new WeakMap<BrowserContext, string>()

/**
 * Provision a persona: reuse the cached storageState while its refresh token
 * is alive, otherwise run the real magic-link login and cache the result.
 * Each persona gets its OWN context — roles must not bleed into one session.
 */
async function openPersona(
  browser: Browser,
  key: PersonaKey
): Promise<{ page: Page; context: BrowserContext }> {
  const file = storageStatePath(key)
  const reusable = fs.existsSync(file) && !storageStateExpired(file)

  const context = reusable
    ? await browser.newContext({ storageState: file })
    : await browser.newContext()
  CONTEXT_STORAGE.set(context, file)

  const page = await context.newPage()
  keepActiveWindowInFront(page)
  if (!reusable) {
    try {
      await loginViaMagicLink(page, UAT_EMAILS[key])
      fs.mkdirSync(AUTH_DIR, { recursive: true })
      await context.storageState({ path: file })
    } catch (error) {
      await context.close()
      throw error
    }
  } else {
    // A fresh page starts on about:blank, where localStorage access throws
    // SecurityError — land on the app origin so specs can evaluate/read
    // storage immediately.
    await page.goto('/')
  }
  return { page, context }
}

type PersonaFixture = { page: Page; context: BrowserContext }

function makePersona(key: PersonaKey) {
  return async ({ browser }: { browser: Browser }, use: (persona: PersonaFixture) => Promise<void>) => {
    const { page, context } = await openPersona(browser, key)
    try {
      await use({ page, context })
    } finally {
      await context.close()
    }
  }
}

/**
 * `test` extended with one fixture per guide persona. Personas are opt-in
 * per test — only request the ones you need, so a cross-role test can pull
 * two (`teC1`, `teC2`) in a single body.
 *
 * TE-DIS deliberately has no fixture: a disabled account can never hold a
 * session — drive it with the plain `page` fixture and assert the refusal.
 */
export const test = base.extend<Record<PersonaName, PersonaFixture> & { demoTimeouts: void }>({
  // Demo mode: specs that call test.setTimeout(n) get n x DEMO_TIMEOUT_FACTOR,
  // so the slowed-down run does not trip their limits. Normal runs: untouched.
  demoTimeouts: [
    async ({ browser }, use, testInfo) => {
      if (DEMO) {
        if (!frontPatched) {
          // Patch once, before any test opens its own windows.
          const probe = await browser.newContext()
          keepActiveWindowInFront(await probe.newPage())
          await probe.close()
        }
        const setTimeout = testInfo.setTimeout.bind(testInfo)
        testInfo.setTimeout = (ms: number) => setTimeout(ms === 0 ? 0 : ms * DEMO_TIMEOUT_FACTOR)
      }
      await use()
    },
    { auto: true },
  ],
  teOwner: makePersona(PERSONA_KEYS.teOwner),
  teOrga: makePersona(PERSONA_KEYS.teOrga),
  teOrgc: makePersona(PERSONA_KEYS.teOrgc),
  teOrgv: makePersona(PERSONA_KEYS.teOrgv),
  tePadm: makePersona(PERSONA_KEYS.tePadm),
  teC1: makePersona(PERSONA_KEYS.teC1),
  teC2: makePersona(PERSONA_KEYS.teC2),
  teView: makePersona(PERSONA_KEYS.teView),
  teNone: makePersona(PERSONA_KEYS.teNone),
  teXorg: makePersona(PERSONA_KEYS.teXorg),
})
