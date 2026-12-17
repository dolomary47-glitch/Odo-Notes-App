use chrono::Local;
use tauri::State;

use crate::activity;
use crate::models::ActivityResponseDto;
use crate::state::AppState;

#[tauri::command]
pub async fn stats_activity(state: State<'_, AppState>) -> Result<ActivityResponseDto, String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let conn = pool.get()?;
        activity::load_activity(&conn, Local::now().date_naive())
    })
    .await
    .map_err(|e| e.to_string())?
    .map_err(|e| e.to_string())
}
