# Xiaohongshu Note & Comment Collector Pro

[简体中文](README.md) | [English](README_EN.md)

A lightweight Tampermonkey userscript for Xiaohongshu (RedNote) web, focused on clean, text-first data collection. It automatically scrolls to load lazy-rendered comments, expands multi-page nested replies with randomized anti-rate-limit delays, and exports both the **full post body** and **all comment threads** into clean Markdown, JSON, or TSV files—ready for personal research, archiving, or downstream LLM analysis.

---

## Key Features

- **Post Body + Full Comment Threads**: Captures post title, author, full body text (preserving emoji `alt` text and line breaks), hashtags, publish time, likes/collects/comment counts, along with every root comment and nested sub-reply.
- **Auto-Scroll + Anti-Risk Multi-Page Expansion**:
  - Automatically detects the active scroll container across desktop two-column (`.note-scroller`) and narrow single-column (`#noteContainer`) layouts.
  - Supports multi-page sub-reply expansion on the same DOM button (`展开 N 条回复` → `展开更多回复`), while strictly skipping collapse (`收起`) buttons.
  - Configurable randomized delay range and click cap, with instant `Esc` / button interruption via `AbortController`.
- **Multi-Format Direct Export**:
  - **Markdown (`.md`)**: Clean hierarchy with metadata block, post body, hashtags, and indented sub-replies.
  - **JSON (`.json`)**: Clean UTF-8 (no BOM) structured dataset for Python/JS pipelines.
  - **TSV (`.tsv`)**: UTF-8 with BOM for direct opening in Excel.
  - **One-Click Copy MD**: Copy Markdown directly to clipboard; downloaded filenames append the last 6 characters of `noteId` to avoid overwriting duplicate titles.
- **Smart Filtering & Accurate Author Tagging**:
  - Filter exports by minimum likes while optionally **preserving all post-author replies** and parent thread context.
  - Detects the native DOM author badge (`.tag.xhs-tag-author`) rather than matching usernames by string, preventing false positives when commenters share the same display name as the author.
- **SPA-Safe Isolation**: Scopes DOM queries strictly inside the active `#noteContainer` (preventing title leakage from background feed cards) and automatically resets cached state when navigating between notes.
- **Shadow DOM Floating UI**: Isolated styles with dark-mode support, remembered drag position, collapsible badge ball, clear toast summaries, keyboard shortcuts, and one-click DOM selector diagnostics.

---

## Installation

1. Install a userscript manager such as [Tampermonkey](https://www.tampermonkey.net/) in Chrome, Edge, or Firefox.
   - *Note: On modern Chrome/Edge (MV3), enable Developer Mode on the Extensions page and allow user scripts in Tampermonkey's extension details.*
2. Install the script:
   - **Direct install**: Open the raw [`xhs-note-comment-collector-pro.user.js`](https://raw.githubusercontent.com/CallMe1101/xhs-comment-collector/main/xhs-note-comment-collector-pro.user.js) URL and confirm installation in Tampermonkey.
   - **Manual install**: Create a new script in Tampermonkey and paste the full contents of [`xhs-note-comment-collector-pro.user.js`](xhs-note-comment-collector-pro.user.js).

---

## Usage

1. Sign in to Xiaohongshu Web and open any note (works on both standalone `/explore/...` pages and feed/search modal views).
2. Confirm the locked note title, body character count, and engagement stats in the **小红书采集助手 Pro** floating panel.
3. Click **▶ 开始自动采集** to automatically scroll and expand nested replies until complete.
4. Click **⬇ 导出 MD**, **⬇ 导出 JSON**, **⬇ 导出 TSV**, or **📋 复制 MD** to export.

### Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `Alt + R` | Start / Stop auto-collection |
| `Alt + M` | Export Markdown (`.md`) |
| `Alt + J` | Export JSON (`.json`) |
| `Alt + C` | Copy Markdown to clipboard |
| `Alt + S` | Open Settings modal |
| `Esc` | Abort active collection / Close modal |

### Configurable Settings (`⚙`)

- Toggle auto-scroll / toggle nested reply expansion
- Toggle post body inclusion / always keep author replies during like filtering
- Max expand click cap (default: `80`)
- Randomized delay interval (`800 – 2200 ms` by default)
- Scroll step (`680 px`) and bottom idle round threshold (`6`)
- Minimum likes filter (`0` exports everything)

---

## Test Cases & Local Sandbox

A standalone offline test harness mirroring Xiaohongshu's DOM layout is included under [`tests/`](tests/), allowing full verification of lazy scrolling, multi-page sub-reply expansion, filtering, and SPA transitions without requiring a live login session.

### Run the Local Harness

```bash
python tests/serve.py
```

Open `http://127.0.0.1:18765/explore/6a13f4a20000000035023df9` in a browser. The left panel intercepts and previews every exported file in real time.

### Verified Test Suite (8/8 Passed, 0 Console Errors)

| ID | Test Case | Expected Behavior | Result |
| :---: | :--- | :--- | :---: |
| TC-01 | Initial mount & modal title scoping | Shadow DOM mounts cleanly; reads `#noteContainer` title and ignores background feed `.title` cards | PASS |
| TC-02 | Settings modal & persistence | Updated delay/idle parameters save with confirmation toast and persist on reopen | PASS |
| TC-03 | DOM selector self-check | Diagnostics report all required selectors matched and identify `.note-scroller` | PASS |
| TC-04 | Auto-scroll + multi-stage sub-reply expansion | Loads all 3 lazy scroll batches down to `- THE END -`, clicks the same button across `展开 N 条回复` → `展开更多回复`, skips `收起`, captures all `10 roots / 7 subs / 17 total` | PASS |
| TC-05 | Markdown export & duplicate-name author check | Output includes post body, emoji `alt`, hashtags, stats, and all threads; only badge-verified author `momo` gets `` `作者` `` | PASS |
| TC-06 | Min-likes filter + author protection + JSON export | With `minLikes=10` and author protection enabled, filters low-like commenters while retaining 0-like author replies & parent context; outputs valid BOM-free JSON | PASS |
| TC-07 | Collapsible floating ball | Collapses into a count-badged floating ball (`17`) and restores full panel state on click | PASS |
| TC-08 | SPA navigation state reset | Switching via `history.pushState` to Note B stops any active run, resets cache, and exports only Note B's body and comments | PASS |

---

## Disclaimer

- Keep expansion limits and randomized delays conservative, and avoid running parallel tabs at high speed to prevent triggering platform anti-bot checks.
- If page structure changes break a selector, use **自检 DOM 选择器** (DOM Self-Check) in the panel and inspect the console table.
- Intended strictly for personal study, archiving, and research. Please respect the platform's Terms of Service.

## License

[MIT](LICENSE)
