// @vitest-environment node
// The routes run the real Edupass module. oauth4webapi checks `instanceof Response`,
// `Uint8Array`, and `CryptoKey` against Node's globals, which the jsdom realm would break.
import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, type KeyObject, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { type RequestEvent } from '@sveltejs/kit';
import pino from 'pino';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { HOME_PATH } from '$lib/helpers/index.js';

const { mockSignIn, mockFindUnique, mockFindMany, mockUpdate, mockUpsert } = vi.hoisted(() => ({
  mockSignIn: vi.fn(),
  mockFindUnique: vi.fn<() => Promise<{ id: string } | null>>(),
  mockFindMany: vi.fn<(args: { where: unknown }) => Promise<{ id: string }[]>>(),
  mockUpdate:
    vi.fn<
      (args: {
        where: { id: string };
        data: { edupassId: string; name: string; email: string };
      }) => Promise<unknown>
    >(),
  // Typed with the args the route passes to `db.user.upsert`.
  mockUpsert:
    vi.fn<
      (args: {
        where: { edupassId: string };
        create: { name: string; email: string; edupassId: string };
        update: { name: string; email: string };
      }) => Promise<unknown>
    >(),
}));

// Mutable env object: the Edupass module reads `$env/dynamic/private` when it loads the settings.
const env: Record<string, string | undefined> = {};
vi.mock('$env/dynamic/private', () => ({ env }));

// `$lib/helpers` re-exports the analytics module, which reads the public env at import time.
vi.mock('$env/dynamic/public', () => ({ env: {} }));

vi.mock('$lib/server/db.js', () => ({
  db: {
    user: {
      findUnique: mockFindUnique,
      findMany: mockFindMany,
      update: mockUpdate,
      upsert: mockUpsert,
    },
  },
}));

const ISSUER = 'https://login.microsoftonline.com/test-tenant-0000/v2.0';
const TOKEN_ENDPOINT = 'https://login.microsoftonline.com/test-tenant-0000/oauth2/v2.0/token';
const JWKS_URI = 'https://login.microsoftonline.com/test-tenant-0000/discovery/v2.0/keys';
const CLIENT_ID = 'test-client-id-1111';

const EDUPASS_ID = '000012345678';

// The key Edupass signs ID tokens with, served from the fake `jwks_uri`.
const idTokenKeys = generateKeyPairSync('rsa', { modulusLength: 2048 });

// A throwaway RSA key and self-signed certificate, made with the openssl CLI once per file, then
// loaded into the env the Edupass module reads.
let keysDir: string;

beforeAll(() => {
  keysDir = mkdtempSync(join(tmpdir(), 'edupass-test-'));
  execFileSync(
    'openssl',
    [
      ...'req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=test-only-edupass'.split(' '),
      '-keyout',
      join(keysDir, 'key.pem'),
      '-out',
      join(keysDir, 'cert.pem'),
    ],
    { stdio: ['ignore', 'ignore', 'pipe'] },
  );
  env.EDUPASS_OIDC_URL = ISSUER;
  env.EDUPASS_CLIENT_ID = CLIENT_ID;
  env.EDUPASS_CERTIFICATE = readFileSync(join(keysDir, 'cert.pem'), 'utf8');
  env.EDUPASS_PRIVATE_KEY = readFileSync(join(keysDir, 'key.pem'), 'utf8');
});

afterAll(() => {
  rmSync(keysDir, { recursive: true, force: true });
});

let requests: { url: string; method: string; body: URLSearchParams | null }[] = [];
let tokenResponse: () => Response;

// Makes the token endpoint return a valid Edupass ID token, with the `claims` overrides applied and
// signed by `signingKey`. A claim set to `undefined` is left out, because `JSON.stringify` drops it,
// the way Edupass leaves out a claim it has no value for.
function serveIdToken({
  claims = {},
  signingKey = idTokenKeys.privateKey,
}: { claims?: Record<string, unknown>; signingKey?: KeyObject } = {}): void {
  const iat = Math.floor(Date.now() / 1000);
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({
      iss: ISSUER,
      aud: CLIENT_ID,
      // Differs from `id`, so the lookup test shows which claim keys the learner.
      sub: 'entra-sub-must-not-be-used',
      iat,
      nbf: iat,
      exp: iat + 3600,
      id: EDUPASS_ID,
      name: 'Edupass Learner',
      identityType: 'Staff',
      notificationEmail: 'notify@example.com',
      cesEmail: 'ces@example.com',
      iconEmail: 'icon@example.com',
      wogEmail: 'wog@example.com',
      ...claims,
    }),
  ).toString('base64url');
  tokenResponse = () =>
    new Response(
      JSON.stringify({
        token_type: 'Bearer',
        access_token: 'test-access-token',
        id_token: `${header}.${payload}.${sign('sha256', Buffer.from(`${header}.${payload}`), signingKey).toString('base64url')}`,
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
}

function serveTokenError(error: string): void {
  tokenResponse = () =>
    new Response(JSON.stringify({ error, error_description: 'Trace ID: test-trace-id' }), {
      status: 400,
      headers: { 'content-type': 'application/json' },
    });
}

// A real logger that writes nothing. Each route logs through a child, which is the one spied on.
const silentLogger = pino({ level: 'silent' });
const routeLogger = silentLogger.child<string>({});
vi.spyOn(silentLogger, 'child').mockReturnValue(routeLogger);
const logInfo = vi.spyOn(routeLogger, 'info');
const logWarn = vi.spyOn(routeLogger, 'warn');
const logError = vi.spyOn(routeLogger, 'error');

// The route loaded for the current test, with the env as set in `beforeAll`.
let GET: typeof import('./+server.js').GET;

// A stand-in for the learner session, with its key-value store open to the tests.
function buildSession() {
  const data = new Map<string, unknown>();
  return {
    data,
    get: (key: string) => data.get(key) ?? null,
    set: (key: string, value: unknown) => void data.set(key, value),
    del: (key: string) => void data.delete(key),
  };
}

type Session = ReturnType<typeof buildSession>;

// Leaves the session the way `/auth/edupass` does, and returns the state Edupass sends back.
function startSignIn(session: Session, returnTo = '/') {
  const state = Buffer.from(JSON.stringify({ return_to: returnTo })).toString('base64url');
  session.set('edupassCodeVerifier', 'test-code-verifier');
  session.set('edupassState', state);
  return state;
}

// A request with every field SvelteKit gives a route. The route reads only `url` and `locals`.
function callbackEvent(
  session: Session,
  query: Record<string, string>,
): RequestEvent<Record<string, never>, '/(main)/auth/edupass/callback'> {
  const url = new URL(`http://localhost/auth/edupass/callback?${new URLSearchParams(query)}`);
  return {
    cookies: {
      get: () => undefined,
      getAll: () => [],
      set: vi.fn(),
      delete: vi.fn(),
      serialize: () => '',
    },
    fetch,
    getClientAddress: () => '127.0.0.1',
    locals: { logger: silentLogger, session },
    params: {},
    platform: undefined,
    request: new Request(url),
    route: { id: '/(main)/auth/edupass/callback' },
    setHeaders: vi.fn(),
    url,
    isDataRequest: false,
    isSubRequest: false,
    isRemoteRequest: false,
    tracing: { enabled: false, root: {}, current: {} },
  };
}

beforeEach(async () => {
  vi.clearAllMocks();
  requests = [];
  serveIdToken();
  // oauth4webapi always calls `fetch(url.href, init)`, with a `URLSearchParams` body on POST.
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const method = init?.method ?? 'GET';
    requests.push({
      url,
      method,
      body: init?.body instanceof URLSearchParams ? init.body : null,
    });

    if (url === `${ISSUER}/.well-known/openid-configuration`) {
      return new Response(
        JSON.stringify({
          issuer: ISSUER,
          authorization_endpoint:
            'https://login.microsoftonline.com/test-tenant-0000/oauth2/v2.0/authorize',
          token_endpoint: TOKEN_ENDPOINT,
          jwks_uri: JWKS_URI,
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === JWKS_URI) {
      return new Response(
        JSON.stringify({
          keys: [
            {
              ...idTokenKeys.publicKey.export({ format: 'jwk' }),
              use: 'sig',
              alg: 'RS256',
            },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }
    if (url === TOKEN_ENDPOINT && method === 'POST') {
      return tokenResponse();
    }
    return new Response('not found', { status: 404 });
  });
  mockFindUnique.mockResolvedValue(null);
  mockFindMany.mockResolvedValue([]);
  mockUpdate.mockImplementation(async ({ where, data }) => ({
    id: where.id,
    email: data.email,
    name: data.name,
  }));
  mockUpsert.mockImplementation(async ({ update }) => ({
    id: '7',
    email: update.email,
    name: update.name,
  }));
  mockSignIn.mockResolvedValue(undefined);

  // Fresh routes and one shared Edupass module per test, with the settings loaded as the root `init`
  // hook loads them at startup. The real auth index connects to Valkey at import, so its mock holds
  // only `learnerAuth`. A `vi.mock` factory result outlives `vi.resetModules()`, so it is registered
  // here.
  vi.resetModules();
  vi.doMock('$lib/server/auth/index.js', () => ({ learnerAuth: { signIn: mockSignIn } }));
  const { loadEdupassSettings } = await import('$lib/server/auth/edupass.js');
  await loadEdupassSettings();
  ({ GET } = await import('./+server.js'));
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('GET /auth/edupass/callback', () => {
  describe('when the state does not match the session', () => {
    test('redirects to the login page with an error', async () => {
      const session = buildSession();
      startSignIn(session);

      const thrown: unknown = await Promise.resolve(
        GET(callbackEvent(session, { code: 'auth-code', state: 'forged-state' })),
      ).catch((err: unknown) => err);

      expect(thrown).toMatchObject({
        status: 302,
        location: '/login?error=oauth2_callback_failed',
      });
    });

    test('does not redeem the code', async () => {
      const session = buildSession();
      startSignIn(session);

      await Promise.resolve(
        GET(callbackEvent(session, { code: 'auth-code', state: 'forged-state' })),
      ).catch(() => undefined);

      expect(requests).not.toContainEqual(
        expect.objectContaining({ url: TOKEN_ENDPOINT, method: 'POST' }),
      );
    });

    test('removes the verifier from the session', async () => {
      const session = buildSession();
      startSignIn(session);

      await Promise.resolve(
        GET(callbackEvent(session, { code: 'auth-code', state: 'forged-state' })),
      ).catch(() => undefined);

      expect(session.data.has('edupassCodeVerifier')).toBe(false);
    });

    test('removes the state from the session', async () => {
      const session = buildSession();
      startSignIn(session);

      await Promise.resolve(
        GET(callbackEvent(session, { code: 'auth-code', state: 'forged-state' })),
      ).catch(() => undefined);

      expect(session.data.has('edupassState')).toBe(false);
    });
  });

  describe('when no sign-in was started in the session', () => {
    test('redirects to the login page with an error', async () => {
      const thrown: unknown = await Promise.resolve(
        GET(callbackEvent(buildSession(), { code: 'auth-code', state: 'any-state' })),
      ).catch((err: unknown) => err);

      expect(thrown).toMatchObject({
        status: 302,
        location: '/login?error=oauth2_callback_failed',
      });
    });
  });

  describe('saving the learner', () => {
    test('finds the learner by the Edupass ID', async () => {
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockUpsert.mock.lastCall?.[0].where).toEqual({ edupassId: EDUPASS_ID });
    });

    test('creates a missing learner with the Edupass ID, name and chosen email', async () => {
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockUpsert.mock.lastCall?.[0].create).toEqual({
        edupassId: EDUPASS_ID,
        name: 'Edupass Learner',
        email: 'ces@example.com',
      });
    });

    test('updates an existing learner with the name and chosen email', async () => {
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockUpsert.mock.lastCall?.[0].update).toEqual({
        name: 'Edupass Learner',
        email: 'ces@example.com',
      });
    });

    test('signs the saved learner in', async () => {
      const session = buildSession();
      const state = startSignIn(session);
      const event = callbackEvent(session, { code: 'auth-code', state });

      await Promise.resolve(GET(event)).catch(() => undefined);

      expect(mockSignIn).toHaveBeenCalledExactlyOnceWith(event, {
        id: '7',
        email: 'ces@example.com',
        name: 'Edupass Learner',
      });
    });

    test('uses the ICON email when there is no CES email', async () => {
      serveIdToken({ claims: { cesEmail: undefined } });
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockUpsert.mock.lastCall?.[0].update.email).toBe('icon@example.com');
    });

    test('uses the WOG email when the CES and ICON emails are empty', async () => {
      serveIdToken({ claims: { cesEmail: '', iconEmail: '' } });
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockUpsert.mock.lastCall?.[0].update.email).toBe('wog@example.com');
    });

    test('stores the chosen email as Edupass sends it', async () => {
      serveIdToken({ claims: { cesEmail: 'John.Tan@Example.COM' } });
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockUpsert.mock.lastCall?.[0].update.email).toBe('John.Tan@Example.COM');
    });
  });

  describe('linking a unlinked account with the ICON email', () => {
    test('signs the learner in to the unlinked account', async () => {
      mockFindMany.mockResolvedValue([{ id: 'unlinked-1' }]);
      const session = buildSession();
      const state = startSignIn(session);
      const event = callbackEvent(session, { code: 'auth-code', state });

      await Promise.resolve(GET(event)).catch(() => undefined);

      expect(mockSignIn).toHaveBeenCalledExactlyOnceWith(event, {
        id: 'unlinked-1',
        email: 'ces@example.com',
        name: 'Edupass Learner',
      });
    });

    test('saves the Edupass ID, name and chosen email on the unlinked account', async () => {
      mockFindMany.mockResolvedValue([{ id: 'unlinked-1' }]);
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockUpdate.mock.lastCall?.[0].data).toEqual({
        edupassId: EDUPASS_ID,
        name: 'Edupass Learner',
        email: 'ces@example.com',
      });
    });

    test('links the unlinked account only while it has no Edupass ID', async () => {
      mockFindMany.mockResolvedValue([{ id: 'unlinked-1' }]);
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockUpdate.mock.lastCall?.[0].where).toEqual({
        id: 'unlinked-1',
        AND: { edupassId: null },
      });
    });

    test('finds unlinked accounts by the ICON email in any letter case', async () => {
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockFindMany.mock.lastCall?.[0].where).toEqual({
        edupassId: null,
        email: { equals: 'icon@example.com', mode: 'insensitive' },
      });
    });

    test('escapes the ICON email so ILIKE matches it exactly', async () => {
      serveIdToken({ claims: { iconEmail: 'jo\\hn_tan%@example.com' } });
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockFindMany.mock.lastCall?.[0].where).toEqual({
        edupassId: null,
        email: { equals: 'jo\\\\hn\\_tan\\%@example.com', mode: 'insensitive' },
      });
    });

    test('logs the link with the user ID, Edupass ID and ICON email', async () => {
      mockFindMany.mockResolvedValue([{ id: 'unlinked-1' }]);
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(logInfo).toHaveBeenCalledWith(
        { userId: 'unlinked-1', edupassId: EDUPASS_ID, edupassEmail: 'icon@example.com' },
        'Linked a Glow account to Edupass',
      );
    });

    test('skips the unlinked lookup when an account has the Edupass ID', async () => {
      mockFindUnique.mockResolvedValue({ id: '7' });
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockFindMany).not.toHaveBeenCalled();
    });

    test('skips the unlinked lookup when the ICON email is empty', async () => {
      serveIdToken({ claims: { iconEmail: '' } });
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockFindMany).not.toHaveBeenCalled();
    });

    test('logs an error when finding the account by Edupass ID fails', async () => {
      mockFindUnique.mockRejectedValue(new Error('connection refused'));
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(logError).toHaveBeenCalledWith(
        expect.anything(),
        'Failed to find the user by Edupass ID',
      );
    });

    test('logs an error when finding unlinked accounts by the ICON email fails', async () => {
      mockFindMany.mockRejectedValue(new Error('connection refused'));
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(logError).toHaveBeenCalledWith(
        expect.anything(),
        'Failed to find unlinked users by ICON email',
      );
    });

    describe('when linking fails', () => {
      test('redirects to the login page with an error', async () => {
        mockFindMany.mockResolvedValue([{ id: 'unlinked-1' }]);
        mockUpdate.mockRejectedValue(new Error('No record was found for an update.'));
        const session = buildSession();
        const state = startSignIn(session);

        const thrown: unknown = await Promise.resolve(
          GET(callbackEvent(session, { code: 'auth-code', state })),
        ).catch((err: unknown) => err);

        expect(thrown).toMatchObject({
          status: 302,
          location: '/login?error=oauth2_callback_failed',
        });
      });

      test('logs an error', async () => {
        mockFindMany.mockResolvedValue([{ id: 'unlinked-1' }]);
        mockUpdate.mockRejectedValue(new Error('No record was found for an update.'));
        const session = buildSession();
        const state = startSignIn(session);

        await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
          () => undefined,
        );

        expect(logError).toHaveBeenCalledWith(
          expect.anything(),
          'Failed to link the user to Edupass',
        );
      });
    });

    describe('when the ICON email matches more than one account', () => {
      test('redirects to the login page with an error', async () => {
        mockFindMany.mockResolvedValue([{ id: 'unlinked-1' }, { id: 'unlinked-2' }]);
        const session = buildSession();
        const state = startSignIn(session);

        const thrown: unknown = await Promise.resolve(
          GET(callbackEvent(session, { code: 'auth-code', state })),
        ).catch((err: unknown) => err);

        expect(thrown).toMatchObject({
          status: 302,
          location: '/login?error=oauth2_callback_failed',
        });
      });

      test('links neither account', async () => {
        mockFindMany.mockResolvedValue([{ id: 'unlinked-1' }, { id: 'unlinked-2' }]);
        const session = buildSession();
        const state = startSignIn(session);

        await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
          () => undefined,
        );

        expect(mockUpdate).not.toHaveBeenCalled();
      });

      test('logs an error with the user IDs, Edupass ID and ICON email', async () => {
        mockFindMany.mockResolvedValue([{ id: 'unlinked-1' }, { id: 'unlinked-2' }]);
        const session = buildSession();
        const state = startSignIn(session);

        await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
          () => undefined,
        );

        expect(logError).toHaveBeenCalledWith(
          {
            userIds: ['unlinked-1', 'unlinked-2'],
            edupassId: EDUPASS_ID,
            edupassEmail: 'icon@example.com',
          },
          'Failed to sign in because the ICON email matches more than one Glow account',
        );
      });
    });
  });

  describe('when the ID token has no email', () => {
    test('redirects to the login page with an error', async () => {
      serveIdToken({ claims: { cesEmail: undefined, iconEmail: undefined, wogEmail: undefined } });
      const session = buildSession();
      const state = startSignIn(session);

      const thrown: unknown = await Promise.resolve(
        GET(callbackEvent(session, { code: 'auth-code', state })),
      ).catch((err: unknown) => err);

      expect(thrown).toMatchObject({
        status: 302,
        location: '/login?error=oauth2_callback_failed',
      });
    });

    test('treats every empty email as missing', async () => {
      serveIdToken({ claims: { cesEmail: '', iconEmail: '', wogEmail: '' } });
      const session = buildSession();
      const state = startSignIn(session);

      const thrown: unknown = await Promise.resolve(
        GET(callbackEvent(session, { code: 'auth-code', state })),
      ).catch((err: unknown) => err);

      expect(thrown).toMatchObject({
        status: 302,
        location: '/login?error=oauth2_callback_failed',
      });
    });
  });

  describe('checking the identity type', () => {
    test.each(['Staff', 'Temp', 'Intern', 'Vendor'])(
      'signs in a learner whose identity type is %s',
      async (identityType) => {
        serveIdToken({ claims: { identityType } });
        const session = buildSession();
        const state = startSignIn(session);

        await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
          () => undefined,
        );

        expect(mockSignIn).toHaveBeenCalledOnce();
      },
    );

    test.each(['Student', 'Non-human', 'Others', 'staff'])(
      'redirects to the login page with an error when the identity type is %s',
      async (identityType) => {
        serveIdToken({ claims: { identityType } });
        const session = buildSession();
        const state = startSignIn(session);

        const thrown: unknown = await Promise.resolve(
          GET(callbackEvent(session, { code: 'auth-code', state })),
        ).catch((err: unknown) => err);

        expect(thrown).toMatchObject({
          status: 302,
          location: '/login?error=oauth2_callback_failed',
        });
      },
    );

    test('logs a warning with the Edupass ID and the identity type', async () => {
      serveIdToken({ claims: { identityType: 'Student' } });
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(logWarn).toHaveBeenCalledWith(
        { edupassId: EDUPASS_ID, identityType: 'Student' },
        'Rejected sign-in from an Edupass account with an identity type that is not allowed',
      );
    });

    test('does not save a learner whose identity type is not allowed', async () => {
      serveIdToken({ claims: { identityType: 'Student' } });
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockUpsert).not.toHaveBeenCalled();
    });

    test('checks the identity type before the email', async () => {
      serveIdToken({
        claims: {
          identityType: 'Student',
          cesEmail: undefined,
          iconEmail: undefined,
          wogEmail: undefined,
        },
      });
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(logWarn).toHaveBeenCalledWith(
        expect.anything(),
        'Rejected sign-in from an Edupass account with an identity type that is not allowed',
      );
    });

    test('logs an error with the Edupass ID when the ID token has no identityType claim', async () => {
      serveIdToken({ claims: { identityType: undefined } });
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(logError).toHaveBeenCalledWith(
        { edupassId: EDUPASS_ID },
        'Edupass ID token missing claim: identityType',
      );
    });
  });

  // The usual cause is another learner already holding the chosen email.
  describe('when saving the learner fails', () => {
    test('redirects to the login page with an error', async () => {
      mockUpsert.mockRejectedValue(new Error('Unique constraint failed on the fields: (`email`)'));
      const session = buildSession();
      const state = startSignIn(session);

      const thrown: unknown = await Promise.resolve(
        GET(callbackEvent(session, { code: 'auth-code', state })),
      ).catch((err: unknown) => err);

      expect(thrown).toMatchObject({
        status: 302,
        location: '/login?error=oauth2_callback_failed',
      });
    });

    test('logs an error', async () => {
      mockUpsert.mockRejectedValue(new Error('Unique constraint failed on the fields: (`email`)'));
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(logError).toHaveBeenCalledWith(expect.anything(), 'Failed to save user');
    });

    test('does not sign the learner in', async () => {
      mockUpsert.mockRejectedValue(new Error('Unique constraint failed on the fields: (`email`)'));
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockSignIn).not.toHaveBeenCalled();
    });
  });

  test.each([
    ['starting the session fails', () => mockSignIn.mockRejectedValue(new Error('valkey down'))],
    [
      'the token request fails',
      () => {
        tokenResponse = () => {
          throw new TypeError('network down');
        };
      },
    ],
  ])('redirects to the login page with an error when %s', async (_label, arrange) => {
    arrange();
    const session = buildSession();
    const state = startSignIn(session, '/unit/42');

    const thrown: unknown = await Promise.resolve(
      GET(callbackEvent(session, { code: 'auth-code', state })),
    ).catch((err: unknown) => err);

    expect(thrown).toMatchObject({ status: 302, location: '/login?error=oauth2_callback_failed' });
  });

  test('redirects to the login page with an error when discovery fails', async () => {
    const session = buildSession();
    const state = startSignIn(session);
    // A fresh Edupass module has no settings loaded, so its discovery throws.
    vi.resetModules();
    const { GET: routeWithoutSettings } = await import('./+server.js');

    const thrown: unknown = await Promise.resolve(
      routeWithoutSettings(callbackEvent(session, { code: 'auth-code', state })),
    ).catch((err: unknown) => err);

    expect(thrown).toMatchObject({ status: 302, location: '/login?error=oauth2_callback_failed' });
  });

  describe('Edupass errors from the authorization endpoint', () => {
    test.each([
      'access_denied',
      'server_error',
      'temporarily_unavailable',
      'interaction_required',
      'invalid_request',
    ])('shows the general sign-in error when Edupass sends %s', async (error) => {
      const session = buildSession();
      const state = startSignIn(session);

      const thrown: unknown = await Promise.resolve(
        GET(callbackEvent(session, { error, error_description: 'Trace ID: test', state })),
      ).catch((err: unknown) => err);

      expect(thrown).toMatchObject({
        status: 302,
        location: '/login?error=oauth2_callback_failed',
      });
    });

    test.each(['access_denied', 'server_error', 'temporarily_unavailable'])(
      'logs a warning when Edupass sends %s',
      async (error) => {
        const session = buildSession();
        const state = startSignIn(session);

        await Promise.resolve(
          GET(callbackEvent(session, { error, error_description: 'Trace ID: test', state })),
        ).catch(() => undefined);

        expect(logWarn).toHaveBeenCalled();
      },
    );

    test.each(['interaction_required', 'invalid_request'])(
      'logs an error when Edupass sends %s',
      async (error) => {
        const session = buildSession();
        const state = startSignIn(session);

        await Promise.resolve(
          GET(callbackEvent(session, { error, error_description: 'Trace ID: test', state })),
        ).catch(() => undefined);

        expect(logError).toHaveBeenCalled();
      },
    );
  });

  describe('Edupass errors from the token endpoint', () => {
    test.each([
      'invalid_grant',
      'interaction_required',
      'temporarily_unavailable',
      'invalid_client',
    ])('shows the general sign-in error when Edupass sends %s', async (error) => {
      serveTokenError(error);
      const session = buildSession();
      const state = startSignIn(session);

      const thrown: unknown = await Promise.resolve(
        GET(callbackEvent(session, { code: 'auth-code', state })),
      ).catch((err: unknown) => err);

      expect(thrown).toMatchObject({
        status: 302,
        location: '/login?error=oauth2_callback_failed',
      });
    });

    test.each(['invalid_grant', 'interaction_required', 'temporarily_unavailable'])(
      'logs a warning when Edupass sends %s',
      async (error) => {
        serveTokenError(error);
        const session = buildSession();
        const state = startSignIn(session);

        await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
          () => undefined,
        );

        expect(logWarn).toHaveBeenCalled();
      },
    );

    test('logs an error when Edupass sends invalid_client', async () => {
      serveTokenError('invalid_client');
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(logError).toHaveBeenCalled();
    });
  });

  describe('redirect after sign-in', () => {
    test('redirects to a site-relative return_to', async () => {
      const session = buildSession();
      const state = startSignIn(session, '/unit/42');

      const thrown: unknown = await Promise.resolve(
        GET(callbackEvent(session, { code: 'auth-code', state })),
      ).catch((err: unknown) => err);

      expect(thrown).toMatchObject({ status: 302, location: '/unit/42' });
    });

    test('redirects to the home page instead of an external return_to', async () => {
      const session = buildSession();
      const state = startSignIn(session, 'https://attacker.example/glow-login');

      const thrown: unknown = await Promise.resolve(
        GET(callbackEvent(session, { code: 'auth-code', state })),
      ).catch((err: unknown) => err);

      expect(thrown).toMatchObject({ status: 302, location: HOME_PATH });
    });

    test.each(['/auth', '/auth/google', '/auth/edupass/callback?x=1', '/%61uth/google', '/%ZZ'])(
      'redirects to the home page instead of %s',
      async (returnTo) => {
        const session = buildSession();
        const state = startSignIn(session, returnTo);

        const thrown: unknown = await Promise.resolve(
          GET(callbackEvent(session, { code: 'auth-code', state })),
        ).catch((err: unknown) => err);

        expect(thrown).toMatchObject({ status: 302, location: HOME_PATH });
      },
    );

    test('redirects to a return_to that only starts with the letters of /auth', async () => {
      const session = buildSession();
      const state = startSignIn(session, '/authors');

      const thrown: unknown = await Promise.resolve(
        GET(callbackEvent(session, { code: 'auth-code', state })),
      ).catch((err: unknown) => err);

      expect(thrown).toMatchObject({ status: 302, location: '/authors' });
    });
  });

  describe('code exchange and ID token checks', () => {
    test('sends the code and the PKCE verifier to Edupass', async () => {
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(
        Object.fromEntries(
          requests.find((request) => request.url === TOKEN_ENDPOINT && request.method === 'POST')
            ?.body ?? [],
        ),
      ).toMatchObject({
        code: 'auth-code',
        code_verifier: 'test-code-verifier',
        redirect_uri: 'http://localhost/auth/edupass/callback',
      });
    });

    test('accepts an ID token issued up to 30 seconds in the future', async () => {
      serveIdToken({
        claims: {
          iat: Math.floor(Date.now() / 1000) + 10,
          nbf: Math.floor(Date.now() / 1000),
          exp: Math.floor(Date.now() / 1000) + 3610,
        },
      });
      const session = buildSession();
      const state = startSignIn(session);

      await Promise.resolve(GET(callbackEvent(session, { code: 'auth-code', state }))).catch(
        () => undefined,
      );

      expect(mockSignIn).toHaveBeenCalledOnce();
    });

    test.each([
      ['has no id claim', { claims: { id: undefined } }],
      ['has no name claim', { claims: { name: undefined } }],
      ['has no identityType claim', { claims: { identityType: undefined } }],
      [
        'is signed by a key Edupass does not publish',
        { signingKey: generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey },
      ],
      [
        'was issued more than 30 seconds in the future',
        {
          claims: {
            iat: Math.floor(Date.now() / 1000) + 120,
            nbf: Math.floor(Date.now() / 1000),
            exp: Math.floor(Date.now() / 1000) + 3720,
          },
        },
      ],
    ])('redirects to the login page with an error when the ID token %s', async (_label, token) => {
      serveIdToken(token);
      const session = buildSession();
      const state = startSignIn(session);

      const thrown: unknown = await Promise.resolve(
        GET(callbackEvent(session, { code: 'auth-code', state })),
      ).catch((err: unknown) => err);

      expect(thrown).toMatchObject({
        status: 302,
        location: '/login?error=oauth2_callback_failed',
      });
    });
  });
});
