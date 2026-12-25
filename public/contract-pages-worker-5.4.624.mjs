// The pdf.js worker for the pages of a lease contract (src/lib/contract-pages.ts), under our own small entry.
// pdf.js only prints a warning when it leaves something out of a page: a picture it cannot decode, a font it cannot read.
// Whoever signs must not miss that, so each message goes to the page as well. pdf.js ignores messages that are not its own.
// The version is in this file's name and in the address below: an open page never gets the worker of another version.
import "/vendor/pdfjs-dist/5.4.624/pdf.worker.min.mjs";

const tell = (message) => self.postMessage({ contractPage: String(message) });
console.warn = tell;
console.info = tell;
