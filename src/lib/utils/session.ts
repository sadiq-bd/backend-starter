import {
    CompactEncrypt,
    compactDecrypt,
    SignJWT,
    jwtVerify,
    type JWTPayload,
} from "jose";

import {
    getCookie,
    setCookie,
    deleteCookie,
} from "hono/cookie";

import type { Context, MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";

/*
|--------------------------------------------------------------------------
| Configuration
|--------------------------------------------------------------------------
*/

const COOKIE_NAME = "__Host-app_session";

const DEFAULT_TTL = 60 * 60 * 24 * 7; // 7 days

const ISSUER = "your-app";
const AUDIENCE = "your-app";

/*
|--------------------------------------------------------------------------
| Types
|--------------------------------------------------------------------------
*/

export type SessionPayload =
    JWTPayload & Record<string, unknown>;

export type SessionOptions = {
    ttl?: number;
};

export type SessionEnv = {
    SESSION_SIGNING_KEY: string;
    SESSION_ENCRYPTION_KEY: string;
};

export type SessionVariables = {
    session: SessionPayload;
};

/*
|--------------------------------------------------------------------------
| Key handling
|--------------------------------------------------------------------------
|
| Both keys must be 32-byte (256-bit) Base64 values.
|
*/

function base64ToBytes(value: string): Uint8Array {
    const binary = atob(value);

    return Uint8Array.from(
        binary,
        (char) => char.charCodeAt(0),
    );
}

function getKeys(env: SessionEnv) {
    const signingKey = base64ToBytes(
        env.SESSION_SIGNING_KEY,
    );

    const encryptionKey = base64ToBytes(
        env.SESSION_ENCRYPTION_KEY,
    );

    if (signingKey.length !== 32) {
        throw new Error(
            "SESSION_SIGNING_KEY must decode to exactly 32 bytes",
        );
    }

    if (encryptionKey.length !== 32) {
        throw new Error(
            "SESSION_ENCRYPTION_KEY must decode to exactly 32 bytes",
        );
    }

    return {
        signingKey,
        encryptionKey,
    };
}

/*
|--------------------------------------------------------------------------
| Validate TTL
|--------------------------------------------------------------------------
*/

function normalizeTTL(ttl?: number): number {
    const value = ttl ?? DEFAULT_TTL;

    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new Error(
            "Session TTL must be a positive safe integer",
        );
    }

    return value;
}

/*
|--------------------------------------------------------------------------
| Encrypt
|--------------------------------------------------------------------------
|
| Nested JWT:
|
| Payload
|   ↓
| HS256 JWS
|   ↓
| A256GCM JWE
|
| JWS = integrity/authenticity
| JWE = confidentiality
|
*/

async function encrypt(
    env: SessionEnv,
    payload: SessionPayload,
    ttl: number,
): Promise<string> {
    const {
        signingKey,
        encryptionKey,
    } = getKeys(env);

    /*
     * Don't allow application payload values
     * to control registered claims.
     *
     * These are controlled by this layer.
     */
    const {
        exp,
        iat,
        nbf,
        jti,
        iss,
        aud,
        ...applicationPayload
    } = payload;

    const signedJWT = await new SignJWT(
        applicationPayload,
    )
        .setProtectedHeader({
            alg: "HS256",
            typ: "JWT",
        })
        .setIssuedAt()
        .setJti(crypto.randomUUID())
        .setExpirationTime(`${ttl}s`)
        .setIssuer(ISSUER)
        .setAudience(AUDIENCE)
        .sign(signingKey);

    return new CompactEncrypt(
        new TextEncoder().encode(signedJWT),
    )
        .setProtectedHeader({
            alg: "dir",
            enc: "A256GCM",
            cty: "JWT",
        })
        .encrypt(encryptionKey);
}

/*
|--------------------------------------------------------------------------
| Decrypt + Verify
|--------------------------------------------------------------------------
*/

async function decrypt(
    env: SessionEnv,
    token?: string,
): Promise<SessionPayload | null> {
    if (!token) {
        return null;
    }

    try {
        const {
            signingKey,
            encryptionKey,
        } = getKeys(env);

        /*
         * Decrypt the outer JWE.
         */
        const { plaintext } = await compactDecrypt(
            token,
            encryptionKey,
        );

        /*
         * Recover the inner signed JWT.
         */
        const signedJWT = new TextDecoder().decode(
            plaintext,
        );

        /*
         * Verify:
         *
         * - signature
         * - algorithm
         * - expiration
         * - issuer
         * - audience
         */
        const { payload } =
            await jwtVerify<SessionPayload>(
                signedJWT,
                signingKey,
                {
                    algorithms: ["HS256"],
                    issuer: ISSUER,
                    audience: AUDIENCE,
                },
            );

        return payload;
    } catch {
        /*
         * Invalid / malformed / expired sessions
         * are simply treated as unauthenticated.
         */
        return null;
    }
}

/*
|--------------------------------------------------------------------------
| Set Cookie
|--------------------------------------------------------------------------
*/

function writeCookie(
    c: Context,
    token: string,
    ttl: number,
): void {
    setCookie(c, COOKIE_NAME, token, {
        httpOnly: true,
        secure: true,
        sameSite: "Lax",
        path: "/",
        maxAge: ttl,
    });
}

/*
|--------------------------------------------------------------------------
| Get Cookie
|--------------------------------------------------------------------------
*/

function readCookie(
    c: Context,
): string | undefined {
    return getCookie(c, COOKIE_NAME);
}

/*
|--------------------------------------------------------------------------
| Delete Cookie
|--------------------------------------------------------------------------
*/

function removeCookie(c: Context): void {
    deleteCookie(c, COOKIE_NAME, {
        secure: true,
        path: "/",
    });
}

/*
|--------------------------------------------------------------------------
| SET SESSION
|--------------------------------------------------------------------------
*/

export async function setSession(
    c: Context<{ Bindings: SessionEnv }>,
    payload: SessionPayload,
    options: SessionOptions = {},
): Promise<void> {
    const ttl = normalizeTTL(options.ttl);

    const token = await encrypt(
        c.env,
        payload,
        ttl,
    );

    writeCookie(c, token, ttl);
}

/*
|--------------------------------------------------------------------------
| GET SESSION
|--------------------------------------------------------------------------
*/

export async function getSession(
    c: Context<{ Bindings: SessionEnv }>,
): Promise<SessionPayload | null> {
    const token = readCookie(c);

    return decrypt(c.env, token);
}

/*
|--------------------------------------------------------------------------
| GET SESSION VALUE
|--------------------------------------------------------------------------
*/

export async function getSessionValue<T = unknown>(
    c: Context<{ Bindings: SessionEnv }>,
    key: string,
): Promise<T | null> {
    const session = await getSession(c);

    if (!session) {
        return null;
    }

    const value = session[key];

    return value === undefined
        ? null
        : (value as T);
}

/*
|--------------------------------------------------------------------------
| HAS SESSION
|--------------------------------------------------------------------------
*/

export async function hasSession(
    c: Context<{ Bindings: SessionEnv }>,
): Promise<boolean> {
    const token = readCookie(c);

    if (!token) {
        return false;
    }

    return (
        await decrypt(c.env, token)
    ) !== null;
}

/*
|--------------------------------------------------------------------------
| UPDATE SESSION
|--------------------------------------------------------------------------
|
| Reads the existing session, merges the supplied
| values, then creates a completely new token.
|
*/

export async function updateSession(
    c: Context<{ Bindings: SessionEnv }>,
    updates: Record<string, unknown>,
    options: SessionOptions = {},
): Promise<boolean> {
    const current = await getSession(c);

    if (!current) {
        return false;
    }

    /*
     * Prevent callers from modifying JWT
     * registered claims.
     *
     * This abstraction controls those.
     */
    const {
        exp,
        iat,
        nbf,
        jti,
        iss,
        aud,
        ...safeUpdates
    } = updates;

    const updated: SessionPayload = {
        ...current,
        ...safeUpdates,
    };

    await setSession(
        c,
        updated,
        options,
    );

    return true;
}

/*
|--------------------------------------------------------------------------
| UNSET SESSION
|--------------------------------------------------------------------------
*/

export function unsetSession(
    c: Context,
): void {
    removeCookie(c);
}

/*
|--------------------------------------------------------------------------
| REQUIRE SESSION
|--------------------------------------------------------------------------
|
| Returns null instead of automatically returning
| a 401 response, keeping this layer generic.
|
*/

export async function requireSession(
    c: Context<{ Bindings: SessionEnv }>,
): Promise<SessionPayload | null> {
    return getSession(c);
}

/*
|--------------------------------------------------------------------------
| SESSION MIDDLEWARE
|--------------------------------------------------------------------------
|
| Authentication-specific convenience middleware.
|
*/

export const sessionMiddleware:
    MiddlewareHandler<{
        Bindings: SessionEnv;
        Variables: SessionVariables;
    }> = createMiddleware(
        async (c: Context, next) => {
            const session = await getSession(c);

            if (!session) {
                return c.json(
                    {
                        success: false,
                        error: "Unauthorized",
                    },
                    401,
                );
            }

            c.set("session", session);

            await next();
        },
    );
    