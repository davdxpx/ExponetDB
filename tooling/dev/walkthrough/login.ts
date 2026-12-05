/**
 * Signing in to the walkthrough lab with Playwright (README.md in this
 * directory). Works with any Playwright `Page` (no import of Playwright
 * here):
 *
 *   import { signIn, reauth } from './tooling/dev/walkthrough/login.ts'
 *   await signIn(page, 'owner')                          // passkey (default)
 *   await signIn(page, 'developer', { method: 'password' }) // password, then TOTP
 *   await reauth(page, 'owner')   // confirms an open re-authentication dialog
 *
 * Both methods load the person's passkey into a Chrome virtual
 * authenticator of the page (CDP), so the Web App's re-authentication
 * dialogs can be confirmed with it later. Passkey sign-in can run in
 * parallel for the same person; password sign-in uses a TOTP code, and each
 * 30-second step is accepted once per person, so `nextTotp` hands out
 * unused steps across processes and waits when they are used up.
 */
import { type CdpLike, identity, nextTotp, type PageLike, timeCounter } from './lib.ts'

export interface SignInOptions {
  /** `passkey` (default: fast, no TOTP step used) or `password` (password, then TOTP). */
  readonly method?: 'passkey' | 'password'
  /** A path to open after the sign-in, e.g. `/targets`. */
  readonly next?: string
}

const authenticators = new WeakMap<PageLike, { cdp: CdpLike; authenticatorId: string }>()

/** Puts `who`'s passkey (and only it) into the page's virtual authenticator. */
export async function usePasskey(page: PageLike, who: string): Promise<void> {
  const id = identity(who)
  let auth = authenticators.get(page)
  if (auth === undefined) {
    const cdp = await page.context().newCDPSession(page)
    await cdp.send('WebAuthn.enable', { enableUI: false })
    const added = (await cdp.send('WebAuthn.addVirtualAuthenticator', {
      options: {
        protocol: 'ctap2',
        transport: 'internal',
        hasResidentKey: true,
        hasUserVerification: true,
        isUserVerified: true,
        automaticPresenceSimulation: true,
      },
    })) as { authenticatorId: string }
    auth = { cdp, authenticatorId: added.authenticatorId }
    authenticators.set(page, auth)
  }
  await auth.cdp.send('WebAuthn.clearCredentials', { authenticatorId: auth.authenticatorId })
  await auth.cdp.send('WebAuthn.addCredential', {
    authenticatorId: auth.authenticatorId,
    credential: {
      credentialId: id.passkey.credentialId,
      isResidentCredential: true,
      rpId: id.passkey.rpId,
      privateKey: id.passkey.privateKey,
      userHandle: id.passkey.userHandle,
      // Above every counter used so far (the server refuses one that does not grow).
      signCount: timeCounter(),
    },
  })
}

/** Signs `who` (owner, admin, developer, viewer) in on the page's `/login`. */
export async function signIn(
  page: PageLike,
  who: string,
  options: SignInOptions = {},
): Promise<void> {
  const id = identity(who)
  await usePasskey(page, who)
  await page.goto(`${id.origin}/login`)
  if ((options.method ?? 'passkey') === 'passkey') {
    await page.click('#passkey-sign-in')
  } else {
    await page.fill('#password-sign-in input[name="email"]', id.email)
    await page.fill('#password-sign-in input[name="password"]', id.password)
    await page.click('#password-sign-in button[type="submit"]')
    await page.waitForSelector('#totp-sign-in')
    await page.fill('#totp-sign-in input[name="code"]', await nextTotp(who, id.totpSecret))
    await page.click('#totp-sign-in button[type="submit"]')
  }
  await page.waitForURL((url) => !url.pathname.startsWith('/login'), { timeout: 30_000 })
  await page.locator('main').waitFor()
  if (options.next !== undefined) {
    await page.goto(`${id.origin}${options.next}`)
    await page.locator('main').waitFor()
  }
}

/**
 * Confirms the Web App's re-authentication dialog (shown before sensitive
 * actions) with the passkey, if it opens within `timeoutMs`; returns whether
 * it did.
 */
export async function reauth(page: PageLike, who: string, timeoutMs = 5_000): Promise<boolean> {
  const dialog = '[role="dialog"][data-reauth]'
  const shown = await page
    .waitForSelector(dialog, { timeout: timeoutMs })
    .then(() => true)
    .catch(() => false)
  if (!shown) return false
  await usePasskey(page, who)
  await page.click('#reauth-passkey')
  await page.waitForSelector(dialog, { state: 'detached', timeout: 15_000 })
  return true
}
