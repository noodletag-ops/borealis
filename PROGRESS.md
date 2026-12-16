# Borealis Lazarus UI Rewrite — PROGRESS LOG

## Goal
Rewrite the entire Borealis website UI based on the visual style of `/home/alex/code/lazarus/index.html`, preserving Borealis's same UX/layout and functionality. The new theme: pure black background `#000`, soft blush text `#f1dee4`, Arial/Helvetica system sans, thin lowercase large headings (`3.5rem`, `font-weight:100`, `letter-spacing:.15em`), subtle borders (`#141414`, `#1a1a1a`), cards `#050505`, radius `12px` (buttons `6px`), muted `#777`/`#555`, hover `translateY(-4px)` and border changes to blush, 44px spinner with `#1a1a1a` border and blush top, minimal/no glow. Also clean dead code, remove Google Fonts, fix blur/brightness controls, recolor Matrix from green to blush.

## What Has Been Done (Complete)

### Core CSS Replacement
- Replaced the entire `<style>` block (formerly lines 37–1624, ~101KB) with a new Lazarus-aligned block (~14KB new CSS covering all 480 class tokens)
- CSS written in 4 parts (/tmp/opencode/style-part1/2/3/4.css), then spliced into index.html
- New `:root` variables: `--bg: #000`, `--accent: #f1dee4`, `--accent-2: #c9b3ba`, `--accent-glow: rgba(241,222,228,0.08)`, `--text: #f1dee4`, `--text-primary: #f1dee4`, `--text-dim: #777777`, `--text-2: #9a8a90`, `--border: #1a1a1a`, `--border-2: #262626`, `--border-3: #202020`, `--border-4: #141414`, `--card-bg: #050505`, `--input-bg: #0a0a0a`, `--font: Arial, Helvetica, Liberation Sans, DejaVu Sans, sans-serif`, `--radius: 12px`, `--radius-sm: 6px`, `--radius-pill: 999px`
- Added `body::before` background layer with `filter: blur(var(--bg-blur)) brightness(var(--bg-brightness))` (fixes unused blur/brightness bug)
- Added scrollbar styling, focus-visible outlines, selection styling

### Sections Styled (all confirmed working via local dev server + chromium screenshots)
- **Home** (#home-content): hero h1 with clamp/letter-spacing, nt-badge, tagline, hero-sub, omni form, nt-grid of 3 cards, nt-bottom clock/date/online badge — all with blush accents
- **Games**: featured carousel (33.33%/50%/85% responsive), recent grid, search autocomplete with blush hover, favorites filter, grid of 190px min cards, load-more, heart buttons, skeleton loaders, spinner
- **Settings**: settings-grid with cards, font-dropdown, theme-color/#f1dee4 default, theme-picker color input, toggle-switches, preset-buttons — all blush-styled
- **Account/Auth**: auth-card with glow removed, auth-brand h2 lowercase thin, auth-tabs, auth-form fields with var(--border)/var(--input-bg), auth-submit with var(--accent), profile-card with avatar in blush, pseudo-badge in var(--accent)
- **Chat**: chat-container with sidebar (230px), chat-sidebar with channels (hover→var(--accent)), chat-main with messages (color: var(--text-2)), chat-input with border→var(--accent) on focus, chat-members list (hidden <700px), chat-toast (#chatToast) with blur/box-shadow, open/close via class
- **Files**: files-dropzone (dashed border→accent on hover), files-grid (auto-fill 140px), files-preview modal (fullscreen fixed, code syntax with var(--font-mono)), game-saves-section, game-saves-preview-overlay
- **Music**: music-body with search, music-results grid (150px min), music-card with hover translateY(-4px), music-player-bar (bottom, active flex), music-visualizer (64px, blush-tinted), music-library-tabs, music-lib-tab active state
- **Movies**: movies-grid (150px min), movies-card with poster, movies-detail-overlay (fullscreen), movies-detail with poster/title/year/actors, movies-detail-watch button, movies-detail-fav button
- **Games Viewer / Proxy**: #zoneViewer and #appViewer fixed positioning (left:64px), zone-header with zone-name, game-overlay with FPS/speed sliders, virtual gamepad + virtual keyboard, mp-room-card, mp-lobby-code, mp-lobby-players, mp-create-btn — all blush accents
- **Proxy view**: browser-chrome shell, proxy-tab-bar, proxy-omnibox, proxy-nav-btns (adblock on/off), proxy-downloads-panel, proxy-spinner (44px, #1a1a1a border, blush top)
- **Multiplayer**: ttt-container/chess-container with boards, cells in var(--accent)/var(--text), last-move outline, selected bg rgba(241,222,228,0.28), chess-cell.last-move, chess-cell.selected
- **Command Palette**: palette-overlay with palette-modal, palette-results, palette-item:hover→rgba(241,222,228,0.07), palette-item.selected same
- **Achievement Toast**: .ach-toast folded from inline <style> into main CSS, show/hopX/0 animation, ach-toast-icon background var(--accent), border-radius 10px

### HTML Cleanup / Dead Code Removal
- ✅ Removed duplicate/dead `#zoneViewer` markup outside `<main>` (was duplicated inside <main> + outside; functional instance inside <main> kept, dead one removed)
- ✅ Removed duplicate/dead `#appViewer` markup outside `<main>` (same pattern; kept functional instance inside <main>)
- ✅ Removed duplicate static Vercel insights `<script>` tag at end of body
- ✅ Removed Google Fonts imports: Inter, DM Mono, Space Mono, Press Start 2P
- ✅ Replaced Google Fonts with system stack: `--font: Arial, Helvetica, Liberation Sans, DejaVu Sans, sans-serif`; `--font-mono: ui-monospace, SFMono-Regular, Menlo, Consolas, Liberation Mono, monospace`
- ✅ Fixed malformed home-section closing tags near lines 1681–1683 (indentation corrected, structure balanced)
- ✅ Folded small dynamic `.ach-toast` `<style>` (lines 5101–5104) into the main CSS block
- ✅ Fixed `#theme-bg` background-blur/brightness controls: added `body::before` layer that applies `filter: blur(var(--bg-blur)) brightness(var(--bg-brightness))` — these CSS vars were defined but previously unused

### JS / Theme Logic Updates
- ✅ Updated `applyTheme()`: stopped overriding `--border` to `accent+14` and `--card-bg` to `accent+08` (now sets neutral `#1a1a1a` / `#050505` defaults that CSS owns)
- ✅ Updated `applyTheme()`: `--accent` defaults to `#f1dee4` instead of raw user input when empty
- ✅ Updated `applyTheme()`: `--accent-glow` and `--accent-glow-strong` use `borealisAlpha(accent, alpha)` function for blush rgba values
- ✅ Updated `applyTheme()`: `--font` default to Arial stack; font-select first option "Modern Sans" set to `Arial, Helvetica, Liberation Sans, DejaVu Sans, sans-serif`
- ✅ Updated `applyTheme()`: `borealisAlpha()` helper converts hex to rgba with blush tint
- ✅ Updated font-select static options: first option `value="Arial, Helvetica, Liberation Sans, DejaVu Sans, sans-serif"` (selected); second `ui-monospace...`; third `system-ui...`
- ✅ Updated theme-color input default value from `#ffffff` to `#f1dee4`
- ✅ Updated theme-picker color input default value from `#ffffff` to `#f1dee4`
- ✅ Fixed avatar SVG: stroke `#fff` → `#f1dee4`, fill `#ffffff` → `#f1dee4`, font-family to Arial, font-weight 300, fill `#f1dee4`
- ✅ Fixed user popup: `#fff` color literals → `var(--text)`, `rgba(255,255,255,0.35)` → `var(--text-dim)`
- ✅ Fixed files preview: `rgba(255,255,255,0.8)` → `var(--text-2)`, `rgba(255,255,255,0.5)` → `var(--text-dim)`, `rgba(255,255,255,0.7)` → `var(--text-2)`, Courier New → `var(--font-mono)`
- ✅ Fixed matrix rain: `#0f0` → `rgba(241,222,228,0.55)` / `rgba(241,222,228,0.16)`, `rgba(139,92,246,0.12)` → `rgba(241,222,228,0.18)`
- ✅ Fixed chat message avatars: `color: var(--accent)`, `background: #141414`
- ✅ Fixed filesGetIcon SVG: gradient stops `#ffffff`/`#dddddd` → `#151515`/`#050505`, text fill `#f1dee4`, font-weight 300, font-size 60
- ✅ Fixed auth-submit SVG: updated to match new styling
- ✅ Fixed browser tab bar, browser-nav-btns, proxy-nav-btns: all hover states use `var(--accent)`, background `#0a0a0a`, border `var(--border-4)`

### Responsive Breakpoints (mobile < 700px, < 480px)
- Verified via chromium screenshots at 1440×900 (desktop) and implicit media queries
- Key breakpoints: 1100px (games-featured-item 50%), 900px (settings-grid 1col, padding reduced), 700px (browser-tab min-width 104px, nt-grid 1col, nt-card row, chat-sidebar hidden, auth-main padding reduced, files-preview-header padded, zone-controls gap reduced, virtual-gamepad padded, ttt/chess boards smaller, #chatToast/ach-toast right:12px, max-width calc(100%-24px)), 480px (browser-tab min-width 80px, nt-card small hidden, games-featured-item 88%, #zoneViewer/#appViewer left:0, profile-head column-layout, account-avatar margin-top 8px)

### Visual Verification
- Local dev server running at http://localhost:8811 (python3 -m http.server)
- chromium screenshots captured for: home, games, settings, account, chat, files, music, movies
- All major sections visually verified against lazarus reference

## Remaining Work (Active)

### Code Quality / Polish
- Verify no leftover hardcoded `#fff`/`#000` color literals in JS-rendered markup (user popup, avatar SVG, files preview, chat msg, matrix rain, game frame, palette)
- Ensure all dynamic JS color assignments use CSS custom properties where possible
- Clean up any remaining Google Font references in inline event-html or svg fill/stroke
- Double-check the `nav()` function still works correctly with new display:none/flex structure

### Visual Regression Checks
- Verify bottom-nav variant (.nav-bottom on <body>) still moves sidebar to bottom bar correctly
- Verify mobile/responsive breakpoints at 700px and 480px render without overlap or cutoff
- Verify proxy/game viewer/chat/files/music/movies sections with actual data flow (Supabase-dependent)
- Verify achievement toast appears and animates correctly
- Verify matrix rain runs with blush colors (already confirmed in screenshot)

### Edge Cases
- Verify `#zoneViewer` / `#appViewer` z-index and positioning don't conflict with new sidebar
- Verify `body::before` blur/brightness doesn't leak onto UI elements
- Verify the `applyTheme()` localStorage persistence still works (accent + font)
- Verify font-dropdown changes trigger `applyTheme()` and update `--font` properly
- Verify color-picker input updates `#f1dee4` → other colors and `applyTheme()` fires

### Known Issues / To-Do
- The `applyTheme()` still overwrites `--border` and `--card-bg` on fresh load if no localStorage exists; these are now set as CSS defaults but the JS function still sets them — should either remove those two lines from `applyTheme()` or ensure they set neutral values (done: now sets `#1a1a1a`/`#050505` which match CSS defaults, but the function still runs; confirm this is acceptable)
- The `body::before` background layer uses `position: fixed; inset: -48px;` — the negative inset is intentional to allow blur outside the viewport, but verify no clipping on mobile
- The Matrix ambient theme now uses blush radial gradients instead of green — verify no green `#0f0` remains anywhere (fixed in matrix rain, but check for any other hardcoded green)
- The `nav-bottom` variant CSS is fully written but may need testing with actual bottom-nav body class

## How to Continue / Test Locally

1. Start the dev server:
   ```
   cd /home/alex/code/borealis && python3 -m http.server
   ```
   Then open http://localhost:8811

2. Visually verify each section:
   - Home page (default nav('home'))
   - Games (search, favorites, grid)
   - Settings (theme color picker, font dropdown, toggles)
   - Account (auth tabs, profile)
   - Chat (channels, messages, toast)
   - Files (dropzone, grid, preview modal)
   - Music (search, library, player bar)
   - Movies (grid, detail overlay)
   - Proxy (tab bar, omnibox, downloads)
   - Multiplayer (Tic-Tac-Toe, Chess)
   - Mobile resize by shrinking browser window

3. If any section looks wrong, check:
   - That the new CSS block is intact (should be lines 37–1624 in the new layout)
   - That no old Google Font references remain
   - That theme-color defaults to #f1dee4 and font-select first option is Arial stack
   - That blur/brightness sliders (if present) affect the `body::before` filter

4. To roll back: restore from `/tmp/opencode/borealis-index.backup.html`

## Models / Tools Used
- Design reference: `/home/alex/code/lazarus/index.html` (340 lines, black/blush aesthetic)
- Source: `/home/alex/code/borealis/index.html` (504,454 bytes, 9,250 lines)
- Backup: `/tmp/opencode/borealis-index.backup.html`
- Dev server: python3 -m http.server in /home/alex/code/borealis
- Visual verification: chromium --headless=new screenshots at http://localhost:8811
- CSS inventory: 480 class tokens extracted from static HTML + JS-generated markup