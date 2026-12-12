# Chess Coach

Static site (no build step, no server). Pulls your games from the chess.com public API and analyses them
in the browser with Stockfish 19 (WebAssembly, single-threaded lite build).

- `index.html`, `app.js` — UI, storage (IndexedDB), sync
- `core.js` — engine wrapper, game analysis, findings (same logic as the Python scripts)
- `data/analysis.jsonl` — analysis of the first 987 games, loaded on first visit
- `vendor/` — chess.js (BSD) and Stockfish (GPLv3, see STOCKFISH-LICENSE-GPL3.txt)

Run locally: `python3 -m http.server` in this folder, then open http://localhost:8000
Deploy: push this folder to a GitHub repo and enable Pages (Settings → Pages → deploy from branch, `/` root).
