use tauri::{PhysicalPosition, WebviewWindow};

pub fn place_near(window: &WebviewWindow, owner: &WebviewWindow, above: bool) {
    let (Ok(Some(monitor)), Ok(owner_pos), Ok(owner_size), Ok(size)) = (
        owner.current_monitor(),
        owner.outer_position(),
        owner.outer_size(),
        window.outer_size(),
    ) else {
        return;
    };
    let work = monitor.work_area();
    let left = work.position.x;
    let top = work.position.y;
    let right = left + work.size.width as i32;
    let bottom = top + work.size.height as i32;
    let width = size.width as i32;
    let height = size.height as i32;
    let x = owner_pos.x + (owner_size.width as i32 - width) / 2;
    let y = if above {
        owner_pos.y - height - 6
    } else {
        owner_pos.y + owner_size.height as i32 + 6
    };
    let _ = window.set_position(PhysicalPosition::new(
        x.clamp(left, (right - width).max(left)),
        y.clamp(top, (bottom - height).max(top)),
    ));
}
