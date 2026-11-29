use tauri::{LogicalSize, PhysicalPosition, PhysicalSize, WebviewWindow};

/// 在首次显示前把可调整大小的窗口限制在当前显示器工作区内。
pub fn fit_to_work_area(window: &WebviewWindow, minimum: (f64, f64)) {
    let (Ok(Some(monitor)), Ok(position), Ok(inner), Ok(outer)) = (
        window.current_monitor(),
        window.outer_position(),
        window.inner_size(),
        window.outer_size(),
    ) else {
        return;
    };
    let work = monitor.work_area();
    let frame_width = outer.width.saturating_sub(inner.width);
    let frame_height = outer.height.saturating_sub(inner.height);
    let max_width = work.size.width.saturating_sub(frame_width);
    let max_height = work.size.height.saturating_sub(frame_height);
    if max_width == 0 || max_height == 0 {
        return;
    }

    let scale = monitor.scale_factor();
    let min = LogicalSize::new(minimum.0, minimum.1).to_physical::<u32>(scale);
    if min.width > max_width || min.height > max_height {
        let min = PhysicalSize::new(min.width.min(max_width), min.height.min(max_height));
        let _ = window.set_min_size(Some(min.to_logical::<f64>(scale)));
    }
    let fitted = PhysicalSize::new(inner.width.min(max_width), inner.height.min(max_height));
    if fitted != inner && window.set_size(fitted).is_err() {
        return;
    }

    let left = work.position.x;
    let top = work.position.y;
    let right = left + (max_width - fitted.width) as i32;
    let bottom = top + (max_height - fitted.height) as i32;
    let fitted_position =
        PhysicalPosition::new(position.x.clamp(left, right), position.y.clamp(top, bottom));
    if fitted_position != position {
        let _ = window.set_position(fitted_position);
    }
}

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
