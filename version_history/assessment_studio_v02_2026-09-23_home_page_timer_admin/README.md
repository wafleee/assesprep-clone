# Assessment Studio

A standalone AssessPrep-inspired assessment environment with a two-stage flow:

**Home → configure → Start Test → timed test runner → submitted review → Check with AI**

## Included
- Home page with prompt/question box
- Subject dropdown: LNL, MATHS, ENGLISH, PHYSICS, CHEMISTRY, BIOLOGY, DESIGN
- IB MYP-style criterion selection with descriptions
- Question type selection and MCQ permission toggle
- Question count, difficulty and time selection
- PDF, DOCX, TXT, MD, CSV and JSON upload for AI context
- AssessPrep-inspired test-taking layout with question navigation
- Autosave of the active attempt in browser local storage
- Automatic save + submission when time reaches zero
- Simplified calculator with Basic + optional Scientific modes
- Math equation editor + symbol palette
- Post-test AI review button
- Admin panel for global server-side AI model, endpoint and API key
- Demo/local fallback when no AI API key is configured

## Run

1. Install Node.js 18+.
2. Open a terminal in this folder.
3. Run:

```bash
npm start
```

4. Open `http://127.0.0.1:8000`.

## Global AI setup

The admin panel is protected by the server password. The default development password is `admin`.

For deployment, set a real password first:

```bash
ADMIN_PASSWORD="your-strong-password" npm start
```

Then open **Admin** and set:
- API endpoint
- model
- API key
- live AI enabled/disabled

The API key is stored in `data/config.json` on the server, so students do not enter or receive the global key in their browser.

For production, put the app behind HTTPS and use a real authentication system rather than the simple development admin-password mechanism.
