use super::*;
use serde_json::json;

#[test]
fn shares_and_updates_a_chinese_card_without_changing_the_cover() {
    let mut cover = Vec::new();
    let mut encoder = png::Encoder::new(&mut cover, 1, 1);
    encoder.set_color(png::ColorType::Rgba);
    encoder
        .add_text_chunk("prompt".into(), "private".into())
        .unwrap();
    encoder
        .add_itxt_chunk("workflow".into(), "private".into())
        .unwrap();
    encoder
        .add_ztxt_chunk("notes".into(), "private".into())
        .unwrap();
    encoder
        .write_header()
        .unwrap()
        .write_image_data(&[33, 150, 242, 255])
        .unwrap();
    let card = json!({
        "schema_version": "1.0",
        "type": "character",
        "id": "char_lily_01",
        "name": "海蓝百合 🪷",
        "trigger_word": "ekaki_lily",
        "appearance_tags": ["white hair", "紫瞳"],
        "negative_avoid": ["short hair"],
        "loras": [],
        "reference_images": [],
        "recommended_profile": "illustrious_xl"
    });
    let png = encode_card(&cover, &serde_json::from_value(card.clone()).unwrap()).unwrap();
    let read = decode_card(&png).unwrap();
    assert_eq!(serde_json::to_value(read).unwrap(), card);

    let mut edited_card = card;
    edited_card["name"] = json!("雪百合");
    let replaced =
        encode_card(&png, &serde_json::from_value(edited_card.clone()).unwrap()).unwrap();
    assert_eq!(
        serde_json::to_value(decode_card(&replaced).unwrap()).unwrap(),
        edited_card
    );
    let mut reader = png::Decoder::new(Cursor::new(&replaced))
        .read_info()
        .unwrap();
    let mut rgba = [0; 4];
    reader.next_frame(&mut rgba).unwrap();
    assert_eq!(rgba, [33, 150, 242, 255]);
    let chunks = &reader.info().uncompressed_latin1_text;
    assert_eq!(
        chunks
            .iter()
            .filter(|chunk| chunk.keyword == "ekaki_card_v1")
            .count(),
        1
    );
    assert_eq!(chunks.len(), 1);
    assert!(reader.info().utf8_text.is_empty());
    assert!(reader.info().compressed_latin1_text.is_empty());
    assert_eq!(
        read_png(&cover).unwrap().info().uncompressed_latin1_text[0].text,
        "private"
    );
}

#[test]
fn saves_a_shot_as_a_portable_card_and_deletes_it_by_id() {
    let dir = std::env::temp_dir().join(format!("ekaki-cards-{}", uuid::Uuid::new_v4()));
    let mut shot = Vec::new();
    let mut encoder = png::Encoder::new(&mut shot, 1, 1);
    encoder.set_color(png::ColorType::Rgb);
    encoder
        .write_header()
        .unwrap()
        .write_image_data(&[8, 13, 21])
        .unwrap();
    let mut card = json!({
        "schema_version": "1.0",
        "type": "style",
        "id": "../style",
        "name": "云层",
        "trigger_word": "cloudy",
    });
    let asset = save_shot_card(&dir, serde_json::from_value(card.clone()).unwrap(), &shot).unwrap();
    let path = card_path(&dir, "../style");
    let saved_png = fs::read(&path).unwrap();
    let mut edited = card.clone();
    edited["name"] = json!("本地修改");
    save_shot_card(&dir, serde_json::from_value(edited).unwrap(), &shot).unwrap();
    let before = fs::read(&path).unwrap();
    let preview = inspect_creation(&dir, &saved_png).unwrap();
    assert_eq!(preview.existing_name.as_deref(), Some("本地修改"));
    let mut incoming = preview.card.unwrap();
    assert_eq!(incoming.name, "云层");
    incoming.id = uuid::Uuid::new_v4().to_string();
    let copy_id = incoming.id.clone();
    save_shot_card(&dir, incoming, &saved_png).unwrap();
    assert_eq!(fs::read(&path).unwrap(), before);
    delete_card(&dir, &copy_id).unwrap();
    save_shot_card(&dir, decode_card(&saved_png).unwrap(), &saved_png).unwrap();
    assert_eq!(STANDARD.decode(&asset.cover_base64).unwrap(), saved_png);
    assert_eq!(decode_card(&saved_png).unwrap().name, "云层");
    let mut reader = png::Decoder::new(Cursor::new(&saved_png))
        .read_info()
        .unwrap();
    let mut pixels = [0; 3];
    reader.next_frame(&mut pixels).unwrap();
    assert_eq!(pixels, [8, 13, 21]);

    card["trigger_word"] = json!("");
    assert!(save_shot_card(&dir, serde_json::from_value(card).unwrap(), &shot).is_err());
    assert_eq!(fs::read(&path).unwrap(), saved_png);
    assert_eq!(delete_card(&dir, "   ").unwrap_err(), "卡片 ID 不能为空。");
    delete_card(&dir, "../style").unwrap();
    assert!(!path.exists());
    assert_eq!(
        delete_card(&dir, "../style").unwrap_err(),
        "要删除的卡片已不存在。"
    );
    fs::remove_dir(dir).unwrap();
}

#[test]
fn detects_both_workflow_and_card_without_rewriting_legacy_png() {
    let mut legacy = Vec::new();
    let mut encoder = png::Encoder::new(&mut legacy, 1, 1);
    encoder
        .add_text_chunk(
            KEYWORD.into(),
            r#"{"schema_version":"1.0","type":"style","id":"a","name":"Sky","trigger_word":"sky"}"#
                .into(),
        )
        .unwrap();
    let graph = r#"{"1":{"class_type":"KSampler","inputs":{"seed":9007199254740993}}}"#;
    encoder
        .add_itxt_chunk("prompt".into(), graph.into())
        .unwrap();
    encoder
        .write_header()
        .unwrap()
        .write_image_data(&[1])
        .unwrap();
    let dir = std::env::temp_dir().join(uuid::Uuid::new_v4().to_string());
    let opened = inspect_creation(&dir, &legacy).unwrap();
    assert_eq!(opened.workflow_json.as_deref(), Some(graph));
    let clean = encode_card(&legacy, &opened.card.unwrap()).unwrap();
    assert!(inspect_creation(&dir, &clean)
        .unwrap()
        .workflow_json
        .is_none());
    assert_eq!(decode_card(&clean).unwrap().name, "Sky");
    assert!(!dir.exists());
}

#[tokio::test]
async fn resolve_card_lora_matches_remote_linux_path_when_local_file_is_absent() {
    let missing_root = std::env::temp_dir().join(format!("ekaki-missing-{}", uuid::Uuid::new_v4()));
    let binding = CardLora {
        filename: r"krea2\二次元画风\Krea2Rella_c1-st8000.safetensors".into(),
        sha256: Some("0".repeat(64)),
        autov2: None,
        civitai_url: None,
        base_family: None,
        default_weight: 0.65,
    };
    let available = vec![
        "krea2/other.safetensors".into(),
        "krea2/Krea2Rella_c1-st8000.safetensors".into(),
    ];
    let resolved = resolve_card_lora(missing_root.to_string_lossy().into(), available, vec![binding])
        .await
        .unwrap()
        .expect("should match remote linux path by basename when local file does not exist");
    assert_eq!(resolved.filename, "krea2/Krea2Rella_c1-st8000.safetensors");
    assert_eq!(resolved.weight, 0.65);
}

#[tokio::test]
async fn resolve_card_lora_rejects_local_file_with_mismatched_sha256() {
    let root = std::env::temp_dir().join(format!("ekaki-lora-hash-{}", uuid::Uuid::new_v4()));
    let lora_dir = root.join("models").join("loras").join("krea2");
    fs::create_dir_all(&lora_dir).unwrap();
    fs::write(lora_dir.join("Krea2Rella_c1-st8000.safetensors"), b"actual-bytes").unwrap();
    let binding = CardLora {
        filename: r"krea2\Krea2Rella_c1-st8000.safetensors".into(),
        sha256: Some("f".repeat(64)),
        autov2: None,
        civitai_url: None,
        base_family: None,
        default_weight: 0.5,
    };
    let available = vec!["krea2/Krea2Rella_c1-st8000.safetensors".into()];
    let resolved = resolve_card_lora(root.to_string_lossy().into(), available, vec![binding])
        .await
        .unwrap();
    let _ = fs::remove_dir_all(&root);
    assert!(resolved.is_none());
}

#[tokio::test]
async fn resolve_card_lora_matches_across_subdirectories_without_hash() {
    let missing_root = std::env::temp_dir().join(format!("ekaki-nohash-{}", uuid::Uuid::new_v4()));
    let binding = CardLora {
        filename: r"krea2\二次元画风\kieed_v1_epoch20.safetensors".into(),
        sha256: None,
        autov2: None,
        civitai_url: None,
        base_family: None,
        default_weight: 0.4,
    };
    let available = vec!["krea2/kieed_v1_epoch20.safetensors".into()];
    let resolved = resolve_card_lora(missing_root.to_string_lossy().into(), available, vec![binding])
        .await
        .unwrap()
        .expect("should match across subdirs and path separators without hash");
    assert_eq!(resolved.filename, "krea2/kieed_v1_epoch20.safetensors");
    assert_eq!(resolved.weight, 0.4);
}
