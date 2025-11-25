## OCR Book Studio

Convert scanned PDF books (up to roughly 1,000 pages) into Kindle-ready Markdown or optional AZW3 output. Each page is rendered to an image, OCR’d through DeepInfra’s OpenAI-compatible API, lightly cleaned, and merged into a single manuscript with optional page break markers.

## Features

- Upload any scanned PDF via a drag-and-drop UI.
- Leverages DeepInfra’s `allenai/olmOCR-2-7B-1025` model for high-fidelity layout retention.
- Track progress, per-page logs, and download Markdown or AZW3 (if Calibre is available).
- In-memory job store with resumable artifacts in `/tmp/ocr-jobs/<jobId>`.

## Requirements

- Node.js 18+
- Poppler’s `pdftoppm` binary available on `PATH` (for PDF → PNG conversion).
- DeepInfra (or other OpenAI-compatible) credentials.
- Optional: Calibre’s `ebook-convert` on `PATH` to enable AZW3 output.
- Python 3.10+ with the [`olmocr`](https://github.com/allenai/olmocr) package installed (`pip install olmocr`).

## Environment Variables

Create a `.env.local` file in the project root with:

```bash
DEEPINFRA_API_KEY="your-deepinfra-key"
DEEPINFRA_BASE_URL="https://api.deepinfra.com/v1/openai"
# olmOCR pipeline tuning (all optional)
OLMOCR_PYTHON_BIN="python3"               # Override the python executable if needed
OLMOCR_MODEL="allenai/olmOCR-2-7B-1025"   # Remote model id to request via DeepInfra
OLMOCR_TARGET_LONGEST_IMAGE_DIM="1600"    # Max dimension for page renders (in px)
OLMOCR_PAGES_PER_GROUP="8"                # Work item size passed to olmocr.pipeline
# Optional flags
GENERATE_AZW3="true"     # Default false; forces AZW3 even if UI unchecked
# Legacy: GENERATE_EPUB is still respected if present
JOBS_ROOT="/tmp/ocr-jobs" # Override default job directory if needed
```

## Installation & Scripts

```bash
npm install
npm run dev          # Starts Next.js in development mode
npm run lint:all     # Validates code style and types
```

Open `http://localhost:3000` and start a new OCR job. While a job is running, the UI disables controls, shows page-by-page progress, and reveals download buttons once finished.

## Implementation Notes

- Jobs are stored in memory; restarting the server clears the queue. Artifacts remain on disk under the job directory for manual recovery.
- Markdown cleanup is intentionally light; adjust `lib/cleanup.ts` to add custom rules.
- The OCR client targets the standard `/chat/completions` endpoint with base64-encoded PNG images. Retries handle intermittent API errors.
- AZW3 generation is skipped automatically if `ebook-convert` is missing or exits with an error.

## Troubleshooting

- “pdftoppm not found”: install Poppler (e.g., `brew install poppler` on macOS).
- “ebook-convert not found”: install Calibre (`brew install --cask calibre`) or set `GENERATE_AZW3=false`.
- Large PDFs may take significant time; monitor the activity log for progress and error details.
