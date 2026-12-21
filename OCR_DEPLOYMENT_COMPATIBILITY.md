# OCR Deployment Compatibility

Date: 2026-12-14
Engine: tesseract.js 7.0.0 (WebAssembly) + `@napi-rs/canvas` for image work and PDF page rendering.

## 1. Summary

| Target | Engine | PDF pages | Verdict |
| --- | --- | --- | --- |
| Linux x64, Node 22+ | Works (tested on Node 24.22.1, Linux x64) | Works, tested | **COMPATIBLE** |
| Windows development | Expected to work (pure WebAssembly, no system binary) | Expected to work (`@napi-rs/canvas` has a Windows binary) | **UNVERIFIED**: no Windows host available |
| Docker image | Works if the image ships `dist/server/assets/tessdata`; the build already copies it | Works; `@napi-rs/canvas` has a musl build in the lockfile (`@napi-rs/canvas-linux-x64-musl`) | **EXPECTED COMPATIBLE**: image not built here (no Docker daemon) |
| Hostinger shared Node.js app | Works as WebAssembly; no system package needed | Works only while the app is awake and within CPU/memory limits | **PARTIAL**: see section 4 |
| Hostinger Linux VPS | Same as Linux | Same as Linux | **COMPATIBLE** |

Native Tesseract (`tesseract-ocr` binary plus system tessdata) is **not** used, so none of these targets needs `apt install` or a root shell.

## 2. What the engine needs at run time

- Node.js 20.12 or newer (the repository requires 22 on Hostinger).
- The `tesseract.js` package and its worker, from `node_modules` (`npm ci` provides them).
- The traineddata files. Default lookup order:
  1. `TESSDATA_DIR` if set,
  2. `<cwd>/server/assets/tessdata`,
  3. `<server>/assets/tessdata` relative to the compiled file, which is `dist/server/assets/tessdata` in a build.
- Write access for the worker cache (`TESSERACT_CACHE_DIR`, default `<cwd>/.cache/tessdata`). If the directory is not writable, recognition still runs but the worker is re-initialised each time.
- For images and PDFs: `@napi-rs/canvas`. It is a platform binary resolved by `npm ci` for the target platform.

Measured size of the models: `eng` 4.1 MB, `amh` 5.5 MB, `tir` 0.38 MB, about 9.96 MB in total.

## 3. Local Linux (verified here)

- `npx tsx tests/ocr.test.ts` — 128 checks pass, including real OCR of `tests/fixtures/ocr-invoice.png` and a two-page scanned PDF.
- `npx tsx tests/ocr-tesseract.test.ts` — 10 recognition cases pass or fail as recorded in `OCR_REAL_DOCUMENT_TEST_RESULTS.md`.
- `npm run build` — pass. The build copies `server/assets/tessdata` to `dist/server/assets/tessdata` (script `scripts/copy-migrations.mjs`).
- `npm run package:hostinger` — pass. The archive is 5.4 MB and contains `dist/server/assets/tessdata/amh.traineddata`, `eng.traineddata` and `tir.traineddata`.

## 4. Hostinger shared hosting

What works:

- No arbitrary system package is needed. The engine is JavaScript and WebAssembly delivered by `npm ci --omit=dev`.
- The traineddata files ship inside `dist`, so a subdirectory install at `domains/agents.creovatehq.com/app` has the models without extra upload steps.
- The existing job queue stores `ocr.process` jobs in PostgreSQL (Neon), so a scan that does not finish can be retried after the process restarts.

What is a real limit:

- The worker runs in the application process. Hostinger pauses idle Node.js apps. A pause in the middle of a long PDF scan ends that scan; the job retries when the app wakes, up to `max_attempts` (3).
- CPU is shared. A 2-page A4 PDF took about 2.1 s here; expect longer on shared CPU. The default timeout is 120 s (`OCR_TIMEOUT_MS`); raise it only if Hostinger allows longer requests.
- Memory: one worker plus one model is roughly 100–200 MB in this test environment (not measured precisely). A 5.5 MB Amharic model plus a 2480×2312 page image is the heaviest case tested.
- The process handles one scan at a time (`concurrency: 1`). Parallel uploads queue in PostgreSQL and are processed in order.
- The Hostinger shared plan must allow the `@napi-rs/canvas` native module. It is installed by npm and needs no system library on glibc; **UNVERIFIED** on the specific shared host, because the app was not deployed in this task.

Recommended for Hostinger:

1. Ship the prebuilt artifact (`artifacts/lumo-hostinger.tar.gz`), run `npm ci --omit=dev`, start `dist/server/index.js`.
2. Set `TESSDATA_DIR` only if the models live outside `dist`.
3. Keep `maxPdfPages` low (10–20) for shared hosting.
4. If scans are interrupted by app sleep, either keep the app warm with the existing cron `GET /health`, or move OCR to an always-on worker host and keep the web app as the queue producer.
5. If CPU limits are hit, set the workspace OCR provider to the external HTTP adapter or AI vision. The self-hosted engine stays the default and the fallback is explicit.

Do not assume Hostinger shared hosting can install `tesseract-ocr`, `poppler-utils` or language packages. This integration does not need them.

## 5. Docker

The current `Dockerfile`:

- build stage: `npm ci`, `npm run build` (which copies tessdata into `dist`),
- runtime stage: `npm ci --omit=dev`, copies `dist` and the manifests,
- command: `npm start` → `node dist/server/index.js`.

No Dockerfile change is required for OCR. The runtime image gets the engine from `node_modules` and the models from `dist`.

Two things to check when the image is next built:

- `@napi-rs/canvas` resolves the musl build on `node:22-alpine` (the lockfile lists it).
- The worker cache directory is writable. `DATA_DIR=/data` is mounted; the default cache under `/app/.cache` is inside the container and writable, but it is lost on restart. Set `TESSERACT_CACHE_DIR=/data/cache/tessdata` to keep it.

This environment had no Docker daemon, so `docker build` was **not run**. The statements above come from reading the Dockerfile and the lockfile.

## 6. Windows development

- `tesseract.js` is WebAssembly and runs on Windows without a system binary.
- `@napi-rs/canvas` ships a Windows binary; the package resolves it during `npm ci`.
- Paths for traineddata use `path.join`, not string concatenation, so the default lookup works with backslashes.
- Fonts: the real-language test downloads Noto fonts into `/tmp`, which is a POSIX path. On Windows, set `OCR_TEST_DIR` to a writable folder, for example `set OCR_TEST_DIR=C:\temp\lumo-ocr`. The production OCR path does not need these fonts; they are only for generating test documents.

**UNVERIFIED**: no Windows machine was available in this task.

## 7. Operating the engine

| Variable | Default | Use |
| --- | --- | --- |
| `TESSDATA_DIR` | `server/assets/tessdata` or `dist/server/assets/tessdata` | Model directory. |
| `TESSERACT_CACHE_DIR` | `.cache/tessdata` | Worker cache. Point at persistent storage in containers. |
| `OCR_TIMEOUT_MS` | 120000 | Hard timeout per scan. |
| `OCR_PDF_RENDER_SCALE` | 2 | PDF render scale, 1–4. Higher is slower and more accurate. |
| `OCR_HTTP_URL` / `OCR_HTTP_KEY` | unset | Optional external OCR adapter. |
| `OCR_HTTP_LANGUAGES` / `OCR_HTTP_FORMATS` | `eng` / `image` | Capabilities the external adapter is allowed to claim. |

Health: `GET /admin/ocr` returns engine availability, model file presence and hashes, worker state, failures and timing. A load balancer or cron should check `GET /health`; it does not load the models.

## 8. Known deployment risks

- The traineddata files are inside the build output. A deployment that copies only `dist/server/*.js` and leaves out `dist/server/assets` breaks OCR with "No traineddata found". The packaging script includes them; a manual upload must too.
- A read-only cache directory adds about 1–2 s per scan for worker start-up.
- App sleep on shared hosting interrupts long scans. The job retries, but the user sees a delayed result.
- Upgrading `tesseract.js` may change worker options. The provider passes `langPath`, `gzip: false`, `cachePath` and `logger`, which are supported in 7.x.
- Model files are large. Keep them out of Git LFS-less workflows and confirm upload size limits per host.
