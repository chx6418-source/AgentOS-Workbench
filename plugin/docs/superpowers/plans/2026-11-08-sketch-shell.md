# Sketch-directed shell adjustment

User explicitly supplied the marked screenshot and requested matching its corner rounding and repositioning. Interpretation: move the visual AgentOS caption to the content column above the page, raise the brand/navigation rail into the vacated left caption space, and round the main content's left corners and the native outer window.

Use existing egui panels and Windows DWM, preserving the approved caption controls, native resize callback and page functionality. A full custom window region would interfere with native compositing/resize; the supported DWM corner preference is the appropriate outer-frame mechanism. DWM can intentionally suppress rounding while maximized or snapped.

1. Add a rendered-layout regression for caption/content alignment at minimum, normal and wide widths, including the full-height sidebar. Observe failure against the old shell.
2. Draw the sidebar first at full height, then the caption across the right column. Share sidebar width, content padding and column maximum width for consistent alignment. Round the content's left corners against the sidebar-colored shell backdrop.
3. Opt the native HWND into DWM rounded corners using the existing raw handle setup; retain native resizing and OS default maximized shape. Unsupported-policy rounding is not treated as runtime failure.
4. Run the full Rust suite and release build; visually inspect white/dark, minimum and maximized/restored layout, then exercise native edge/corner resizing. Close/reopen only the workbench as needed.
5. Record evidence, update changelog, create and independently hash-check a new immutable candidate. Preserve old delivery archives and Guest state.

## Execution

Implemented and verified. The first alignment regression failed, then all 35 Rust tests passed; optimized release build passed. Native white/dark shell, four corner drags, minimum dimensions and maximized/restored alignment were checked. Independent review found no actionable defect. Fast automated title drag remained inconclusive and is recorded separately, not presented as native movement acceptance. Candidate package passed independent verification of 81 source/package hashes and tested EXE identity.
