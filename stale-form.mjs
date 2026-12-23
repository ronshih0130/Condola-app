// A page that was opened before a release still sends its form to the version it came from. For the forms in which
// someone accepts the terms or the privacy policy, this wrapper around custom-worker.mjs loads the page anew, so that
// the person sees the text of today. Everything else on these pages gets the server's own answer: signing in, signing
// out, checking a partner code.

// Not /join: its token stands in the fragment, which never reaches the server.
const ACCEPTS = /^\/(?:partner-consent|consent(?:\/portal)?|signup(?:\/firm)?|accept\/[^/]+)\/?$/;
const NOT_FOUND = "x-nextjs-action-not-found";
const REDIRECT = "x-action-redirect";
/** These forms are far smaller. Larger bodies aren't copied. */
const LARGEST = 65536;
/** The ticks, as the browser sends them: `name="1_consent"`. An empty box isn't sent. */
const TICKED = /name="(?:[^"]*_)?(?:consent|partnerConsent)"/;
/** A form that sends which text it showed handles an unknown answer itself, and keeps what was typed. */
const NAMES_ITS_TEXT = /name="(?:[^"]*_)?shown(?:Terms|Privacy)"/;

/** Nothing to draw: the browser then opens the address as a new document. Cookies and all other headers stay. */
function openAgain(response, location) {
  const headers = new Headers(response.headers);
  for (const name of [NOT_FOUND, "content-type", "content-length", "content-encoding"]) headers.delete(name);
  headers.set(REDIRECT, location);
  return new Response(null, { status: 303, headers });
}

export function staleForms(fetch) {
  return async (request, env, ctx) => {
    const url = new URL(request.url);
    if (request.method !== "POST" || !request.headers.get("next-action") || !ACCEPTS.test(url.pathname)) return fetch(request, env, ctx);
    const length = Number(request.headers.get("content-length"));
    const copy = length > 0 && length <= LARGEST ? request.clone() : null;
    const response = await fetch(request, env, ctx);

    const target = response.headers.get(REDIRECT);
    // `error=terms`: the server didn't learn which text the form had shown.
    if (target) return /[?&]error=terms(?:[&;]|$)/.test(target) ? openAgain(response, target) : response;
    if (response.headers.get(NOT_FOUND) !== "1") return response;
    const body = copy ? await copy.text() : "";
    if (!TICKED.test(body) || NAMES_ITS_TEXT.test(body)) return response;
    url.searchParams.set("error", "terms");
    return openAgain(response, `${url.pathname}${url.search};replace`);
  };
}
