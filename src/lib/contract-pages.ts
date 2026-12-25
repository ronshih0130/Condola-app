/** Draws the pages of a lease contract with pdf.js, so that reading one needs no PDF viewer in the browser.
 * Everything comes from our own server; nothing is imported until somebody opens the reading step. */
type Library = typeof import("pdfjs-dist");

/** The pinned version in package.json. It is part of every address, so files of two versions never meet. */
export const PDFJS_VERSION = "5.4.624";
const FILES = `/vendor/pdfjs-dist/${PDFJS_VERSION}/`;
const WORKER = `/contract-pages-worker-${PDFJS_VERSION}.mjs`;

/** Pixels in one page's canvas, 20 MB of memory. A phone browser drops canvases, without an error, when they use too much together. */
export const MAX_PIXELS = 5_000_000;
/** Seconds without any sign of progress, while the person has the page on screen. A worker the phone has stopped never answers;
 * a slow phone keeps showing progress, however long a page or a contract takes. */
const PATIENCE = 60;

/** What pdf.js says when it leaves out part of a page or draws letters it could not work out, and then carries on.
 * Messages about colours, line widths or a repaired file index are not here: the text is still all there. */
export const LOST_CONTENT = [
  // Pictures: a scanned page is one picture.
  "Unable to decode image", "Unable to decode inline image", "Image dimensions are missing",
  "ignoring the rest of the image data", "reached the end of the image data", "decodeScan - unexpected",
  // Letters.
  "loadFont - ", "ensureStateFont", "is not available", "Font file is empty", "translateFont - fetching", "buildFontPaths - ignoring",
  "ignoring CIDToGIDMap data", "Ran out of space in font private use area", "charToGlyph - invalid", 'Required "glyf" table is not found',
  // The page's own instructions.
  "getOperatorList - ignoring XObject", "getOperatorList - ignoring errors", "getOperatorList - ignoring annotation data",
  "getContentStream - ignoring sub-stream", "handleTilingType - ignoring pattern", "Invalid stream: ", " in flate stream",
  "is not supported.",
];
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

/** `attempt` starts at 0. A browser may remember that a file failed to load; a later attempt asks for a new address. */
export async function openPageDrawer(attempt: number): Promise<PageDrawer> {
  const again = attempt ? `?again=${attempt}` : "";
  const library = await import(/* webpackIgnore: true */ `${FILES}pdf.min.mjs${again}`) as Library;
  const port = new Worker(WORKER + again, { type: "module" });
  let lost = "", quiet = 0, fail: (error: Error) => void = () => {};
  const stopped = new Promise<never>((_, reject) => { fail = reject; });
  stopped.catch(() => {});
  port.addEventListener("error", () => fail(new Error("The PDF worker stopped")));
  port.addEventListener("message", event => {
    quiet = 0;
    const message = (event.data as { contractPage?: string }).contractPage;
    if (message && losesContent(message)) lost ||= message;
  });
  const worker = new library.PDFWorker({ port: port as unknown as null, verbosity: library.VerbosityLevel.INFOS });
  const files = new URL(FILES, location.href).href;

  async function paint(task: ReturnType<Library["getDocument"]>, width: number) {
    const pdf = await task.promise;
    if (pdf.numPages !== 1) throw new Error("Not a single page");
    const page = await pdf.getPage(1), size = page.getViewport({ scale: 1 });
    const scale = Math.min(width * (window.devicePixelRatio || 1) / size.width, Math.sqrt(MAX_PIXELS / (size.width * size.height)));
    const viewport = page.getViewport({ scale }), canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.floor(viewport.width)); canvas.height = Math.max(1, Math.floor(viewport.height));
    try {
      const drawing = page.render({ canvas, viewport });
      drawing.onContinue = (go: () => void) => { quiet = 0; go(); };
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
      const task = library.getDocument({
        data: file.slice(), worker, isEvalSupported: false, enableXfa: false, verbosity: library.VerbosityLevel.ERRORS,
        // One decoder in every browser: the one that tells us when a picture is cut short.
        isImageDecoderSupported: false,
        cMapUrl: `${files}cmaps/`, cMapPacked: true, standardFontDataUrl: `${files}standard_fonts/`, wasmUrl: `${files}wasm/`, iccUrl: `${files}iccs/`,
      });
      quiet = 0;
      const clock = setInterval(() => { if (!document.hidden && ++quiet > PATIENCE) fail(new DOMException("The PDF worker no longer answers", "TimeoutError")); }, 1000);
      const painted = paint(task, width);
      painted.catch(() => {});
      try { return await Promise.race([stopped, painted]); }
      finally { clearInterval(clock); void task.destroy().catch(() => {}); }
    },
    close() { fail(new Error("Closed")); worker.destroy(); port.terminate(); },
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
 * True only when every file is on our server and a known page still cannot be drawn. A lost connection or a damaged contract is false. */
export async function browserCannotDraw(attempt: number): Promise<boolean> {
  const draws = async (again: number) => {
    let drawer: PageDrawer | undefined;
    try {
      drawer = await openPageDrawer(again);
      release(await drawer.draw(new TextEncoder().encode(SAMPLE), 20));
      return true;
    } catch (error) {
      // No answer in time is a phone that is busy or has stopped the worker, not one that cannot do it.
      return (error as Error).name === "TimeoutError";
    } finally { drawer?.close(); }
  };
  const reachable = async () => (await Promise.all([`${FILES}pdf.min.mjs`, `${FILES}pdf.worker.min.mjs`, WORKER].map(async address => {
    const file = await fetch(address, { cache: "no-store" });
    return file.ok && !!file.headers.get("content-type")?.includes("javascript") && (await file.arrayBuffer()).byteLength > 0;
  }))).every(Boolean);
  try {
    // The second try asks for new addresses, between two looks at the server.
    return !(await draws(attempt)) && await reachable() && !(await draws(attempt + 0.5)) && await reachable();
  } catch { return false; }
}

/** The colour of every pixel when they are all the same, else null. */
function onlyColour(canvas: HTMLCanvasElement) {
  const context = canvas.getContext("2d");
  if (!context) throw new Error("No canvas");
  const pixels = new Uint32Array(context.getImageData(0, 0, canvas.width, canvas.height).data.buffer);
  return pixels.every(pixel => pixel === pixels[0]) ? pixels[0] : null;
}
