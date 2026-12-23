# Compact header and rail

The user's marked arrow moves AgentOS toward CetaMesh; the sidebar crop highlights excess blank rail width. Keep the existing labels, palette, rounded shell and page functionality. Group both titles in one global 48-point top header, with a 16-point gap after the brand, rather than anchoring AgentOS to the centered page column. Narrow the rail from 204 to 176, preserving legible labels and a compact four-item navigation group.

1. Extend rendered header coverage across widths/themes/DPI to require adjacent, top-aligned titles clear of window buttons; observe the old layout fail.
2. Put the accessible CetaMesh label in the shared caption. Render the subtitle and navigation below that row. Keep native resize/rounded-window APIs untouched. Size the rail and navigation conservatively; truncate subtitle only if needed, with full hover text.
3. Run full Rust regressions, build and inspect normal/wide/narrow white and dark views. Check header buttons, subtitle and all four navigation labels.
4. Update local evidence/changelog, create a new immutable candidate and independently verify hashes. No Guest or permission operation is part of this visual change.
