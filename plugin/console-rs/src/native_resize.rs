//! Frameless resize hit testing. Windows must receive the edge on mouse-down,
//! before an egui repaint can defer the native sizing loop past mouse-up.
use egui::ResizeDirection;

fn edge_at(
    x: i32,
    y: i32,
    width: i32,
    height: i32,
    dpi: u32,
    enabled: bool,
) -> Option<ResizeDirection> {
    if !enabled || x < 0 || y < 0 || x >= width || y >= height {
        return None;
    }
    let dpi = dpi.clamp(96, 768) as i32;
    let edge = (5 * dpi + 95) / 96;
    let corner = (10 * dpi + 95) / 96;
    use ResizeDirection::*;
    match (
        x < corner,
        x >= width - corner,
        y < corner,
        y >= height - corner,
    ) {
        (true, _, true, _) => return Some(NorthWest),
        (_, true, true, _) => return Some(NorthEast),
        (true, _, _, true) => return Some(SouthWest),
        (_, true, _, true) => return Some(SouthEast),
        _ => {}
    }
    if x < edge {
        Some(West)
    } else if x >= width - edge {
        Some(East)
    } else if y < edge {
        Some(North)
    } else if y >= height - edge {
        Some(South)
    } else {
        None
    }
}

pub fn active(ctx: &egui::Context) -> bool {
    ctx.data(|d| {
        d.get_temp::<bool>(egui::Id::new("native-window-resize"))
            .unwrap_or(false)
    })
}

pub fn install(cc: &eframe::CreationContext<'_>) {
    #[cfg(target_os = "windows")]
    {
        use raw_window_handle::{HasWindowHandle, RawWindowHandle};
        if let Ok(handle) = cc.window_handle() {
            if let RawWindowHandle::Win32(handle) = handle.as_raw() {
                // CreationContext runs on the HWND's UI thread. The callback stores
                // no borrowed data and removes itself on WM_NCDESTROY.
                let installed = unsafe {
                    windows_sys::Win32::UI::Shell::SetWindowSubclass(
                        handle.hwnd.get(),
                        Some(windows::subclass),
                        windows::SUBCLASS_ID,
                        0,
                    )
                } != 0;
                cc.egui_ctx
                    .data_mut(|d| d.insert_temp(egui::Id::new("native-window-resize"), installed));
            }
        }
    }
    #[cfg(not(target_os = "windows"))]
    let _ = cc;
}

#[cfg(target_os = "windows")]
mod windows {
    use super::*;
    use windows_sys::Win32::{
        Foundation::{HWND, LPARAM, LRESULT, RECT, WPARAM},
        UI::{
            HiDpi::GetDpiForWindow,
            Shell::{DefSubclassProc, RemoveWindowSubclass},
            WindowsAndMessaging::*,
        },
    };
    pub const SUBCLASS_ID: usize = 0x41474f53;

    pub unsafe extern "system" fn subclass(
        hwnd: HWND,
        msg: u32,
        wparam: WPARAM,
        lparam: LPARAM,
        _id: usize,
        _data: usize,
    ) -> LRESULT {
        if msg == WM_NCDESTROY {
            RemoveWindowSubclass(hwnd, Some(subclass), SUBCLASS_ID);
        }
        let result = DefSubclassProc(hwnd, msg, wparam, lparam);
        if msg != WM_NCHITTEST || result != HTCLIENT as isize {
            return result;
        }
        let mut rect = RECT {
            left: 0,
            top: 0,
            right: 0,
            bottom: 0,
        };
        if GetWindowRect(hwnd, &mut rect) == 0 {
            return result;
        }
        // GET_X/Y_LPARAM sign extension supports monitors left of or above the
        // primary display; unsigned LOWORD/HIWORD would misidentify the edge.
        let x = lparam as i16 as i32;
        let y = (lparam >> 16) as i16 as i32;
        let enabled =
            IsZoomed(hwnd) == 0 && (GetWindowLongPtrW(hwnd, GWL_STYLE) as u32 & WS_THICKFRAME) != 0;
        match edge_at(
            x - rect.left,
            y - rect.top,
            rect.right - rect.left,
            rect.bottom - rect.top,
            GetDpiForWindow(hwnd),
            enabled,
        ) {
            Some(ResizeDirection::West) => HTLEFT as isize,
            Some(ResizeDirection::East) => HTRIGHT as isize,
            Some(ResizeDirection::North) => HTTOP as isize,
            Some(ResizeDirection::South) => HTBOTTOM as isize,
            Some(ResizeDirection::NorthWest) => HTTOPLEFT as isize,
            Some(ResizeDirection::NorthEast) => HTTOPRIGHT as isize,
            Some(ResizeDirection::SouthWest) => HTBOTTOMLEFT as isize,
            Some(ResizeDirection::SouthEast) => HTBOTTOMRIGHT as isize,
            None => result,
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use ResizeDirection::*;

    #[test]
    fn all_eight_native_edges_and_corners_are_distinct() {
        for (x, y, want) in [
            (2, 350, West),
            (998, 350, East),
            (500, 2, North),
            (500, 698, South),
            (2, 2, NorthWest),
            (998, 2, NorthEast),
            (2, 698, SouthWest),
            (998, 698, SouthEast),
        ] {
            assert_eq!(edge_at(x, y, 1000, 700, 96, true), Some(want), "{x},{y}");
        }
    }

    #[test]
    fn edge_width_tracks_dpi_without_stealing_caption_buttons_or_content() {
        for (dpi, inside, outside, corner) in [(96, 4, 5, 9), (144, 7, 8, 14), (192, 9, 10, 19)] {
            assert_eq!(edge_at(inside, 200, 1200, 900, dpi, true), Some(West));
            assert_eq!(edge_at(outside, 200, 1200, 900, dpi, true), None);
            assert_eq!(
                edge_at(corner, corner, 1200, 900, dpi, true),
                Some(NorthWest)
            );
            for (x, y) in [
                (600, 30),
                (1150, 25),
                (400, 300),
                (-1, 200),
                (1200, 200),
                (200, -1),
                (200, 900),
            ] {
                assert_eq!(edge_at(x, y, 1200, 900, dpi, true), None, "{dpi}: {x},{y}");
            }
        }
    }

    #[test]
    fn maximized_or_nonresizable_windows_do_not_offer_resize() {
        for (x, y) in [
            (0, 0),
            (999, 0),
            (0, 699),
            (999, 699),
            (0, 350),
            (999, 350),
            (500, 0),
            (500, 699),
        ] {
            assert_eq!(edge_at(x, y, 1000, 700, 96, false), None);
        }
    }
}
