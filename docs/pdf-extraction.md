# PDF and scanned-page evidence

`jina_read` and `verify_passages` accept `ocr: true` and an optional `page` integer from 1 through 10000. Page defaults to 1 and requires OCR. OCR returns Markdown for **one page**, rather than the whole document; request other pages explicitly. A PDF response never asserts document completeness. Empty PDF text in `verify_passages` triggers one OCR attempt for page 1.

The adapter uses Jina's documented `X-Respond-With: jina-ocr-v1` and `X-Page` headers, as implemented in the [official read utility](https://github.com/jina-ai/MCP/blob/main/src/utils/read.ts) and described in the [official MCP documentation](https://github.com/jina-ai/MCP#reading-a-scanned-document-or-a-pdf). No page number is taken from source Markdown headings or URL fragments.

`requested_page` records the request. `page_number` and a `#page=N` citation are emitted **only** when the provider's structured page metadata consistently confirms that same page. These remain provider-reported metadata, not independent PDF validation. If metadata is absent, page status is `unverified`; disagreement is `conflicting`. There is no invented page citation on those paths.

Structured rows support HTML tables with bounded row/column spans and multiple header rows, plus Markdown tables with escaped pipes. Each row retains column headers, extraction truncation and available page provenance. These are extracted source data, not validation of numerical values or OCR accuracy. Malformed or oversized tables are bounded to 8 tables, 80 rows and 16 columns.

Semantic passage mode additionally ranks bounded windows spread through the extraction, allowing synonym-only evidence to reach Jina rather than being removed by a lexical prefilter. Semantic relevance is not entailment or factual verification.

Tests: `node --test tests/pdf-extraction.test.mjs tests/jina.test.mjs tests/research-passages.test.mjs`. Live acceptance must separately check a real scanned document and page metadata. If Jina does not supply page confirmation, callers must use the returned unverified scope rather than cite a fabricated page.
