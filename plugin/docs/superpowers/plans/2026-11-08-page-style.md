# Coordinated workbench pages

The user explicitly requested applying the just-selected compact rounded caption style to the other pages. This is a visual refinement of the existing egui app, following the existing white/dark palette and Chinese font setup.

## Design and scope

Use the same header on Overview, Create, Setup and Settings: 11.5-point breadcrumb, 24-point title, 12-point description, 16-point section break. Regular controls share 34-point height, 8-point radius, 8-point gaps and restrained backgrounds; primary actions retain the sage accent but use the same height. Inputs use matching height, padding and typography. Card titles use 15 points, descriptions at least 11.5 points, card padding 16×14 and consistent rounding. Preserve full technical output through the existing console/hover affordances. Keep command/session permission/installation/Guest semantics intact.

The chosen approach is shared style helpers plus existing page layouts. Rebuilding navigation or introducing a new UI framework would add unrelated work; merely adjusting a global font would leave page headers and thin input fields inconsistent.

## Implementation plan

1. Add common dimensions, page-header and input builders to `console-rs/src/appearance.rs`. Apply neutral idle/selected hover button styles and consistent font hierarchy.
2. Use those helpers in `main.rs`, `setup.rs` and `mobile.rs`, including path rows and advanced input fields. Align overview backend card heights and contain long reasons with hover details.
3. Run the full locked/offline Rust suite. Existing native caption, edge hit testing, text centering, clipping, active-job and light/dark page tests must remain green. This reversible styling change does not need tests mirroring each visual constant.
4. Build release, refresh only the workbench window, inspect all four pages in light and dark, inspect mobile subpages and narrow layout. Fix visible issues before delivery. Exercise visual navigation only; do not install, start/stop Guests or change permissions.
5. Record concrete verification, update changelog and generate a new immutable candidate, independently checking package/source hashes. Preserve previous deliverables.

## Execution ledger

Steps 1–5 complete. Shared styles and page builders are in place; full Rust suite passed 34/34 and release build passed. Native four-page light/dark and mobile/minimum-window inspections completed. The new immutable candidate passed independent verification of 81 packaged/source hashes and tested EXE identity.

Ruling: retain quiet default widget outlines instead of removing all borders, because the same egui visuals also draw unchecked checkboxes. This keeps essential input affordances visible while retaining the selected restrained look.

Ruling: move the Overview body into a single scroll viewport. A regression with actual shell geometry at 880×600 reproduced unreachable environment content beneath the permission card. The fixed page header/actions remain visible; no Guest behavior changes.

Review finding: increased field margins made the command row exceed its outer width. A failing rendered-geometry regression pinned the intrusion, then explicit outer sizing fixed it. Both new regressions and the full suite pass; independent follow-up review closed the findings.
