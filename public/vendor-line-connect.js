/* VEN-33: nothing is sent before both boxes are ticked and the button is pressed. No storage, no caller-controlled address. */
(() => {
 const config = JSON.parse(document.getElementById("connect-data").textContent);
 const form = document.getElementById("connect-form"), error = document.getElementById("connect-error"), button = form.querySelector("button");
 const terms = document.getElementById("connect-terms"), line = document.getElementById("connect-line");
 form.onsubmit = async event => {
  event.preventDefault();
  if (button.disabled || !terms.checked || !line.checked) return;
  button.disabled = true; error.hidden = true;
  try {
   const response = await fetch("/v/connect", { method: "POST", credentials: "same-origin", cache: "no-store", referrerPolicy: "no-referrer",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ csrf: config.csrf, flow: config.flow, terms: "true", line: "true", termsVersion: config.termsVersion, privacyVersion: config.privacyVersion }) });
   // The terms changed while the page was open: show the new ones, unticked.
   if (response.status === 409) { location.reload(); return; }
   if (!response.ok) throw new Error("unavailable");
   const { next } = await response.json();
   if (next !== "/v/link" && !/^\/v\/[\w-]{43,497}(?:\?line=(?:connected|refused|error))?$/.test(next)) throw new Error("unavailable");
   location.replace(next);
  } catch { error.hidden = false; button.disabled = false; }
 };
})();
