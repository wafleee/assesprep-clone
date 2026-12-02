# Assessment Studio: version history

Every version of the site from the first prototype to today, oldest first, one folder each. This folder is an archive only. **Netlify does not read it**: the live site is built only from `assessment_studio_netlify/` (Netlify's Base directory). Nothing in here changes the website.

To open an old version, download its folder and open `public/index.html` (or `index.html` for v01 and v02) in a browser. The AI parts need the Netlify function and an API key, so they won't work from a plain file.

| Folder | Date | Where it came from | What changed, in plain words |
| --- | --- | --- | --- |
| `assessment_studio_v01_2026-09-23_first_prototype` | 23 Sep | Rebuilt from the first ChatGPT chat | The first try: an AssessPrep-style page with a calculator, an equation editor, symbols, subject and criterion menus, and document upload. |
| `assessment_studio_v02_2026-09-23_home_page_timer_admin` | 23 Sep | Rebuilt from the first ChatGPT chat | Added a home page where you set up the test before starting, a timer that saves and stops the test, a "Check with AI" button and an admin panel. Ran on your own computer. |
| `assessment_studio_v03_2026-09-23_first_netlify_version` | 23 Sep | GitHub `55c3f92` | First version put online with Netlify. The AI key moved to Netlify's secret settings. Uploaded one folder too deep, which broke the first deploys. |
| `assessment_studio_v04_2026-09-23_grade_selector` | 23 Sep | GitHub `66310a0` | Added a Grade 9 to 12 choice, so questions match the student's year. |
| `assessment_studio_v05_2026-09-23_topic_locked` | 23 Sep | GitHub `a66d599` | The AI now has to stay on the exact topic typed in, instead of drifting to related topics. Folder nesting fixed. |
| `assessment_studio_v06_2026-09-23_busy_retry` | 23 Sep | GitHub `2c8ddb0` | When Gemini said "too busy", the site now tries again by itself and shows a friendly message instead of a scary error. |
| `assessment_studio_v07_2026-09-23_model_fallback` | 23 Sep | GitHub `cba9d19` | When one Gemini model runs out of free uses, the site switches to another model. |
| `assessment_studio_v08_2026-09-23_fallback_from_variables` | 23 Sep | GitHub `2b3d9da` | The list of backup models is now set only in Netlify's settings, so models can be added without changing code. |
| `assessment_studio_v09_2026-09-25_fallback_fix` | 25 Sep | GitHub `e63e237` | Probably the fix for test generation breaking after the model-switching update (it was uploaded right after that problem was reported). |
| `assessment_studio_v10_2026-09-25_adsense` | 25 Sep | GitHub `3d7be9b` | Google AdSense code added to the page. |
| `assessment_studio_v11_2026-09-25_subjects_and_calculator` | 25 Sep | GitHub `404177e` | English removed (Language & Literature kept). Scientific calculator rebuilt with roots, powers and pi. "Made by Arham Jain" added at the bottom. AdSense code missing in this upload. |
| `assessment_studio_v12_2026-09-27_adsense_restored` | 27 Sep | GitHub `121f460` | AdSense code put back. |
| `assessment_studio_v13_2026-10-07_language_acquisition` | 7 Oct | GitHub `3546177` | New subjects Hindi, Spanish and French, with Listening, Reading, Speaking and Writing criteria. AdSense code gone again. |
| `assessment_studio_v14_2026-10-14_criterion_calculator_fix` | 14 Oct | GitHub `0cce0d4` | Fixes to the criterion menu and the calculator. |
| `assessment_studio_v15_2026-10-17_tables_json_mixed_fixed` | 17 Oct | ZIP uploaded to Claude (never on GitHub) | First attempt to fix tables showing as symbols and Mixed tests failing. Never went live. |
| `assessment_studio_v16_2026-11-02_redesign_first_upload` | 2 Nov | GitHub `4380006` | Start of a new, cleaner design with a rewritten backend. |
| `assessment_studio_v17_2026-11-02_redesign_second_upload` | 2 Nov | GitHub `568fa2f` | Same-day follow-up to the redesign. |
| `assessment_studio_v18_2026-11-04_version_2.0` | 4 Nov | GitHub `542e74f` | Version 2.0: the finished redesign with buttons instead of dropdowns, a new equation editor and properly drawn maths. No admin panel. |
| `assessment_studio_v19_2026-12-01_nvidia_nim_other_session` | 1 Dec | GitHub `8c29e72` | A version from another Claude session that added NVIDIA's free AI. Live for about an hour, then replaced by v20. |
| `assessment_studio_v20_2026-12-01_version_2.1` | 1 Dec | GitHub `9f039ba` | Version 2.1: NVIDIA AI added with Gemini as backup; it waits and retries when busy; tables and maths show properly; daily limit per student; automatic tests. |
| `assessment_studio_v21_2026-12-01_version_2.2_ins` | 1 Dec | GitHub `825c5f5` | Version 2.2: new subject Individuals & Societies. |
| `assessment_studio_v22_2026-12-01_version_2.3_multiple_criteria` | 1 Dec | GitHub, this version | Version 2.3: you can pick several criteria at once. The AI shares the questions out between them, each question shows which criterion it tests, and marking uses that criterion. |
| `assessment_studio_v23_2026-12-01_version_2.4_faster_generation` | 1 Dec | GitHub, this version | Version 2.4: tests are written in small parts at the same time, and marking is done in small batches, so no request runs past Netlify's time limit (the "took too long, try again" error with NVIDIA). |
| `assessment_studio_v24_2026-12-01_version_2.4.1_nvidia_speed_fix` | 1 Dec | GitHub, this version | Version 2.4.1: NVIDIA's reasoning models were "thinking" silently for over 23 seconds before answering. The site now asks them to skip that step (3 questions went from timing out to 4.4 seconds on the live site), and a slow model leaves time for the backup. |
| `assessment_studio_v25_2026-12-01_version_2.5_full_toolbar_drawing_graph` | 1 Dec | GitHub, this version | Version 2.5: the answer box gets the full AssessPrep toolbar (clear formatting, tables, special characters, undo/redo, align, right-to-left, text size, text and highlight colour), plus a drawing tool with shapes and any colour, and a graph plotter. |
| `assessment_studio_v26_2026-12-01_version_2.6_one_request` | 1 Dec | GitHub, this version | Version 2.6: back to writing the whole test in one request (10 questions in about 10 s), which stops questions repeating. Writing in parts is now only a safety net if that request runs out of time; it plans distinct points across the whole topic first. Includes the planning fixes from 2.5.1 and 2.5.2. |
| `assessment_studio_v27_2026-12-02_version_2.7_assessprep_calculator_and_editor` | 2 Dec | GitHub, this version | Version 2.7: the calculator now looks and works like the one in AssessPrep (lines with answers, main/abc/func keypads, RAD/DEG, variables, ans, fractions, settings), and the equation editor is laid out like MathType with nine icon tabs. |
| `assessment_studio_v28_2026-12-02_version_2.8_accounts_my_tests` | 2 Dec | GitHub, this version | Version 2.8: optional sign-in with Google or an emailed code. Signed-in students get My tests (subject › grade › unit folders), a "what to improve" note after every test, one-click practice tests on weak areas, and optional weekly practice emails. Guests use the site exactly as before. |
| `assessment_studio_v29_2026-12-02_version_2.9_dark_mode_scroll_image_marking` | 2 Dec | GitHub, this version | Version 2.9: Settings menu in the exam (dark mode, text size, layout), all questions on one scrolling page like AssessPrep, and the AI marker now looks at drawings and graphs instead of seeing "[Drawing]". |
| `assessment_studio_v30_2026-12-02_version_2.9.1_auto_session_secret` | 2 Dec | GitHub, this version | Version 2.9.1: SESSION_SECRET is no longer needed; the site makes and keeps its own. Sign-in now needs only GOOGLE_CLIENT_ID (or the email settings). |
| `assessment_studio_v31_2026-12-02_version_2.9.2_privacy_policy` | 2 Dec | GitHub, this version | Version 2.9.2: privacy policy page (/privacy.html) for Google's consent screen, linked from the footer and the sign-in box; 120×120 logo and site icon. Same as the live site today. |

## Notes on accuracy

- **v01 and v02** were rebuilt from the complete files that ChatGPT wrote out in the chat. ChatGPT may have made small fixes before zipping, so they can differ slightly from the ZIPs you downloaded then.
- **Other ChatGPT ZIPs** cannot be recovered. ChatGPT made them by editing files inside its own private sandbox, and the share links don't contain the files. Versions you uploaded to GitHub are included above; these ZIPs never were: `assessment_studio_v2_fixed`, `assessment_studio_v2_generation_fixed`, `assessment_studio_offline`, `assessment_studio_ai_fixed`, `assessment_studio_gemini_fixed`, `assessment_studio_gemini_fixed2`, `assessment_studio_gemini_math_fixed`, `assessment_studio_gemini_tools_fixed`, `assessment_studio_global_admin_fixed`. If you still have any of them on your computer, upload them and they can be added here.
- The ZIP name behind each GitHub upload isn't recorded anywhere, so the folders are named by what changed.
