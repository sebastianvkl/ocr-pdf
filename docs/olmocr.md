# olmOCR Backend Setup

These steps provision the Python environment that powers the `olmocr.pipeline`
command invoked by the Next.js backend.

## 1. Install Python dependencies

1. Verify Python 3.10 or newer is available:
   ```bash
   python3 --version
   ```
2. Create a dedicated virtual environment (recommended):
   ```bash
   python3 -m venv .venv
   source .venv/bin/activate
   ```
3. Upgrade `pip` and install the toolkit:
   ```bash
   pip install --upgrade pip
   pip install olmocr
   ```

The CLI becomes available as `python -m olmocr.pipeline`. Keep the virtual
environment activated when running the app in development.

## 2. Environment variables

Add the following keys to `.env.local` (see `README.md` for the full example):

- `DEEPINFRA_API_KEY`: Required. Passed to the pipeline as `--api_key`.
- `DEEPINFRA_BASE_URL`: Required. Used for both the Node client and the Python pipeline `--server` flag.
- `OLMOCR_PYTHON_BIN`: Optional override for the Python executable (defaults to `python3`).
- `OLMOCR_MODEL`: Optional. Defaults to `allenai/olmOCR-2-7B-1025`.
- `OLMOCR_TARGET_LONGEST_IMAGE_DIM`: Optional. Integer pixels for rendered page images (default `1600`).
- `OLMOCR_PAGES_PER_GROUP`: Optional. Integer controlling `--pages_per_group` batches (default `8`).

## 3. Sanity check

With the environment variables set, run:

```bash
python -m olmocr.pipeline --help
```

If the command prints usage information, the installation is ready for the Node
integration layer to invoke.

