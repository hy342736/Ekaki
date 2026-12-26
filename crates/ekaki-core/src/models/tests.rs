use super::*;

#[test]
fn ignores_parent_folder_names_when_inferring_the_checkpoint_family() {
    for name in ["SDXL/unknown.safetensors", "illustrious\\unknown.safetensors"] {
        assert_eq!(detect_profile(None, name).unwrap(), "_base_tags");
    }
}

#[test]
fn distinguishes_animagine_from_anima_in_saved_workflow_filenames() {
    assert_eq!(
        detect_profile(None, "animagineXL40_v4Opt.safetensors").unwrap(),
        "sdxl_base"
    );
    assert_eq!(
        detect_profile(None, "waiANIMA_v10Base10.safetensors").unwrap(),
        "anima"
    );
}

#[tokio::test]
async fn anima_recommends_variant_settings_and_preserves_user_tags() {
    for (model, steps, cfg, scores) in [
        ("turbo/anima-base.safetensors", 35, 4.0, true),
        ("Anima-Turbo.safetensors", 10, 1.0, true),
        ("anima-aesthetic.safetensors", 35, 4.0, false),
    ] {
        let result = compile_model_recipe(CompileModelRequest {
            model: model.into(),
            model_kind: ModelKind::Unet,
            install_path: String::new(),
            profile_override: None,
            positive: "Blue_Ribbon_v2".into(),
            negative: String::new(),
        })
        .await
        .unwrap();
        let params = &result.profile.recommended_params;
        assert_eq!((params.steps, params.cfg), (steps, cfg));
        assert_eq!(result.prompt.negative.contains("score_"), scores);
        assert_eq!(result.prompt.positive, "Blue_Ribbon_v2");
        let manual = compile_prompt(&result.profile, "", "score_2");
        assert_eq!(manual.negative, "score_2");
    }
}

#[test]
fn compiles_an_illustrious_prompt_with_inherited_parameters() {
    let profile = load_profile("illustrious_xl").unwrap();
    let draft = compile_prompt(&profile, "1girl, best quality, rainy street", "");

    assert_eq!(
        draft.positive,
        "masterpiece, best quality, newest, absurdres, 1girl, rainy street"
    );
    assert!(draft.negative.contains("bad anatomy"));
    assert_eq!(profile.recommended_params.scheduler, "normal");
    assert_eq!(profile.recommended_params.cfg, 5.5);
}

#[test]
fn identifies_a_renamed_flux_model_from_its_safetensors_header() {
    let header = br#"{"double_blocks.0.img_attn.norm.key_norm.scale":{"dtype":"F32","shape":[1],"data_offsets":[0,4]}}"#;
    let path =
        std::env::temp_dir().join(format!("ekaki-model-{}.safetensors", uuid::Uuid::new_v4()));
    let bytes = [
        (header.len() as u64).to_le_bytes().as_slice(),
        header,
        &[0; 4],
    ]
    .concat();
    std::fs::write(&path, bytes).unwrap();
    let detected = detect_profile(Some(&path), "renamed.safetensors");
    std::fs::remove_file(path).unwrap();

    assert_eq!(detected.unwrap(), "flux_dev");
    let profile = load_profile("flux_dev").unwrap();
    let draft = compile_prompt(&profile, "A quiet street, light rain.", "text");
    assert_eq!(draft.positive, "A quiet street, light rain.");
    assert_eq!(draft.negative, "");
}

#[tokio::test]
async fn changing_the_prompt_dialect_preserves_the_detected_model_profile() {
    for (model, kind, dialect, detected) in [
        (
            "illustrious-xl.safetensors",
            ModelKind::Checkpoint,
            "_base_tags",
            "illustrious_xl",
        ),
        (
            "anima-base.safetensors",
            ModelKind::Unet,
            "sdxl_base",
            "anima",
        ),
    ] {
        let compiled = compile_model_recipe(CompileModelRequest {
            model: model.into(),
            model_kind: kind,
            install_path: String::new(),
            profile_override: Some(dialect.into()),
            positive: "white lilies".into(),
            negative: String::new(),
        })
        .await
        .unwrap();
        assert_eq!(compiled.profile.id, dialect);
        assert_eq!(compiled.detected_profile_id, detected);
    }
}

#[test]
fn lists_matching_anima_loras_by_purpose_and_flags_conflicting_metadata() {
    use serde_json::json;
    use std::fs;

    let root = std::env::temp_dir().join(format!("ekaki-loras-{}", uuid::Uuid::new_v4()));
    for directory in [
        "models/diffusion_models",
        "models/loras/画风",
        "models/loras/角色",
    ] {
        fs::create_dir_all(root.join(directory)).unwrap();
    }
    let write = |relative: &str, header: serde_json::Value, size: usize| {
        let header = serde_json::to_vec(&header).unwrap();
        let mut file = (header.len() as u64).to_le_bytes().to_vec();
        file.extend(header);
        file.resize(file.len() + size, 0);
        fs::write(root.join(relative), file).unwrap();
    };
    write(
        "models/diffusion_models/renamed.safetensors",
        json!({
            "net.llm_adapter.blocks.0.cross_attn.q_proj.weight": {"dtype":"F32","shape":[1],"data_offsets":[0,4]},
            "net.blocks.0.cross_attn.k_proj.weight": {"dtype":"F32","shape":[3,2],"data_offsets":[4,28]}
        }),
        28,
    );
    let lora = json!({
        "__metadata__": {
            "modelspec.description": "Soft watercolor edges",
            "modelspec.trigger_phrase": "watercolor wash"
        },
        "lora_unet_blocks_0_cross_attn_k_proj.lora_down.weight": {"dtype":"F32","shape":[1,2],"data_offsets":[0,8]},
        "lora_unet_blocks_0_cross_attn_k_proj.lora_up.weight": {"dtype":"F32","shape":[3,1],"data_offsets":[8,20]}
    });
    write("models/loras/画风/unnamed.safetensors", lora.clone(), 20);
    let mut conflict = lora;
    conflict["__metadata__"] = json!({
        "modelspec.architecture": "stable-diffusion-v1/lora",
        "ss_base_model_version": "anima"
    });
    write("models/loras/角色/conflict.safetensors", conflict, 20);

    let inventory = super::lora_library::scan_local_loras(
        "unet::renamed.safetensors".into(),
        Some(root.to_str().unwrap()),
        None,
        vec![
            "画风/unnamed.safetensors".into(),
            "角色/conflict.safetensors".into(),
            "extra/unknown.safetensors".into(),
        ],
    );
    let inventory = serde_json::to_value(inventory).unwrap();
    fs::rename(root.join("models/loras"), root.join("registered-loras")).unwrap();
    let directories = std::collections::HashMap::from([
        (
            "loras".into(),
            vec![root.join("models/loras"), root.join("registered-loras")],
        ),
        (
            "diffusion_models".into(),
            vec![root.join("models/diffusion_models")],
        ),
    ]);
    let registered = super::lora_library::scan_local_loras(
        "unet::renamed.safetensors".into(),
        None,
        Some(&directories),
        vec![
            "画风/unnamed.safetensors".into(),
            "角色/conflict.safetensors".into(),
            "extra/unknown.safetensors".into(),
        ],
    );
    fs::remove_dir_all(root).unwrap();
    assert_eq!(serde_json::to_value(registered).unwrap(), inventory);
    assert_eq!(
        inventory["groups"]["style"][0]["filename"],
        "画风/unnamed.safetensors"
    );
    assert_eq!(inventory["groups"]["character"], json!([]));
    let style = &inventory["groups"]["style"][0];
    assert_eq!(style["detected_effect"], "Soft watercolor edges");
    assert_eq!(style["detected_trigger_words"], "watercolor wash");
    assert_eq!(style["profile"]["source"], serde_json::Value::Null);
    assert_eq!(inventory["pending"][0]["reason"], "conflicting_metadata");
    assert_eq!(inventory["pending"][1]["reason"], "unreadable_header");
    assert_eq!(inventory["pending"][1]["detected_effect"], "");
}

#[test]
fn lists_krea2_loras_by_weight_mapping_and_rejects_a_mismatched_shape() {
    use serde_json::{json, Map, Value};
    use std::fs;

    let root = std::env::temp_dir().join(format!("ekaki-krea-loras-{}", uuid::Uuid::new_v4()));
    let models = root.join("models/diffusion_models");
    let loras = root.join("models/loras/画风");
    fs::create_dir_all(&models).unwrap();
    fs::create_dir_all(&loras).unwrap();
    let write = |path: std::path::PathBuf, tensors: &[(&str, [usize; 2])], meta: Value| {
        let mut header = Map::new();
        let mut offset = 0;
        for (name, shape) in tensors {
            let end = offset + shape[0] * shape[1] * 4;
            header.insert(
                (*name).into(),
                json!({"dtype":"F32","shape":shape,"data_offsets":[offset,end]}),
            );
            offset = end;
        }
        header.insert("__metadata__".into(), meta);
        let header = serde_json::to_vec(&header).unwrap();
        let mut bytes = (header.len() as u64).to_le_bytes().to_vec();
        bytes.extend(header);
        bytes.resize(bytes.len() + offset, 0);
        fs::write(path, bytes).unwrap();
    };
    write(
        models.join("renamed.safetensors"),
        &[
            ("model.diffusion_model.txtfusion.projector.weight", [2, 3]),
            ("model.diffusion_model.blocks.0.attn.wk.weight", [3, 4]),
            (
                "model.diffusion_model.txtfusion.layerwise_blocks.0.attn.wo.weight",
                [3, 4],
            ),
            ("model.diffusion_model.last.linear.weight", [3, 4]),
        ],
        json!({}),
    );
    for (filename, stem, down, up, output, metadata) in [
        (
            "native",
            "diffusion_model.blocks.0.attn.wk",
            "A",
            "B",
            3,
            json!({}),
        ),
        (
            "kohya",
            "lora_unet_blocks_0_attn_wk",
            "down",
            "up",
            3,
            json!({"modelspec.architecture":"Krea-2/lora","ss_base_model_version":"krea2"}),
        ),
        (
            "diffusers",
            "transformer.text_fusion.layerwise_blocks.0.attn.to_out.0",
            "A",
            "B",
            3,
            json!({}),
        ),
        (
            "last",
            "transformer.final_layer.linear",
            "A",
            "B",
            3,
            json!({}),
        ),
        (
            "wrong",
            "transformer.transformer_blocks.0.attn.to_k",
            "A",
            "B",
            5,
            json!({"ss_base_model_version":"krea2"}),
        ),
        (
            "conflict",
            "transformer.transformer_blocks.0.attn.to_k",
            "A",
            "B",
            3,
            json!({"modelspec.architecture":"anima/lora"}),
        ),
    ] {
        write(
            loras.join(format!("{filename}.safetensors")),
            &[
                (&format!("{stem}.lora_{down}.weight"), [1, 4]),
                (&format!("{stem}.lora_{up}.weight"), [output, 1]),
            ],
            metadata,
        );
    }
    let result = super::lora_library::scan_local_loras(
        "unet::renamed.safetensors".into(),
        Some(root.to_str().unwrap()),
        None,
        ["native", "kohya", "diffusers", "last", "wrong", "conflict"]
            .map(|name| format!("画风/{name}.safetensors"))
            .to_vec(),
    );
    fs::remove_dir_all(root).unwrap();
    let result = serde_json::to_value(result).unwrap();
    assert_eq!(result["groups"]["style"].as_array().unwrap().len(), 4);
    assert_eq!(result["pending"][0]["reason"], "unverified_weights");
    assert_eq!(result["pending"][1]["reason"], "conflicting_metadata");
}

#[test]
fn classifies_remote_cloud_loras_by_family_when_lora_dir_is_not_local() {
    use std::collections::HashMap;
    use std::path::PathBuf;

    let directories = HashMap::from([(
        "loras".into(),
        vec![PathBuf::from("/data/krea/ComfyUI/models/loras")],
    )]);
    let result = super::lora_library::scan_local_loras(
        "unet::krea2_turbo_fp8_scaled.safetensors".into(),
        None,
        Some(&directories),
        vec![
            "krea2/二次元画风/style_a.safetensors".into(),
            "krea2/光影加强/light_b.safetensors".into(),
            "krea2/增强/enh_c.safetensors".into(),
            "anima/画风/foreign.safetensors".into(),
            "misc/plain.safetensors".into(),
        ],
    );
    let result = serde_json::to_value(result).unwrap();
    assert_eq!(result["groups"]["style"].as_array().unwrap().len(), 1);
    assert_eq!(result["groups"]["lighting"].as_array().unwrap().len(), 1);
    assert_eq!(result["groups"]["other"].as_array().unwrap().len(), 1);
    assert_eq!(
        result["other_models"][0]["filename"],
        "anima/画风/foreign.safetensors"
    );
    assert_eq!(result["pending"][0]["filename"], "misc/plain.safetensors");
    assert_eq!(result["pending"][0]["reason"], "remote_unverified");
}
