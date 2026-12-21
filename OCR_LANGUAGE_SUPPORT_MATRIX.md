# OCR Language Support Matrix

Date: 2026-12-14 (accuracy results added; Afaan Oromoo claim corrected)
This matrix records what each engine **actually** supports on this deployment, and what was actually tested. It does not repeat marketing claims.

Measurements below come from `tests/ocr-tesseract.test.ts` on rendered printed pages. See `OCR_REAL_DOCUMENT_TEST_RESULTS.md` for method and limits.

## Installed self-hosted models

`server/assets/tessdata/` contains:

| File | Size | Status |
| --- | --- | --- |
| `eng.traineddata` | 4.1 MB | Present |
| `amh.traineddata` | 5.5 MB | Present |
| `tir.traineddata` | 0.4 MB | Present |
| `orm.traineddata` | — | **Absent** |

The provider only advertises languages whose `.traineddata` file exists. `installedLanguages()` returned `eng,amh,tir` in the test run.

## Matrix

Legend for status: **TESTED**, **INSTALLED, NOT ACCURACY TESTED**, **UNSUPPORTED**, **DEPENDS ON CONFIG**.

| Language | Script | Tesseract (self-hosted) | External HTTP OCR | AI vision OCR | Real test run |
| --- | --- | --- | --- | --- | --- |
| English | Latin | TESTED — invoice fixture, plus 100% character accuracy on a rendered invoice page | DEPENDS ON CONFIG | DEPENDS ON CONFIG | Yes: printed invoice image and scanned PDF |
| Amharic | Ethiopic | TESTED (`amh.traineddata`) — 100% on a clear rendered page, 97.6% at 300 DPI (digits misread) | DEPENDS ON CONFIG | DEPENDS ON CONFIG | Yes: rendered printed pages, not photographed paper |
| Tigrinya | Ethiopic | TESTED (`tir.traineddata`, small model) — 97.6% on a clear rendered page, 2 character errors | DEPENDS ON CONFIG | DEPENDS ON CONFIG | Yes: rendered printed pages, not photographed paper |
| Afaan Oromoo | Latin | **UNSUPPORTED** as a language claim (no `orm.traineddata`); detection only, and the API, UI and Telegram menu now refuse `orm` for OCR | DEPENDS ON CONFIG | DEPENDS ON CONFIG | Yes: the request was refused, as required |
| Mixed English + Amharic | Latin + Ethiopic | TESTED (`amh+eng`) — 100% on a rendered mixed page, 99.4% across a 2-page PDF | DEPENDS ON CONFIG | DEPENDS ON CONFIG | Yes: rendered mixed page and mixed PDF |

## What is verified

1. Tesseract is available and produces real text with a confidence value.
2. English printed text is read correctly on the fixture (`tests/ocr.test.ts`, real engine).
3. Scanned PDFs are rendered and read page by page.
4. A QR code with Ethiopic text keeps its characters exactly (`tests/document-codes.test.ts`). This proves code handling of Ethiopic Unicode, **not** OCR accuracy.
5. Script detection distinguishes Ethiopic, Latin and mixed text.
6. Language detection inside the Ethiopic script is heuristic; when it is not confident it returns `null` and asks the user to choose, instead of guessing.

## What is not verified

- Amharic OCR accuracy on real photographs, phone images and other typefaces.
- Tigrinya OCR accuracy on real photographs and with other typefaces.
- Mixed-language reading order on multi-column pages.
- Afaan Oromoo OCR. No model exists. It is detection-only and is refused for OCR.
- Handwriting in any language.
- Rotated pages: the 90° test scored 5.4% because no rotation correction is applied.

## Recommendations

- Treat Amharic and Tigrinya as **measured on rendered print only** until real photographed samples are measured.
- Before claiming Afaan Oromoo support, add a validated `orm` model, measure it, then update this matrix.
- English text in Afaan Oromoo documents can be read by the `eng` model, but that is not Afaan Oromoo support.
- Never translate during OCR. Translation is a separate AI operation and was not changed here.
