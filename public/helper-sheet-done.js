// PLT-78-AC4: 「回到群組」. Closes LINE's window. If that fails, the page keeps saying that the repair was sent, and LINE's own ✕ closes it.
const liffId = document.getElementById("sheet-done").dataset.liff;
try {
  const liff = (await import("/line-liff-sdk.js")).default;
  await liff.init({ liffId });
  if (liff.isInClient()) liff.closeWindow();
} catch { /* The page already says what happened. */ }
