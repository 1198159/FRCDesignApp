/** A leaf the frontend imports. */

export interface BrowserSignInOut {
    code: string;
    /** Opened in the user's own browser. */
    path: string;
}

export interface BrowserSignInClaimOut {
    signedIn: boolean;
}

export function browserSignInPath(code: string): string {
    return `/auth/browser-sign-in/${code}`;
}
