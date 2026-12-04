import { useMutation } from "@tanstack/react-query";
import {
    type BrowserSignInClaimOut,
    type BrowserSignInOut
} from "@backend/features/auth/browser-sign-in-contract";
import { apiPost } from "../../lib/api-client";
import { useOnshapeLaunch } from "../../lib/onshape-params";

/** Returns to the page it was started from. */
export function startSignIn(): void {
    const query = new URLSearchParams({
        redirectUrl: window.location.pathname + window.location.search
    });
    // Sign-in names it as the company when it is an enterprise's.
    const { sessionCompanyId } = useOnshapeLaunch.getState();
    if (sessionCompanyId) {
        query.set("sessionCompanyId", sessionCompanyId);
    }
    window.location.href = "/auth/sign-in?" + query.toString();
}

const BROWSER_SIGN_IN_POLL_MS = 2000;
const BROWSER_SIGN_IN_TIMEOUT_MS = 10 * 60 * 1000;

/** For Unlayered Slicer's tab: signs in in the user's own browser, then claims that session here. */
export function useBrowserSignInMutation() {
    return useMutation({
        mutationKey: ["browser-sign-in"],
        mutationFn: async () => {
            const { code, path } =
                await apiPost<BrowserSignInOut>("/browser-sign-in");
            // The slicer opens a new window in the system browser.
            window.open(new URL(path, window.location.origin).href, "_blank");
            const deadline = Date.now() + BROWSER_SIGN_IN_TIMEOUT_MS;
            while (Date.now() < deadline) {
                await new Promise((r) =>
                    setTimeout(r, BROWSER_SIGN_IN_POLL_MS)
                );
                const { signedIn } = await apiPost<BrowserSignInClaimOut>(
                    `/browser-sign-in/${code}/claim`
                );
                if (signedIn) {
                    window.location.reload();
                    return;
                }
            }
        }
    });
}
