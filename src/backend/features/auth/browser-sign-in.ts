/**
 * Sign-in for an embedded browser that can't show Onshape's login well, such as
 * Unlayered Slicer's tab: the user signs in in their own browser, and the tab
 * claims that session with a one-time code.
 */
import { HttpStatus } from "http-status-ts";
import { internalError } from "../../lib/api-error";
import { type AppContext } from "../../lib/context";
import { kvStore } from "../../lib/kv-store";
import { isSignedIn } from "./request-auth";
import { adoptSession, getSessionId } from "./session";
import {
    browserSignInPath,
    type BrowserSignInClaimOut,
    type BrowserSignInOut
} from "./browser-sign-in-contract";

/** Long enough to sign in to Onshape, short enough that a leaked code is soon useless. */
const BROWSER_SIGN_IN_TTL_SECONDS = 10 * 60;

/** Pending until the user's browser signs in, then names the session to adopt. */
interface BrowserSignIn {
    sessionId?: string;
}

const browserSignIns = kvStore<BrowserSignIn>("browser-sign-in", {
    ttlSeconds: BROWSER_SIGN_IN_TTL_SECONDS
});

function randomCode(): string {
    const bytes = crypto.getRandomValues(new Uint8Array(32));
    return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

function readCode(c: AppContext): string {
    const code = c.req.param("code");
    if (!code) {
        throw new Error("Missing code route param");
    }
    return code;
}

/** POST /api/browser-sign-in, from the embedded tab. */
export async function startBrowserSignIn(c: AppContext): Promise<Response> {
    const code = randomCode();
    await browserSignIns.put(c.env.KV, code, {});
    return c.json({
        code,
        path: browserSignInPath(code)
    } satisfies BrowserSignInOut);
}

/** GET /auth/browser-sign-in/:code, in the user's own browser. */
export async function finishBrowserSignIn(c: AppContext): Promise<Response> {
    const code = readCode(c);
    const pending = await browserSignIns.get(c.env.KV, code);
    if (!pending) {
        return c.html(
            page(
                "This sign-in link expired. Start again from Unlayered Slicer."
            ),
            HttpStatus.NOT_FOUND
        );
    }
    if (!(await isSignedIn(c))) {
        const query = new URLSearchParams({
            redirectUrl: browserSignInPath(code)
        });
        return c.redirect("/auth/sign-in?" + query.toString());
    }
    await browserSignIns.put(c.env.KV, code, { sessionId: getSessionId(c) });
    return c.html(
        page(
            "Signed in. You can close this tab and return to Unlayered Slicer."
        )
    );
}

/** POST /api/browser-sign-in/:code/claim, polled by the embedded tab. */
export async function claimBrowserSignIn(c: AppContext): Promise<Response> {
    const code = readCode(c);
    const signIn = await browserSignIns.get(c.env.KV, code);
    if (!signIn) {
        throw internalError("Sign-in expired", HttpStatus.NOT_FOUND);
    }
    if (!signIn.sessionId) {
        return c.json({ signedIn: false } satisfies BrowserSignInClaimOut);
    }
    await browserSignIns.delete(c.env.KV, code);
    await adoptSession(c, signIn.sessionId);
    return c.json({ signedIn: true } satisfies BrowserSignInClaimOut);
}

function page(message: string): string {
    return `<!doctype html><meta charset="utf-8"><title>FRCDesignApp</title><body style="font-family:system-ui,sans-serif;background:#242424;color:#eee;display:grid;place-items:center;height:100vh;margin:0"><p style="font-size:18px">${message}</p></body>`;
}
