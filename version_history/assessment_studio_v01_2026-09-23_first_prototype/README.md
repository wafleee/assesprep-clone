# Assessment Studio — AssessPrep-style prototype

A single-page, browser-based assessment environment inspired by the documented AssessPrep workflow: section navigation, rich answer editor, scientific calculator, math equation editor, AI question generation, document context, question types, and IB MYP criteria.

## Run

Use a local server so browser module loading and PDF extraction work reliably:

```bash
python -m http.server 8000
```

Then open `http://localhost:8000` and click `index.html` (or open `http://localhost:8000/index.html`).

## AI

The right panel accepts an API key, an OpenAI-compatible chat-completions endpoint, and a model name. With no API key, the app uses a local demo generator so the UI still works.

For a real public deployment, do not expose a shared provider API key in client-side JavaScript. Put the AI request behind your own server/API route.

## Documents

TXT/MD/CSV/JSON and DOCX are extracted in-browser. PDF extraction uses PDF.js from a CDN and works when the page is served from a normal web origin.
