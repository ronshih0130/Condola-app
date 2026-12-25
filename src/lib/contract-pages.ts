/** Draws the pages of a lease contract with pdf.js, so that reading one needs no PDF viewer in the browser.
 * Everything comes from our own server; nothing is imported until somebody opens the reading step. */
type Library = typeof import("pdfjs-dist");

/** The pinned version in package.json. It is part of every address, so files of two versions never meet. */
export const PDFJS_VERSION = "5.4.624";
const FILES = `/vendor/pdfjs-dist/${PDFJS_VERSION}/`, LIBRARY = `${FILES}pdf.min.mjs`, WORKER = `${FILES}pdf.worker.min.mjs`;
/** Added to the worker. pdf.js only prints a warning when it leaves something out of a page: a picture it cannot decode, a font it cannot
 * read. Whoever signs must not miss that, so each message comes to the page as well. pdf.js ignores messages that are not its own. */
const TELL = "\n{ const tell = message => self.postMessage({ contractPage: String(message) }); console.warn = tell; console.info = tell; }";

/** Pixels in one page's canvas, 20 MB of memory. A phone browser drops canvases, without an error, when they use too much together. */
export const MAX_PIXELS = 5_000_000;
/** Seconds without any sign of progress, while the person has the page on screen. A reply may stop halfway and a worker the phone has
 * stopped never answers; a slow phone or line keeps showing progress, however long a page or a contract takes. */
const PATIENCE = 60;

/** One thing the person waits for. `signal` ends its requests and its worker, when time is up or when it is no longer needed. */
export type Wait = { signal: AbortSignal; /** Waiting starts again. */ begin(): void; /** Something has arrived. */ alive(): void;
  /** Nothing is waited for just now: reading may take as long as it likes. */ rest(): void; end(): void };
export function startWait(timeUp: () => void): Wait {
  const control = new AbortController();
  let quiet = 0, waiting = true;
  const clock = setInterval(() => { if (waiting && !document.hidden && ++quiet >= PATIENCE) { end(); timeUp(); } }, 1000);
  const end = () => { clearInterval(clock); control.abort(); };
  // In the background a phone stops the work with the timers, so whoever comes back gets the whole time again.
  document.addEventListener("visibilitychange", () => { quiet = 0; }, { signal: control.signal });
  return { signal: control.signal, end, begin() { quiet = 0; waiting = true; }, alive() { quiet = 0; }, rest() { waiting = false; } };
}

/** A whole file from our own server, part by part: each part is a sign of progress. */
export async function fetchFile(address: string, type: string, signal: AbortSignal, alive?: () => void, cache: RequestCache = "no-store") {
  const response = await fetch(address, { cache, signal });
  if (!response.ok || !response.body || !response.headers.get("content-type")?.includes(type)) throw new Error("Not the file");
  const parts: Uint8Array[] = [], reader = response.body.getReader();
  let length = 0;
  for (let part = await reader.read(); !part.done; part = await reader.read()) { alive?.(); parts.push(part.value); length += part.value.length; }
  if (!length) throw new Error("An empty file");
  const file = new Uint8Array(length);
  parts.reduce((at, part) => { file.set(part, at); return at + part.length; }, 0);
  return file;
}

/** What pdf.js says when it leaves out part of a page or draws letters it could not work out, and then carries on.
 * Messages about colours, line widths or a repaired file index are not here: the text is still all there. */
export const LOST_CONTENT = [
  // Pictures: a scanned page is one picture.
  "Unable to decode image", "Unable to decode inline image", "Image dimensions are missing",
  "ignoring the rest of the image data", "reached the end of the image data", "decodeScan - unexpected",
  // Letters. A damaged map may lose nearly all of them, or serve copying text only: the message is the same, so both count.
  "Invalid cMap data",
  "loadFont - ", "ensureStateFont", "is not available", "Font file is empty", "translateFont - fetching", "buildFontPaths - ignoring",
  "ignoring CIDToGIDMap data", "Ran out of space in font private use area", "charToGlyph - invalid", 'Required "glyf" table is not found',
  // The page's own instructions.
  "getOperatorList - ignoring XObject", "getOperatorList - ignoring errors", "getOperatorList - ignoring annotation data", "_parsedAnnotations: ",
  "getContentStream - ignoring sub-stream", "handleTilingType - ignoring pattern", "Invalid stream: ", " in flate stream",
  "is not supported.",
];
/** `StreamKind.ERROR` between pdf.js and its worker. When reading a page breaks off after the drawing has begun, pdf.js itself ends the
 * drawing as if it were complete, without a word. */
export const BROKEN_OFF = 5;
/** An error printed as it is: an embedded font or a font file of ours that could not be read. */
const BARE_ERROR = /^Warning: \w*(?:Error|Exception): /;

export function losesContent(message: string) {
  return BARE_ERROR.test(message) || LOST_CONTENT.some(part => message.includes(part));
}

export type PageDrawer = {
  /** The page as a picture, `width` CSS pixels wide and sharp on this screen. Rejects unless all of it was drawn. One at a time. */
  draw(file: Uint8Array, width: number): Promise<HTMLCanvasElement>;
  close(): void;
};

/** Gives the memory back now, not when the browser collects it. */
export function release(canvas: HTMLCanvasElement) {
  canvas.width = canvas.height = 0;
  canvas.remove();
}

/** Asks the server again with `cache` "reload": a browser may keep a file that arrived damaged. Nothing is started, and what runs is stopped,
 * once `signal` has ended. A script or worker that the browser loads by its address cannot be ended when the reply never ends, so we
 * fetch both files and run what has arrived. */
export async function openPageDrawer(cache: "default" | "reload", signal: AbortSignal, alive?: () => void): Promise<PageDrawer> {
  const [library, code] = await Promise.all([LIBRARY, WORKER].map(address => fetchFile(address, "javascript", signal, alive, cache)));
  const [script, thread] = [[library], [code, TELL]].map(parts => URL.createObjectURL(new Blob(parts, { type: "text/javascript" })));
  const forget = () => { URL.revokeObjectURL(script); URL.revokeObjectURL(thread); };
  let pdfjs: Library;
  try { pdfjs = await import(/* webpackIgnore: true */ script); signal.throwIfAborted(); }
  catch (error) { forget(); throw error; }
  const port = new Worker(thread, { type: "module" });
  let lost = "", fail: (error: Error) => void = () => {};
  const stopped = new Promise<never>((_, reject) => { fail = reject; });
  stopped.catch(() => {});
  port.addEventListener("error", () => fail(new Error("The PDF worker stopped")));
  port.addEventListener("message", event => {
    alive?.();
    const { contractPage: message, stream } = event.data as { contractPage?: string; stream?: number };
    if (stream === BROKEN_OFF) lost ||= "The page broke off";
    if (message && losesContent(message)) lost ||= message;
  });
  const worker = new pdfjs.PDFWorker({ port: port as unknown as null, verbosity: pdfjs.VerbosityLevel.INFOS });
  const files = new URL(FILES, location.href).href;
  const close = () => { fail(new Error("Closed")); worker.destroy(); port.terminate(); forget(); };
  signal.addEventListener("abort", close);

  async function paint(task: ReturnType<Library["getDocument"]>, width: number) {
    const pdf = await task.promise;
    if (pdf.numPages !== 1) throw new Error("Not a single page");
    const page = await pdf.getPage(1), size = page.getViewport({ scale: 1 });
    const scale = Math.min(width * (window.devicePixelRatio || 1) / size.width, Math.sqrt(MAX_PIXELS / (size.width * size.height)));
    const viewport = page.getViewport({ scale }), canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(viewport.width)); canvas.height = Math.max(1, Math.floor(viewport.height));
    try {
      const drawing = page.render({ canvas, viewport });
      drawing.onContinue = (go: () => void) => { alive?.(); go(); };
      await drawing.promise;
      if (lost) throw new Error(lost);
      const colour = onlyColour(canvas);
      // Paper is white. A canvas the browser has dropped reads as one other colour.
      if (colour !== null && colour !== 0xffffffff) throw new Error("The picture is gone");
      // An empty page is fine, unless there are words on it.
      if (colour !== null && (await page.getTextContent()).items.some(item => "str" in item && item.str.trim())) throw new Error("A page with text came out empty");
      return canvas;
    } catch (error) { release(canvas); throw error; }
  }

  return {
    async draw(file, width) {
      lost = "";
      const task = pdfjs.getDocument({
        data: file.slice(), worker, isEvalSupported: false, enableXfa: false, verbosity: pdfjs.VerbosityLevel.ERRORS,
        // One decoder in every browser: the one that tells us when a picture is cut short.
        isImageDecoderSupported: false,
        cMapUrl: `${files}cmaps/`, cMapPacked: true, standardFontDataUrl: `${files}standard_fonts/`, wasmUrl: `${files}wasm/`, iccUrl: `${files}iccs/`,
      });
      const painted = paint(task, width);
      painted.catch(() => {});
      try { return await Promise.race([stopped, painted]); }
      finally { void task.destroy().catch(() => {}); }
    },
    close,
  };
}

/** One small page with a line on it. */
const SAMPLE = `%PDF-1.4
1 0 obj<</Type/Catalog/Pages 2 0 R>>endobj
2 0 obj<</Type/Pages/Kids[3 0 R]/Count 1>>endobj
3 0 obj<</Type/Page/Parent 2 0 R/MediaBox[0 0 20 20]/Contents 4 0 R/Resources<<>>>>endobj
4 0 obj<</Length 19>>stream
2 2 m 18 18 l 2 w S
endstream endobj
trailer<</Root 1 0 R>>
`;

/** After a failure: is it this browser, which cannot run pdf.js at all? We find out by trying, never by the browser's name.
 * True only when every file is on our server and a known page still cannot be drawn. A lost connection or a damaged contract is false,
 * and so is no answer in time: `signal` ends with the minute that the person has been waiting already. */
export async function browserCannotDraw(signal: AbortSignal): Promise<boolean> {
  const draws = async () => {
    let drawer: PageDrawer | undefined;
    try {
      drawer = await openPageDrawer("reload", signal);
      release(await drawer.draw(new TextEncoder().encode(SAMPLE), 20));
      return true;
    } catch { return false; }
    finally { drawer?.close(); }
  };
  const reachable = () => Promise.all([LIBRARY, WORKER].map(address => fetchFile(address, "javascript", signal)));
  try {
    // Twice, with a look at the server after each: one lost connection is not the browser.
    for (let i = 0; i < 2; i++) { if (await draws()) return false; await reachable(); }
    return !signal.aborted;
  } catch { return false; }
}

/** The colour of every pixel when they are all the same, else null. */
function onlyColour(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("No canvas");
  const pixels = new Uint32Array(context.getImageData(0, 0, canvas.width, canvas.height).data.buffer);
  return pixels.every(pixel => pixel === pixels[0]) ? pixels[0] : null;
}
