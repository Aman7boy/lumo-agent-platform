# OCR Real Document Test Results

Date: 2026-12-14
Engine: tesseract.js 7.0.0, models `eng`, `amh`, `tir`
Host: Linux x64, Node v24.22.1
Command: `npx tsx tests/ocr-tesseract.test.ts`
Raw data: `/tmp/lumo-ocr/results.json`, rendered files in `/tmp/lumo-ocr/`

## 1. Test documents

The documents are printed pages rendered with real fonts, not photographed paper:

- Noto Sans Ethiopic for Ethiopic script,
- Noto Sans for Latin script, digits and punctuation,
- rendered at 46–64 px type, white background, black text.

This is an important limit. A synthetic render has no scanner noise, no perspective, no paper texture and no compression artefacts unless the test adds them. The numbers below are an **upper bound** for printed text. They are not a claim about photographed receipts.

Texts used:

- English: invoice with customer, invoice number, date, subtotal, tax, total.
- Amharic: receipt with name, date, total and tax in Birr.
- Tigrinya: receipt with name, date, total and tax in Birr.
- Mixed: Amharic and English on the same lines.

Character accuracy = 1 − (character edit distance ÷ expected characters), after whitespace normalisation. Engine confidence is the mean of Tesseract's per-page confidence, 0–1.

## 2. Results

| Case | Input | Languages | Pages | Char accuracy | Engine confidence | Time |
| --- | --- | --- | --- | --- | --- | --- |
| Clear English | 1600×746 PNG, 87 kB | eng | 1 | 100.0% | 95% | 623 ms |
| Clear Amharic | 1600×618 PNG, 52 kB | amh | 1 | 100.0% | 94% | 369 ms |
| Clear Tigrinya | 1600×618 PNG, 51 kB | tir | 1 | 97.6% | 90% | 359 ms |
| Low-resolution Amharic | 640 px wide, JPEG q45, 8.7 kB | amh | 1 | 100.0% | 95% | 374 ms |
| Noisy skewed Amharic | 1100 px, JPEG q70, ±20 noise, 1.5° skew | amh | 1 | 100.0% | 87% | 538 ms |
| Rotated English 90° | 1600×746 rotated, 34 kB | eng | 1 | 5.4% | 42% | 734 ms |
| Mixed Amharic + English | 1600×424 PNG | amh+eng | 1 | 100.0% | 94% | 529 ms |
| Empty (blank) page | 1600×400 white PNG | eng | 1 | no text returned | 0% | 350 ms |
| Large A4 at 300 DPI, Amharic | 2480×2312 PNG, 224 kB | amh | 1 | 97.6% | 89% | 1,131 ms |
| Multi-page PDF | 2 pages, 127 kB | amh+eng | 2 | 99.4% | 94% | 2,092 ms |
| Unsupported language | Afaan Oromoo image | orm | 0 | refused | — | 1 ms |

## 3. What the engine actually returned

Clear English, verbatim:

```
LUMO INVOICE 2026
Customer: Abebe Bekele
Invoice No: INV-2026-0042
Date: 14 December 2026
Subtotal: 10,800.00 ETB
Tax: 1,650.00 ETB
Total: 12,450.00 ETB
Thank you for your business
```

Clear Amharic, verbatim (line breaks differ from the input, characters match):

```
የኢንቨስትመንት ደረሰኝ
ስም፡ አበበ በቀለ
ቀን፡ 14 ታህሳስ 2026
ጠቅላላ ዋጋ፡ 12,450 ብር
ታክስ፡ 1,650 ብር
አመሰግናለሁ
```

Clear Tigrinya, verbatim, with the two errors marked:

```
ናይ ግዚ ደረሰን        <- expected: ናይ ግዢ ደረሰኝ (2 characters wrong)
ስም፡ ተስፋይ ገብረ
መዓልቲ፡ 14 ታሕሳስ 2026
ጠቅላላ ዋጋ፡ 12,450 ብር
ታክስ፡ 1,650 ብር
ኣመስግነካ
```

The rest of the Tigrinya page was exact. The two errors are the same shape: a
labialised `ዢ` read as plain `ዚ`, and the palatalised `ኝ` read as `ን`.

Large A4 Amharic, repeated three times; the only error is the year, each time:

```
ቀን፡ 14 ታህሳስ ኃዐ26     <- expected: 2026
```

Multi-page PDF, page 1 Amharic and page 2 English. Page numbers were preserved; page 1 had the same year error (`2ዐ26`), page 2 was exact.

Rotated English at 90°, verbatim (this is a failure, shown as returned):

```
A
of Ec
9 Ye
—
Noa a
re re
orm
```

Blank page: no text returned, one warning "OCR returned no text for this image". The document is marked failed with `EXTRACTION_FAILED`, not marked ready with empty text.

Afaan Oromoo: refused with `Tesseract has no traineddata for: orm`. No text was produced.

## 4. What this proves and what it does not

Proved:

- The engine really reads Amharic and Tigrinya glyphs, not Latin approximations.
- Amharic and Tigrinya models are separate; the Tigrinya model is measurably weaker.
- Multi-language passes read mixed pages without losing the Ethiopic script.
- Scanned multi-page PDFs keep page boundaries and per-page text.
- Low-resolution images are rescued by the existing upscaling step.
- The unsupported-language path fails loudly.

Not proved:

- Real photographed receipts, phone photos, thermal paper or faxes. Synthetic noise is not a substitute.
- Handwritten Amharic or Tigrinya.
- Other Ethiopic typefaces (Nyala, Abyssinica SIL, Ebrima) and real press print.
- Multi-column layouts, stamps, tables with ruled lines, or forms with handwriting.
- Afaan Oromoo OCR. No model exists.
- Page orientation correction. The 90° case fails and no deskew is applied.

Highest-value next step: collect 20–30 real Ethiopian receipts and IDs, photograph them with two phone models at normal distance, and score them with the same script. Expect much lower numbers than the table above, especially for digits and Tigrinya.
