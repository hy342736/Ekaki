use crate::{
    cards, coding, comfy, context::CoreContext, hardware, library, llm, logging, models, network,
    providers, settings, setup, updater, web_search,
};
use axum::{
    body::Bytes,
    extract::{Path, State},
    http::StatusCode,
    response::{IntoResponse, Response},
    Json,
};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::BTreeMap;

pub fn bad_request(error: String) -> Response {
    (StatusCode::BAD_REQUEST, Json(json!({"error":error}))).into_response()
}

fn binary(data: Vec<u8>) -> Response {
    ([("content-type", "application/octet-stream")], data).into_response()
}
fn json(data: impl serde::Serialize) -> Response {
    Json(data).into_response()
}

pub async fn rpc(
    State(ctx): State<CoreContext>,
    Path(command): Path<String>,
    body: Bytes,
) -> Response {
    dispatch(ctx, &command, if body.is_empty() { b"{}" } else { &body })
        .await
        .unwrap_or_else(bad_request)
}

async fn dispatch(ctx: CoreContext, command: &str, body: &[u8]) -> Result<Response, String> {
    macro_rules! args {
        ($($name:ident: $ty:ty),* $(,)?) => {
            #[derive(Deserialize)]
            #[serde(rename_all = "camelCase")]
            struct Args { $($name: $ty),* }
            let Args { $($name),* } = serde_json::from_slice::<Args>(body)
                .map_err(|error| error.to_string())?;
        };
    }
    Ok(match command {
        "get_log_dir" => {
            args!();
            json(logging::get_log_dir(ctx)?)
        }
        "get_network_settings" => {
            args!();
            json(network::get_network_settings(ctx)?)
        }
        "save_network_settings" => {
            args!(settings: network::NetworkSettings);
            json(network::save_network_settings(ctx, settings)?)
        }
        "test_network" => {
            args!(target: network::NetworkTarget);
            json(network::test_network(ctx, target).await?)
        }
        "run_setup_checks" => {
            args!(endpoint: String);
            json(setup::run_setup_checks(ctx, endpoint).await?)
        }
        "test_llm_tool_calling" => {
            args!(role: llm::LlmRole);
            json(setup::test_llm_tool_calling(ctx, role).await?)
        }
        "get_setup_state" => {
            args!();
            json(setup::get_setup_state(ctx)?)
        }
        "set_setup_state" => {
            args!(state: settings::SetupState);
            json(setup::set_setup_state(ctx, state)?)
        }
        "get_gpu_stats" => {
            args!();
            json(hardware::get_gpu_stats().await)
        }
        "check_comfy_health" => {
            args!(endpoint: String);
            json(comfy::check_comfy_health(ctx.clone(), endpoint, &ctx.comfy_state).await?)
        }
        "get_comfy_output_root" => {
            args!(endpoint: String);
            json(comfy::output::get_comfy_output_root(ctx, endpoint).await?)
        }
        "set_comfy_output_root" => {
            args!(endpoint: String, path: Option<String>);
            json(comfy::output::set_comfy_output_root(ctx, endpoint, path).await?)
        }
        "diagnose_comfy_output" => {
            args!(endpoint: Option<String>, subfolder: String, filename: String);
            json(comfy::output::diagnose_comfy_output(ctx, endpoint, subfolder, filename).await?)
        }
        "export_shot_image" => {
            args!(request: comfy::output::ExportShotRequest);
            json(comfy::output::export_shot_image(ctx, request).await?)
        }
        "reveal_shot_file" => {
            args!(endpoint: Option<String>, subfolder: String, filename: String);
            json(comfy::output::reveal_shot_file(ctx, endpoint, subfolder, filename).await?)
        }
        "delete_shot_files" => {
            args!(targets: Vec<comfy::output::DeleteShotFileTarget>);
            json(comfy::output::delete_shot_files(ctx, targets).await?)
        }
        "scan_local_comfy_paths" => {
            args!();
            let paths = tokio::task::spawn_blocking(comfy::scan_local_comfy_paths)
                .await
                .map_err(|error| error.to_string())?;
            json(paths)
        }
        "resolve_comfy_install_path" => {
            args!(path: String);
            let resolved =
                tokio::task::spawn_blocking(move || comfy::resolve_comfy_install_path(&path))
                    .await
                    .map_err(|error| error.to_string())?;
            json(resolved)
        }
        "launch_comfy" => {
            args!(launch_path: Option<String>, endpoint: String);
            json(comfy::launch_comfy(launch_path, endpoint, &ctx.comfy_state).await?)
        }
        "inspect_comfy_environment" => {
            args!(endpoint: String);
            json(comfy::api::inspect_comfy_environment(endpoint).await?)
        }
        "inspect_inpaint_tools" => {
            args!(endpoint: String, native: bool);
            json(comfy::inpaint_tools::inspect(&endpoint, native).await?)
        }
        "install_inpaint_tools" => {
            args!(endpoint: String, install_path: String, adapter: comfy::refinement::InpaintAdapterId);
            json(comfy::inpaint_tools::install(&ctx, &endpoint, &install_path, adapter).await?)
        }
        "prepare_card_reference" => {
            args!(endpoint: String, card_id: String, proxy: Option<String>);
            json(comfy::api::prepare_card_reference(ctx, endpoint, card_id, proxy).await?)
        }
        "interrupt_comfy" => {
            args!(prompt_id: String, endpoint: String, shot_id: String);
            json(
                comfy::api::interrupt_comfy(
                    ctx.clone(),
                    &ctx.comfy_state,
                    prompt_id,
                    endpoint,
                    shot_id,
                )
                .await?,
            )
        }
        "recover_comfy_jobs" => {
            args!(endpoint: String, jobs: Vec<comfy::recovery::SavedComfyJob>);
            json(comfy::recovery::recover_comfy_jobs(&ctx.comfy_state, endpoint, jobs).await?)
        }
        "free_comfy_vram" => {
            args!(endpoint: String);
            json(comfy::api::free_comfy_vram(endpoint).await?)
        }
        "queue_txt2img" => {
            args!(request: comfy::workflow::Txt2ImgRequest);
            json(comfy::ws::queue_txt2img(ctx.clone(), &ctx.comfy_state, request).await?)
        }
        "queue_refinement" => {
            args!(request: comfy::refinement::RefinementRequest);
            json(comfy::refinement::queue_refinement(ctx.clone(), &ctx.comfy_state, request).await?)
        }
        "prepare_auto_inpaint" => {
            args!(
                workflow_json: String,
                binding: Option<comfy::custom_workflows::WorkflowSnapshot>,
                prefer_builtin: bool,
                replacement: Option<String>,
            );
            json(
                comfy::custom_workflows::prepare_auto_inpaint(
                    workflow_json,
                    binding,
                    prefer_builtin,
                    replacement,
                )
                .await?,
            )
        }
        "inspect_custom_workflow" => {
            args!(workflow_json: String);
            json(comfy::custom_workflows::inspect_custom_workflow(workflow_json).await?)
        }
        "receive_bridge_workflow" => {
            args!(endpoint: String);
            json(comfy::custom_workflows::bridge::receive_bridge_workflow(endpoint).await?)
        }
        "preview_workflow_patch" => {
            args!(
                workflow_json: String,
                output_id: String,
                patch: comfy::custom_workflows::patch::WorkflowPatch,
            );
            json(
                comfy::custom_workflows::patch::preview_workflow_patch(
                    workflow_json,
                    output_id,
                    patch,
                )
                .await?,
            )
        }
        "apply_workflow_parameters" => {
            args!(
                workflow_json: String,
                output_id: String,
                edits: Vec<comfy::custom_workflows::patch::ParameterEdit>,
            );
            json(
                comfy::custom_workflows::patch::apply_workflow_parameters(
                    workflow_json,
                    output_id,
                    edits,
                )
                .await?,
            )
        }
        "queue_workflow_trial" => {
            args!(endpoint: String, workflow_json: String, output_id: String, shot_id: String);
            json(
                comfy::custom_workflows::patch::queue_workflow_trial(
                    ctx.clone(),
                    &ctx.comfy_state,
                    endpoint,
                    workflow_json,
                    output_id,
                    shot_id,
                )
                .await?,
            )
        }
        "list_custom_workflows" => {
            args!();
            json(comfy::custom_workflows::list_custom_workflows(ctx).await?)
        }
        "save_custom_workflow" => {
            args!(input: comfy::custom_workflows::SaveInput);
            json(comfy::custom_workflows::save_custom_workflow(ctx, input).await?)
        }
        "delete_custom_workflow" => {
            args!(id: String);
            json(comfy::custom_workflows::delete_custom_workflow(ctx, id).await?)
        }
        "read_custom_workflow_for_edit" => {
            args!(id: String);
            json(comfy::custom_workflows::read_custom_workflow_for_edit(ctx, id).await?)
        }
        "prepare_custom_workflow" => {
            args!(
                id: String,
                changes: BTreeMap<comfy::custom_workflows::Field, Value>,
                endpoint: Option<String>,
                source_revision: Option<String>,
                pipeline_mode: Option<comfy::workflow::PipelineMode>,
                hires_scale: Option<f64>,
                hires_denoise: Option<f64>,
                loras: Option<Vec<comfy::custom_workflows::CanvasLora>>,
            );
            json(
                comfy::custom_workflows::prepare_custom_workflow(
                    ctx,
                    id,
                    changes,
                    endpoint,
                    source_revision,
                    pipeline_mode,
                    hires_scale,
                    hires_denoise,
                    loras,
                )
                .await?,
            )
        }
        "import_comfy_workflow" => {
            args!(workflow_json: String);
            json(comfy::recipe_sync::import_comfy_workflow(workflow_json).await?)
        }
        "sync_latest_comfy_workflow" => {
            args!(endpoint: String, skip_incompatible: Option<bool>);
            json(comfy::recipe_sync::sync_latest_comfy_workflow(endpoint, skip_incompatible).await?)
        }
        "list_comfy_workflows" => {
            args!(endpoint: String);
            json(comfy::recipe_sync::list_comfy_workflows(endpoint).await?)
        }
        "read_comfy_workflow" => {
            args!(endpoint: String, workflow_id: String, skip_incompatible: Option<bool>);
            json(
                comfy::recipe_sync::read_comfy_workflow(endpoint, workflow_id, skip_incompatible)
                    .await?,
            )
        }
        "read_comfy_workflow_json" => {
            args!(endpoint: String, workflow_id: String);
            json(comfy::recipe_sync::read_comfy_workflow_json(endpoint, workflow_id).await?)
        }
        "inspect_workflow_topology" => {
            args!(request: comfy::topology::InspectTopologyRequest);
            json(comfy::topology::inspect_workflow_topology(ctx, request).await?)
        }
        "workflow_node_info" => {
            args!(endpoint: String, class_type: String);
            json(comfy::topology::workflow_node_info(ctx, endpoint, class_type).await?)
        }
        "inspect_workflow_health" => {
            args!(workflow_json: String, endpoint: String, output_id: Option<String>);
            json(
                comfy::workflow_doctor::inspect_workflow_health(
                    ctx,
                    workflow_json,
                    endpoint,
                    output_id,
                )
                .await?,
            )
        }
        "apply_workflow_model_replacements" => {
            args!(
                workflow_json: String,
                replacements: Vec<comfy::workflow_doctor::ModelReplacement>,
            );
            json(
                comfy::workflow_doctor::apply_workflow_model_replacements(
                    workflow_json,
                    replacements,
                )
                .await?,
            )
        }
        "export_repaired_workflow" => {
            args!(workflow_json: String, suggested_name: Option<String>);
            json(
                comfy::workflow_doctor::export_repaired_workflow(workflow_json, suggested_name)
                    .await?,
            )
        }
        "install_comfy_manager_packages" => {
            args!(endpoint: String, node_types: Vec<String>, package_ids: Vec<String>);
            json(
                comfy::manager::install_comfy_manager_packages(
                    ctx,
                    endpoint,
                    node_types,
                    package_ids,
                )
                .await?,
            )
        }
        "get_comfy_manager_queue_status" => {
            args!(endpoint: String, task_ids: Vec<String>);
            json(comfy::manager::get_comfy_manager_queue_status(ctx, endpoint, task_ids).await?)
        }
        "read_shot_reference" => {
            args!(endpoint: Option<String>, subfolder: String, filename: String);
            binary(comfy::output::read_shot_reference(ctx, endpoint, subfolder, filename).await?)
        }
        "inspect_creation_png" => {
            args!(png_bytes: Vec<u8>);
            json(cards::inspect_creation_png(ctx, png_bytes).await?)
        }
        "list_card_pngs" => {
            args!();
            json(cards::list_card_pngs(ctx).await?)
        }
        "write_card_png" => {
            args!(png_bytes: Vec<u8>, card: cards::PortableCard);
            binary(cards::write_card_png(png_bytes, card).await?)
        }
        "delete_card_png" => {
            args!(id: String);
            json(cards::delete_card_png(ctx, id).await?)
        }
        "save_card_from_shot" => {
            args!(request: cards::SaveCardFromShotRequest);
            json(cards::save_card_from_shot(ctx, request).await?)
        }
        "save_card_from_image" => {
            args!(card: cards::PortableCard, png_bytes: Vec<u8>);
            json(cards::save_card_from_image(ctx, card, png_bytes).await?)
        }
        "resolve_card_lora" => {
            args!(install_path: String, available: Vec<String>, bindings: Vec<cards::CardLora>);
            json(cards::resolve_card_lora(install_path, available, bindings).await?)
        }
        "load_studio_library" => {
            args!();
            json(library::load_studio_library(ctx).await?)
        }
        "save_studio_library" => {
            args!(library: library::StudioLibrary, gallery_unchanged: Option<bool>);
            json(library::save_studio_library(ctx, library, gallery_unchanged).await?)
        }
        "list_avoid_rules" => {
            args!(project_id: Option<String>);
            json(library::list_avoid_rules(ctx, project_id).await?)
        }
        "add_avoid_rule" => {
            args!(rule: library::NewAvoidRule);
            json(library::add_avoid_rule(ctx, rule).await?)
        }
        "delete_avoid_rule" => {
            args!(id: String);
            json(library::delete_avoid_rule(ctx, id).await?)
        }
        "get_preferences" => {
            args!();
            json(library::get_preferences(ctx).await?)
        }
        "save_preferences" => {
            args!(preferences: library::UserPreferences);
            json(library::save_preferences(ctx, preferences).await?)
        }
        "export_library_json" => {
            args!(target_path: Option<String>);
            json(library::export_library_json(ctx, target_path).await?)
        }
        "compile_model_recipe" => {
            args!(request: models::CompileModelRequest);
            json(models::compile_model_recipe(request).await?)
        }
        "list_comfy_loras" => {
            args!(endpoint: String, install_path: String, model_id: String);
            json(
                models::lora_library::list_comfy_loras(ctx, endpoint, install_path, model_id)
                    .await?,
            )
        }
        "save_lora_profile" => {
            args!(endpoint: String, filename: String, profile: models::lora_library::LoraProfile);
            json(models::lora_library::save_lora_profile(
                ctx, endpoint, filename, profile,
            )?)
        }
        "lookup_lora_civitai" => {
            args!(install_path: String, filename: String, research: bool, include_sample: bool);
            json(
                models::lora_library::lookup_lora_civitai(
                    ctx,
                    install_path,
                    filename,
                    research,
                    include_sample,
                )
                .await?,
            )
        }
        "search_civitai_resources" => {
            args!(
                query: String,
                kind: models::civitai::ResourceKind,
                base_model: String,
                sort: Option<models::civitai::ResourceSort>,
                cursor: Option<String>,
                limit: u32,
            );
            json(
                models::civitai::search_civitai_resources(
                    ctx, query, kind, base_model, sort, cursor, limit,
                )
                .await?,
            )
        }
        "read_civitai_preview" => {
            args!(image_url: String, detail: bool);
            json(models::civitai::read_civitai_preview(ctx, image_url, detail).await?)
        }
        "open_civitai_resource" => {
            args!(model_id: u64, version_id: u64, file_id: Option<u64>);
            json(models::civitai::open_civitai_resource(
                model_id, version_id, file_id,
            )?)
        }
        "get_civitai_token_status" => {
            args!();
            json(models::civitai::get_civitai_token_status()?)
        }
        "save_civitai_token" => {
            args!(token: Option<String>);
            json(models::civitai::save_civitai_token(token)?)
        }
        "download_civitai_resource" => {
            args!(request: models::civitai::DownloadCivitaiRequest);
            json(models::civitai::download_civitai_resource(ctx, request).await?)
        }
        "cancel_civitai_download" => {
            args!();
            json(models::civitai::cancel_civitai_download())
        }
        "store_lora_reference" => {
            args!(png_bytes: Vec<u8>);
            json(models::lora_library::store_lora_reference(ctx, png_bytes).await?)
        }
        "read_lora_reference" => {
            args!(id: String);
            binary(models::lora_library::read_lora_reference(ctx, id).await?)
        }
        "pick_workspace_folder" => {
            args!();
            json(pick_workspace_folder().await?)
        }
        "get_llm_settings" => {
            args!(role: Option<llm::LlmRole>);
            json(llm::get_llm_settings(ctx, role).await?)
        }
        "list_llm_services" => {
            args!(role: llm::LlmRole);
            json(llm::list_llm_services(ctx, role).await?)
        }
        "save_llm_provider" => {
            args!(
                provider_id: Option<String>,
                name: String,
                base_url: String,
                api: llm::LlmApi,
                models: Vec<llm::LlmProviderModelInput>,
                api_key: Option<String>,
                role: llm::LlmRole,
            );
            json(
                llm::save_llm_provider(
                    ctx,
                    provider_id,
                    name,
                    base_url,
                    api,
                    models,
                    api_key,
                    role,
                )
                .await?,
            )
        }
        "delete_llm_provider" => {
            args!(provider_id: String, role: llm::LlmRole);
            json(llm::delete_llm_provider(ctx, provider_id, role).await?)
        }
        "fetch_llm_models" => {
            args!(
                provider_id: Option<String>,
                base_url: String,
                api: llm::LlmApi,
                api_key: Option<String>,
            );
            json(llm::fetch_llm_models(ctx, provider_id, base_url, api, api_key).await?)
        }
        "select_llm_service" => {
            args!(role: llm::LlmRole, id: Option<String>);
            json(llm::select_llm_service(ctx, role, id).await?)
        }
        "list_image_services" => {
            args!();
            json(llm::list_image_services(ctx).await?)
        }
        "save_image_service" => {
            args!(
                id: Option<String>,
                name: String,
                base_url: String,
                model: String,
                api_key: Option<String>,
                api: Option<llm::ImageApi>,
            );
            json(llm::save_image_service(ctx, id, name, base_url, model, api_key, api).await?)
        }
        "generate_image_api" => {
            args!(request: providers::openai_images::ImageApiRequest);
            json(providers::openai_images::generate_image_api(ctx, request).await?)
        }
        "search_web" => {
            args!(query: String);
            json(web_search::search_web(ctx, query).await?)
        }
        "search_prompt_examples" => {
            args!(query: String, orientation: Option<web_search::Orientation>);
            json(web_search::search_prompt_examples(ctx, query, orientation).await?)
        }
        "search_images" => {
            args!(query: String);
            json(web_search::search_images(ctx, query).await?)
        }
        "read_webpage" => {
            args!(url: String);
            json(web_search::read_webpage(ctx, url).await?)
        }
        "get_update_settings" => {
            args!();
            json(updater::get_update_settings(ctx)?)
        }
        "save_update_settings" => {
            args!(settings: settings::UpdateSettings);
            json(updater::save_update_settings(ctx, settings)?)
        }
        "dismiss_update_version" => {
            args!(version: Option<String>);
            json(updater::dismiss_update_version(ctx, version)?)
        }
        "check_for_updates" => {
            args!(current_version: String);
            json(updater::check_for_updates(ctx, current_version).await?)
        }
        "download_update" => {
            args!(
                version: String,
                asset_url: String,
                asset_name: Option<String>,
                expected_sha256: Option<String>,
            );
            json(updater::download_update(ctx, version, asset_url, asset_name, expected_sha256).await?)
        }
        "cancel_update_download" => {
            args!();
            json(updater::cancel_update_download())
        }
        "list_downloads" => {
            args!();
            json(ctx.downloads.list())
        }
        "pause_download" => {
            args!(id: String);
            json(ctx.downloads.pause(&ctx, &id)?)
        }
        "resume_download" => {
            args!(id: String);
            json(ctx.downloads.resume(&ctx, &id)?)
        }
        "cancel_download" => {
            args!(id: String, delete_part: Option<bool>);
            json(ctx.downloads.cancel(&ctx, &id, delete_part.unwrap_or(false))?)
        }
        "remove_download" => {
            args!(id: String, delete_part: Option<bool>);
            json(ctx.downloads.remove(&id, delete_part.unwrap_or(false))?)
        }
        "clear_finished_downloads" => {
            args!();
            json(ctx.downloads.clear_finished()?)
        }
        "check_disk_space" => {
            args!(path: String);
            json(models::download_manager::check_disk_space(&path))
        }
        "get_hf_token_status" => {
            args!();
            json(models::hub::get_hf_token_status()?)
        }
        "save_hf_token" => {
            args!(token: Option<String>);
            json(models::hub::save_hf_token(token)?)
        }
        "search_hf_models" => {
            args!(query: String, limit: Option<u32>);
            json(models::hub::search_hf_models(ctx, query, limit).await?)
        }
        "list_hf_repo_files" => {
            args!(repo_id: String, revision: Option<String>);
            json(models::hub::list_hf_repo_files(ctx, repo_id, revision).await?)
        }
        "parse_model_url" => {
            args!(url: String);
            json(models::hub::parse_model_url(ctx, url)?)
        }
        "get_starter_kits" => {
            args!(install_path: String, vram_total_mb: Option<u64>);
            json(models::hub::get_starter_kits(ctx, install_path, vram_total_mb)?)
        }
        "resolve_known_missing_model" => {
            args!(file_name: String);
            json(models::hub::resolve_known_missing_model(ctx, file_name)?)
        }
        "enqueue_model_download" => {
            args!(request: models::hub::EnqueueModelFileRequest);
            json(models::hub::enqueue_model_download(ctx, request).await?)
        }
        "inspect_comfy_install_environment" => {
            args!(target_dir: Option<String>);
            json(comfy::installer::inspect_comfy_install_environment(ctx, target_dir).await?)
        }
        "install_comfy_portable" => {
            args!(request: comfy::installer::InstallComfyRequest);
            json(comfy::installer::install_comfy_portable(ctx, request).await?)
        }
        "cancel_comfy_install" => {
            args!();
            json(comfy::installer::cancel_comfy_install())
        }
        "save_taste_thumb" => {
            args!(id: String, bytes: Vec<u8>, ext: String);
            json(library::save_taste_thumb(ctx, id, bytes, ext).await?)
        }
        "read_taste_thumb" => {
            args!(filename: String);
            binary(library::read_taste_thumb(ctx, filename).await?)
        }
        "clear_taste_thumbs" => {
            args!(filenames: Vec<String>);
            json(library::clear_taste_thumbs(ctx, filenames).await?)
        }
        "save_session_ref" => {
            args!(session_id: String, ref_id: String, bytes: Vec<u8>, ext: String);
            json(library::save_session_ref(ctx, session_id, ref_id, bytes, ext).await?)
        }
        "read_session_ref" => {
            args!(rel_path: String);
            binary(library::read_session_ref(ctx, rel_path).await?)
        }
        "delete_session_refs" => {
            args!(session_id: String);
            json(library::delete_session_refs(ctx, session_id).await?)
        }
        "query_comfy_nodes" => {
            args!(endpoint: String, query: Option<String>, class_types: Option<Vec<String>>, limit: Option<usize>);
            json(comfy::agent_tools::query_comfy_nodes(endpoint, query, class_types, limit).await?)
        }
        "inspect_comfy_history" => {
            args!(endpoint: String, prompt_id: Option<String>, limit: Option<usize>);
            json(comfy::agent_tools::inspect_comfy_history(endpoint, prompt_id, limit).await?)
        }
        "validate_and_save_workflow" => {
            args!(endpoint: String, id: Option<String>, name: String, workflow_json: String, output_id: Option<String>, bindings: Option<Value>, validate_only: Option<bool>);
            json(comfy::agent_tools::validate_and_save_workflow(ctx, endpoint, id, name, workflow_json, output_id, bindings, validate_only).await?)
        }
        "coding_list_dir" => {
            args!(path: String, max_depth: Option<usize>, max_entries: Option<usize>);
            json(coding::coding_list_dir(path, max_depth, max_entries).await?)
        }
        "coding_read_file" => {
            args!(path: String, start_line: Option<usize>, end_line: Option<usize>, max_bytes: Option<usize>);
            json(coding::coding_read_file(path, start_line, end_line, max_bytes).await?)
        }
        "coding_search_files" => {
            args!(root: String, pattern: String, case_sensitive: Option<bool>, glob: Option<String>, max_results: Option<usize>);
            json(coding::coding_search_files(root, pattern, case_sensitive, glob, max_results).await?)
        }
        "coding_write_file" => {
            args!(path: String, content: String, create_dirs: Option<bool>);
            json(coding::coding_write_file(path, content, create_dirs).await?)
        }
        "coding_edit_file" => {
            args!(path: String, edits: Vec<coding::FileEdit>, replace_all: Option<bool>);
            json(coding::coding_edit_file(path, edits, replace_all).await?)
        }
        "coding_run_command" => {
            args!(command: String, cwd: Option<String>, timeout_sec: Option<u64>, run_id: Option<String>);
            json(coding::coding_run_command(command, cwd, timeout_sec, run_id).await?)
        }
        "coding_kill_command" => {
            args!(run_id: String);
            json(coding::coding_kill_command(run_id)?)
        }
        _ => (
            StatusCode::NOT_FOUND,
            Json(json!({"error":format!("未知核心命令：{command}")})),
        )
            .into_response(),
    })
}
async fn pick_workspace_folder() -> Result<Option<String>, String> {
    #[cfg(windows)]
    {
        let folder = rfd::AsyncFileDialog::new()
            .set_title("选择或新建 Ekaki 项目文件夹")
            .pick_folder()
            .await;
        Ok(folder.map(|folder| folder.path().to_string_lossy().into_owned()))
    }
    #[cfg(not(windows))]
    Err("当前平台暂未接入原生项目文件夹选择。".into())
}
