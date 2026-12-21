# Ethiopian OCR Language Support

Date: 2026-12-14
Engine: tesseract.js 7.0.0 (Tesseract LSTM models, WebAssembly)
Model directory: `server/assets/tessdata` (overridable with `TESSDATA_DIR`)

## 1. Installed models

| Language | Code | File | Size | SHA-256 (full) | Status |
| --- | --- | --- | --- | --- | --- |
| English | `eng` | `eng.traineddata` | 4,113,088 B | `7d4322bd2a7749724879683fc3912cb542f19906c83bcc1a52132556427170b2` | Installed, used for OCR |
| Amharic | `amh` | `amh.traineddata` | 5,470,094 B | `3ec3311833a108e07d58a1152b00c0cf1848752e4f85769d46e8ca2b718a2ccc` | Installed, used for OCR |
| Tigrinya | `tir` | `tir.traineddata` | 378,822 B | `73d7430c22a062b061f603a2c1d70c4ea4aa092f7a932a97921926e15b4fdb3d` | Installed, used for OCR |
| Afaan Oromoo | `orm` | none | — | — | **No model. Not used for OCR. Detection only.** |

The availability flag shown in the API and the console comes from `languageCatalogue()` in `server/services/ocr/engine.ts`. It stats the file and hashes it. A language without a readable, non-empty file is never marked available.

Provenance of the three files is not recorded in the repository history. They were already vendored. The hashes above let an operator confirm the exact files in use. Treat them as unverified builds until they are compared with a known `tessdata` or `tessdata_best` release.

## 2. Afaan Oromoo: the claim is corrected

What the previous audit found: `orm.traineddata` was missing while Afaan Oromoo was advertised.

What was checked on 2026-12-14:

| Check | Result |
| --- | --- |
| `https://github.com/tesseract-ocr/tessdata/raw/main/orm.traineddata` | HTTP 404 |
| `https://github.com/tesseract-ocr/tessdata_best/raw/main/orm.traineddata` | HTTP 404 |
| Same check for `amh`, `tir`, `eng` in both repositories | HTTP 200 |

Conclusion: Tesseract does not publish an official Oromo model. Afaan Oromoo must not be advertised as a native Tesseract OCR language.

What the product now does:

- `OCR_LANGUAGES` still contains `orm` because the language detector recognises Oromo words in Latin script.
- The model catalogue marks `orm` as `tesseractModel: false`, `modelFile: null`, `availableForOcr: false`.
- `usableLanguages()` drops `orm` before a scan. An `orm`-only request ends with an explicit `LANGUAGE_UNSUPPORTED` error, never with text.
- Workspace settings default to `eng, amh, tir`.
- The documents page, the Telegram OCR menu and the language pickers offer only installed models. The documents filter still lists "Afaan Oromoo (detected only, no OCR model)" so existing detected documents can be filtered.
- The Telegram menu rejects `ocr:lang:orm` with "No OCR model is installed for orm".
- The admin page states the reason in plain text.

Allowed statement: "Oromo text written in Latin letters can be read by the English model, but Lumo does not validate Oromo OCR."
Forbidden statement: "Afaan Oromoo OCR is supported."

To enable it later, an operator must add a real `orm.traineddata` to the tessdata directory, add `orm` to the catalogue with a tested format, measure accuracy, and only then change the claim.

## 3. Ethiopic script: what recognition can and cannot do

The models read printed Ethiopic script (Unicode U+1200–U+137F, plus the extended blocks). Findings from this task:

- **Shared script.** Amharic and Tigrinya use the same script and many of the same characters. Script detection is reliable; language detection inside Ethiopic is a word-list heuristic with a confidence value. It can always be overridden per document.
- **Punctuation.** The Ethiopic word space `፡` and full stop `።` are often read as a colon or dropped. Both appear as separators in the extracted text.
- **Digits.** Latin digits inside Amharic text are sometimes read as Ethiopic syllables. Example from the test: `ቀን፡ 14 ታህሳስ 2026` came back as `ቀን፡ 14 ታህሳስ ኃዐ26`. Numbers in Amharic documents need review.
- **Tigrinya model size.** `tir.traineddata` is 379 kB against 5.47 MB for Amharic. It has much less training data. In testing it produced two character errors in one heading (`ግዢ` → `ግዚ`, `ደረሰኝ` → `ደረሰን`) where Amharic was exact.
- **Font dependence.** Results depend on the typeface. Testing used Noto Sans Ethiopic. Nyala, Abyssinica SIL, Ebrima and hand-set print will differ; no accuracy table exists for them.
- **Handwriting.** Not supported. The models are trained on printed text.
- **Transliteration.** Lumo never transliterates or translates OCR output. Text stays in its original script.
- **Mixed documents.** A single pass with `amh+tir+eng` reads both scripts on the same page. On a mixed Amharic/English page the test scored 100% character accuracy.

## 4. Configuration

| Setting | Where | Effect |
| --- | --- | --- |
| `TESSDATA_DIR` | environment | Directory that holds `*.traineddata`. Defaults to `server/assets/tessdata` in the repo, `dist/server/assets/tessdata` in a build. |
| `TESSERACT_CACHE_DIR` | environment | Cache directory for the tesseract.js worker. Defaults to `.cache/tessdata`. |
| `OCR_TIMEOUT_MS` | environment | Hard timeout per scan. Default 120,000 ms. |
| `OCR_PDF_RENDER_SCALE` | environment | PDF render scale, 1–4. Default 2 (about 144 DPI). |
| `languages` | workspace OCR settings | Languages offered for OCR. Filtered against installed models at run time. |
| `defaultLanguage` | workspace OCR settings | Fallback when detection is ambiguous. `orm` is refused. |
| `visionLanguages` | workspace OCR settings | Languages an AI vision model is trusted with. Separate from Tesseract. |
| `OCR_HTTP_LANGUAGES` | environment | Languages the external HTTP OCR endpoint declares. |

Adding a model is a file operation plus a restart:

```bash
cp amh.traineddata "$TESSDATA_DIR"/
# restart the Node process, then check GET /admin/ocr
```

No code change is needed for `eng`, `amh` or `tir`. A new language code needs an entry in `LANGUAGE_LABELS`, `MODELS` in `engine.ts`, `OCR_LANGUAGES` in `types.ts`, and the tool schemas.

## 5. Evidence in the test suite

`tests/ocr.test.ts` proves, against the real engine and vendored models:

- only installed traineddata is claimed (`eng,amh,tir`),
- `orm` is not in the installed list,
- the catalogue reports `orm` as not available and detection-only,
- an `orm` request falls back to a real model when another language is present, and fails when it is alone,
- capabilities never advertise Oromo as available.

`tests/ocr-tesseract.test.ts` measures real recognition for Amharic, Tigrinya and English. See `OCR_REAL_DOCUMENT_TEST_RESULTS.md`.
