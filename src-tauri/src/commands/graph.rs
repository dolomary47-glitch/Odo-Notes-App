use tauri::State;

use crate::links;
use crate::models::{BacklinksResponse, GraphDataResponse};
use crate::state::AppState;

#[tauri::command]
pub async fn graph_data(state: State<'_, AppState>) -> Result<GraphDataResponse, String> {
    if let Some(cached) = state.cached_graph() {
        return Ok(cached);
    }
    let pool = state.pool.clone();
    let graph = tauri::async_runtime::spawn_blocking(move || links::build_graph(&pool))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())?;
    state.store_graph(graph.clone());
    Ok(graph)
}

#[tauri::command]
pub async fn backlinks_list(
    state: State<'_, AppState>,
    id: String,
) -> Result<BacklinksResponse, String> {
    let pool = state.pool.clone();
    tauri::async_runtime::spawn_blocking(move || links::backlinks_impl(&pool, &id))
        .await
        .map_err(|e| e.to_string())?
        .map_err(|e| e.to_string())
}
