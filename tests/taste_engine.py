"""Regression suite for Ekaki Aesthetic Self-Evolution Engine, Per-Session LoRA Isolation,
Auto-Creation 3 Modes Redesign, Adjustment Chat Sync, and Retry Countdown Feedback."""
import json
import os
import sqlite3
import sys
from playwright.sync_api import expect, sync_playwright
from lora_mix import install_fixture


REAL_DB = os.environ.get("EKAKI_REAL_DB") or os.path.join(
    os.environ.get("APPDATA", ""), "dev.ekaki.studio", "studio.sqlite3"
)


def load_real_gallery_readonly():
    if not REAL_DB or not os.path.isfile(REAL_DB):
        return None
    uri = f"file:{REAL_DB.replace(chr(92), '/')}?mode=ro"
    conn = sqlite3.connect(uri, uri=True)
    rows = conn.execute("SELECT data FROM gallery").fetchall()
    conn.close()
    return [json.loads(r[0]) for r in rows]


def verify(page):
    install_fixture(page)
    button = lambda name: page.get_by_role("button", name=name, exact=True)

    # 1. Per-session independent LoRA isolation across new session, switch, workflow change & carry-over.
    page.evaluate("""() => {
      const s = store.getState();
      window.sessA = s.activeSessionId;
      s.setLoraMix([
        {filename:'rin.safetensors', weight:0.65, locked:true, enabled:true, category:'character'},
        {filename:'wash.safetensors', weight:0.45, locked:true, enabled:true, category:'style'},
      ], true);
      s.createNewSession();
      window.sessB = store.getState().activeSessionId;
    }""")
    assert page.evaluate("store.getState().selectedLoras.length === 0 && store.getState().autoLoras === true"), "New session leaked LoRAs!"
    page.evaluate("""() => {
      store.getState().setLoraMix([{filename:'sun.safetensors', weight:0.3, locked:false, enabled:true, category:'lighting'}], false);
      store.getState().selectSession(sessA);
    }""")
    assert page.evaluate("store.getState().selectedLoras.length === 2 && store.getState().selectedLoras[0].filename === 'rin.safetensors'"), "Session A lost its LoRA mix!"
    page.evaluate("store.getState().selectSession(sessB)")
    assert page.evaluate("store.getState().selectedLoras.length === 1 && store.getState().selectedLoras[0].filename === 'sun.safetensors' && store.getState().autoLoras === false"), "Session B lost its LoRA mix!"
    assert page.evaluate("!store.getState().projects[0].pinnedContext?.loras?.length"), "Workspace pinnedContext must NOT store session LoRAs!"
    print("PASS per-session independent LoRA isolation")

    # 2. Offline replay against optional local gallery database (READ-ONLY) using actual TS engines.
    real_shots = load_real_gallery_readonly()
    if real_shots:
        replay = page.evaluate("""async (shots) => {
      const { computeTasteFeatureStats, aestheticAdvice } = await import('/src/lib/aestheticMemory.ts');
      const { allocateExploreSlots } = await import('/src/lib/autoCreationEngine.ts');
      const { computeLoraSweetSpots } = await import('/src/lib/loraTasteEngine.ts');
      const summary = computeTasteFeatureStats(shots, [], { useDecay: false });
      const overhead = summary.stats.find(s => s.key === 'camera_angle' && s.value === 'overhead');
      const eye = summary.stats.find(s => s.key === 'camera_angle' && s.value === 'eye');
      const upper = summary.stats.find(s => s.key === 'shot_size' && s.value === 'upper_body');
      const backlight = summary.stats.find(s => s.key === 'light_type' && s.value === 'backlight_rim');
      const golden = summary.stats.find(s => s.key === 'time_of_day' && s.value === 'golden');
      const pastel = summary.stats.find(s => s.key === 'hue_family' && s.value === 'pastel');
      const advice = aestheticAdvice(shots, []);
      const sweet = computeLoraSweetSpots(shots, []);

      // Chronological oldest -> newest 70/30 AUC check: EB-Lift log-odds vs raw positive count baseline, plus combined + LoRA EB.
      const shotTs = (s) => {
        const m = /^shot_(\\d+)_/.exec(s.id || '');
        return m ? Number(m[1]) : 0;
      };
      const rated = shots
        .filter(s => s.rating && s.status !== 'generating' && !s.recipe?.refinement)
        .sort((a, b) => shotTs(a) - shotTs(b));
      const split = Math.floor(rated.length * 0.7);
      const train = rated.slice(0, split);
      const test = rated.slice(split);
      const trainSummary = computeTasteFeatureStats(train, [], { useDecay: false, priorStrength: 8 });
      const ebLogOdds = new Map(trainSummary.stats.map(st => {
        const p = Math.min(0.99, Math.max(0.01, st.pEb));
        const p0 = Math.min(0.99, Math.max(0.01, st.p0));
        return [st.token, Math.log(p / (1 - p)) - Math.log(p0 / (1 - p0))];
      }));
      const rawCounts = new Map();
      const { extractAllVocabFeatures } = await import('/src/lib/tasteVocab.ts');
      for (const s of train) {
        if (s.rating >= 4 && s.status !== 'dropped') {
          for (const h of extractAllVocabFeatures((s.recipe?.positive || '') + ' ' + (s.recipe?.style || ''))) {
            const t = h.key + '=' + h.value;
            rawCounts.set(t, (rawCounts.get(t) || 0) + 1);
          }
        }
      }
      const trainPos = train.filter(s => s.rating >= 4 && s.status !== 'dropped').length;
      const trainP0 = Math.min(0.99, Math.max(0.01, trainPos / Math.max(1, train.length)));
      const loraPos = new Map();
      const loraBase = new Map();
      for (const s of train) {
        const isPos = s.rating >= 4 && s.status !== 'dropped';
        for (const l of (s.recipe?.loras || [])) {
          if (!l.enabled || !l.weight) continue;
          const map = isPos ? loraPos : loraBase;
          map.set(l.filename, (map.get(l.filename) || 0) + 1);
        }
      }
      const loraEb = new Map();
      for (const fn of new Set([...loraPos.keys(), ...loraBase.keys()])) {
        const kp = loraPos.get(fn) || 0;
        const kb = loraBase.get(fn) || 0;
        const pEb = (kp + 5 * trainP0) / (kp + kb + 5);
        loraEb.set(fn, Math.log(pEb / (1 - pEb)) - Math.log(trainP0 / (1 - trainP0)));
      }
      const scoreAuc = (scoreFn) => {
        const scored = test.map(s => ({
          y: s.rating >= 4 && s.status !== 'dropped' ? 1 : 0,
          score: scoreFn(s),
        }));
        const pos = scored.filter(x => x.y === 1);
        const neg = scored.filter(x => x.y === 0);
        if (!pos.length || !neg.length) return 0.5;
        let wins = 0;
        for (const p of pos) for (const n of neg) {
          if (p.score > n.score) wins += 1;
          else if (p.score === n.score) wins += 0.5;
        }
        return wins / (pos.length * neg.length);
      };
      const featEbScore = s => {
        const hits = extractAllVocabFeatures((s.recipe?.positive || '') + ' ' + (s.recipe?.style || ''));
        if (!hits.length) return 0;
        return hits.reduce((acc, h) => acc + (ebLogOdds.get(h.key + '=' + h.value) || 0), 0) / hits.length;
      };
      const loraEbScore = s => {
        const ls = (s.recipe?.loras || []).filter(l => l.enabled && l.weight);
        if (!ls.length) return 0;
        return ls.reduce((acc, l) => acc + (loraEb.get(l.filename) || 0), 0) / ls.length;
      };
      const ebAuc = scoreAuc(featEbScore);
      const loraAuc = scoreAuc(loraEbScore);
      const combinedAuc = scoreAuc(s => featEbScore(s) + loraEbScore(s));
      const rawAuc = scoreAuc(s => {
        const hits = extractAllVocabFeatures((s.recipe?.positive || '') + ' ' + (s.recipe?.style || ''));
        if (!hits.length) return 0;
        return hits.reduce((acc, h) => acc + (rawCounts.get(h.key + '=' + h.value) || 0), 0) / hits.length;
      });

      // Synthetic 3 pos / 0 base rare word must NOT be classified prefer.
      const synth = [
        ...Array.from({length: 20}, (_, i) => ({
          id: 'b' + i, sessionId: 's', round: i, title: '', imageUrl: '', modelShort: '',
          width: 1024, height: 1024, durationSec: 1, status: 'neutral', rating: i < 8 ? 4 : 3,
          recipe: { positive: 'eye level, upper body' },
        })),
        ...Array.from({length: 3}, (_, i) => ({
          id: 'r' + i, sessionId: 's', round: 30 + i, title: '', imageUrl: '', modelShort: '',
          width: 1024, height: 1024, durationSec: 1, status: 'kept', rating: 5,
          recipe: { positive: 'fisheye lens' },
        })),
      ];
      const synthStats = computeTasteFeatureStats(synth, [], { useDecay: false });
      const rare = synthStats.stats.find(s => s.key === 'lens_fov' && s.value === 'fisheye');

      // 50-shot allocateExploreSlots diversity verification.
      const slots = allocateExploreSlots([], 50, { mode: 'explore' });
      const camCounts = {};
      const sizeCounts = {};
      let consecRepeat = 0;
      for (let i = 0; i < slots.length; i++) {
        const ca = slots[i].slots.camera_angle;
        const ss = slots[i].slots.shot_size;
        camCounts[ca] = (camCounts[ca] || 0) + 1;
        sizeCounts[ss] = (sizeCounts[ss] || 0) + 1;
        if (i > 0 && (slots[i-1].slots.camera_angle === ca || slots[i-1].slots.shot_size === ss)) consecRepeat++;
      }
      const maxCamShare = Math.max(...Object.values(camCounts)) / 50;
      const maxSizeShare = Math.max(...Object.values(sizeCounts)) / 50;
      const fullWide = (sizeCounts.full_body || 0) + (sizeCounts.wide_env || 0);
      const eyeCount = camCounts.eye || 0;
      const upperCount = sizeCounts.upper_body || 0;

      return {
        totalShots: shots.length, totalRated: summary.totalRated,
        overhead, eye, upper, backlight, golden, pastel, advice, sweetCount: sweet.length,
        ebAuc: Number(ebAuc.toFixed(4)), rawAuc: Number(rawAuc.toFixed(4)),
        loraAuc: Number(loraAuc.toFixed(4)), combinedAuc: Number(combinedAuc.toFixed(4)),
        rareVerdict: rare?.verdict,
        maxCamShare, maxSizeShare, fullWide, eyeCount, upperCount, consecRepeat,
      };
        }""", real_shots)
        print("REAL_REPLAY:", json.dumps(replay, ensure_ascii=False))
        assert replay["totalShots"] > 0 and replay["totalRated"] > 0, replay
        for key in ("overhead", "eye", "upper", "backlight", "golden", "pastel"):
            item = replay[key]
            assert item is not None, f"{key} missing"
            assert item["verdict"] in ("prefer", "avoid", "unknown"), f"{key} bad verdict: {item}"
            assert item["ebLift"] > 0 and item["nEff"] > 0, f"{key} non-positive stats: {item}"
            assert item["ci90"][0] - 1e-3 <= item["ebLift"] <= item["ci90"][1] + 1e-3, f"{key} ci90 mismatch: {item}"
        assert replay["sweetCount"] > 0, replay
        for auc_key in ("rawAuc", "ebAuc", "loraAuc", "combinedAuc"):
            assert 0.0 <= replay[auc_key] <= 1.0, f"{auc_key} out of [0,1]: {replay[auc_key]}"
        assert replay["combinedAuc"] > replay["ebAuc"] and replay["combinedAuc"] > 0.55, replay
        assert replay["rareVerdict"] != "prefer", f"rare 3/0 word leaked: {replay['rareVerdict']}"
        assert replay["maxCamShare"] <= 0.35 and replay["maxSizeShare"] <= 0.35
        assert replay["fullWide"] >= 12 and replay["eyeCount"] <= 15 and replay["upperCount"] <= 15
        assert replay["consecRepeat"] == 0
        print(f"PASS real-DB offline replay ({replay['totalShots']} shots / {replay['totalRated']} rated: rawAuc={replay['rawAuc']}, ebAuc={replay['ebAuc']}, loraAuc={replay['loraAuc']}, combinedAuc={replay['combinedAuc']}, sweetSpots={replay['sweetCount']})")
    else:
        print("SKIP real-DB offline replay (set EKAKI_REAL_DB or provide %APPDATA%/dev.ekaki.studio/studio.sqlite3)")

    # Deterministic synthetic EB-Lift verdict test (independent of live mutating DB).
    synth_check = page.evaluate("""async () => {
      const { computeTasteFeatureStats } = await import('/src/lib/aestheticMemory.ts');
      const makeShot = (id, rating, status, positive, round) => ({
        id, sessionId: 's_det', round, title: '', imageUrl: '', modelShort: '',
        width: 1024, height: 1024, durationSec: 1, status, rating,
        recipe: { positive },
      });
      const shots = [
        ...Array.from({length: 18}, (_, i) => makeShot('ov_' + i, i < 16 ? 5 : 2, i < 16 ? 'kept' : 'dropped', 'overhead view', i)),
        ...Array.from({length: 18}, (_, i) => makeShot('pa_' + i, i < 1 ? 5 : 2, i < 1 ? 'kept' : 'dropped', 'pastel colors', 20 + i)),
        ...Array.from({length: 16}, (_, i) => makeShot('bs_' + i, i < 8 ? 5 : 2, i < 8 ? 'kept' : 'dropped', 'eye level', 40 + i)),
        ...Array.from({length: 3}, (_, i) => makeShot('ra_' + i, 5, 'kept', 'fisheye lens', 60 + i)),
      ];
      const st = computeTasteFeatureStats(shots, [], { useDecay: false });
      return {
        overhead: st.stats.find(s => s.key === 'camera_angle' && s.value === 'overhead'),
        pastel: st.stats.find(s => s.key === 'hue_family' && s.value === 'pastel'),
        rare: st.stats.find(s => s.key === 'lens_fov' && s.value === 'fisheye'),
      };
    }""")
    print("SYNTH_CHECK:", json.dumps(synth_check, ensure_ascii=False))
    assert synth_check["overhead"] and synth_check["overhead"]["verdict"] == "prefer" and synth_check["overhead"]["ebLift"] > 1.15, synth_check
    assert synth_check["pastel"] and synth_check["pastel"]["verdict"] == "avoid" and synth_check["pastel"]["ebLift"] < 0.85, synth_check
    assert synth_check["rare"] and synth_check["rare"]["verdict"] == "unknown", synth_check
    print("PASS deterministic synthetic EB-Lift verdict checks")

    # 3. Test strict axis isolation, defect-only exclusion, triage_delete MNAR, prefix stripping & zero-trust VLM gate.
    unit = page.evaluate("""async () => {
      const { axisWeightForShot, computeTasteFeatureStats, selectMatchedContrastiveSamples } = await import('/src/lib/aestheticMemory.ts');
      const { validateGenomeDiffOps } = await import('/src/lib/studioAgent.ts');
      const { stripCardPrefixes } = await import('/src/lib/tasteVocab.ts');
      const { compileGenomeForMode, syncStatsIntoGenome, evaluateRuleOutcomes } = await import('/src/lib/aestheticGenome.ts');
      const { proposeExploredLoraStack } = await import('/src/lib/loraTasteEngine.ts');

      const compOnly = { id: 'c1', sessionId: 's', round: 1, title: '', imageUrl: '', modelShort: '', width: 1024, height: 1024, durationSec: 1, status: 'kept', rating: 5, likedAs: ['构图'], comfyEndpoint: 'http://127.0.0.1:8188', output: { filename: 'a.png', subfolder: '' }, recipe: { checkpoint: 'krea2.safetensors', positive: 'overhead view', loras: [{ filename: 'style_x.safetensors', weight: 0.6, category: 'style', enabled: true }] } };
      const defectOnly = { id: 'd1', sessionId: 's', round: 2, title: '', imageUrl: '', modelShort: '', width: 1024, height: 1024, durationSec: 1, status: 'dropped', rating: 1, issues: ['局部瑕疵'], recipe: { checkpoint: 'krea2.safetensors', positive: 'full body' } };
      const triageShot = { id: 't1', sessionId: 's', round: 3, title: '', imageUrl: '', modelShort: '', width: 1024, height: 1024, durationSec: 1, status: 'neutral', _deleteReason: 'triage_delete', recipe: { checkpoint: 'krea2.safetensors', positive: 'eye level' } };

      const wCompOnComp = axisWeightForShot(compOnly, 'composition');
      const wCompOnStyle = axisWeightForShot(compOnly, 'style');
      const wDefectOnComp = axisWeightForShot(defectOnly, 'composition');
      const wTriage = axisWeightForShot(triageShot, 'composition');

      const surfaceSamples = selectMatchedContrastiveSamples([compOnly], [], 'surface', 8);
      const compSamples = selectMatchedContrastiveSamples([compOnly], [], 'composition', 8);

      const stripped = stripCardPrefixes('Expressive hand-painted Japanese illustration., pxoc, overhead shot of a cat on a sunny balcony', [{ kind: 'style', triggerWord: '', appearanceTags: ['Expressive hand-painted Japanese illustration.'] }, { kind: 'character', triggerWord: 'pxoc', appearanceTags: [] }]);

      // Zero-trust gate blocks style leakage inside composition pathway!
      const gated = validateGenomeDiffOps([{
        action: 'add', axis: 'composition', kind: 'prefer',
        statementZh: '偏好水彩质感俯拍', promptTokens: ['watercolor', 'overhead'],
        supportingIds: ['c1'], contrastIds: [], rationaleZh: 'leak test',
      }], ['composition', 'character'], compSamples, undefined, { blockedWords: ['style_x'] });

      // Explore mode strips composition preference rules and holds tentative rules in dynamic tail (never frozen prefix).
      const genome = {
        schemaVersion: 1, genomeVersion: 2, parentVersion: 1, checkpointFamily: 'krea2', updatedAt: '', ratedCount: 40, triageDeletedCount: 2,
        clusters: [], loraEnvelopes: [], changelog: [],
        rules: [
          { ruleId: 'r_floor', axis: 'quality', kind: 'floor', statementZh: '线条干净', promptTokens: [], status: 'stable', origin: 'user_explicit', injectionSlot: 'frozen_prefix', allowedModes: ['explore', 'series', 'chat'], evidence: { supportingIds: [], contrastIds: [] }, createdVersion: 1, updatedVersion: 1 },
          { ruleId: 'r_comp', axis: 'composition', kind: 'prefer', statementZh: '偏好俯视', promptTokens: ['overhead'], status: 'stable', origin: 'rust_stats', injectionSlot: 'frozen_prefix', allowedModes: ['explore', 'series', 'chat'], evidence: { supportingIds: [], contrastIds: [] }, createdVersion: 1, updatedVersion: 1 },
          { ruleId: 'r_tent', axis: 'lighting', kind: 'prefer', statementZh: '试探逆光', promptTokens: ['backlit'], status: 'tentative', origin: 'vlm_contrastive', injectionSlot: 'dynamic_tail', allowedModes: ['explore', 'series', 'chat'], evidence: { supportingIds: [], contrastIds: [] }, createdVersion: 1, updatedVersion: 1 },
        ],
      };
      const compiledOn = compileGenomeForMode(genome, 'explore', { rng: () => 0.9, holdoutRate: 0.2 });
      const compiledOff = compileGenomeForMode(genome, 'explore', { rng: () => 0.05, holdoutRate: 0.2 });

      // Single-point mutation respects burn ceiling.
      const explored = proposeExploredLoraStack(
        [{ filename: 'hot.safetensors', name: 'hot', category: 'style', checkpointFamily: 'krea2', buckets: { low: { mu: 0.4, se: 0.1, nEff: 5, failRate: 0, failQ10: 0.1 }, mid: { mu: 0.1, se: 0.1, nEff: 4, failRate: 0.5, failQ10: 0.4 }, high: { mu: -0.8, se: 0.1, nEff: 5, failRate: 0.9, failQ10: 0.6 } }, recommendedRange: [0.15, 0.38], burnCeiling: 0.38, conflictWith: [], status: 'caution', sampleCount: 14 }],
        [{ filename: 'hot.safetensors', category: 'style' }],
        [], [], { forceMutate: true, rng: () => 0.1 },
      );

      // Causal Ridge deconvolution smoke test
      const evalShots = [
        ...Array.from({length: 16}, (_, i) => ({ id: 'on'+i, sessionId: 's', round: i, title: '', imageUrl: '', modelShort: '', width: 1, height: 1, durationSec: 1, status: 'kept', rating: 5, injectedRuleIds: ['r_tent'] })),
        ...Array.from({length: 5}, (_, i) => ({ id: 'off'+i, sessionId: 's', round: 20+i, title: '', imageUrl: '', modelShort: '', width: 1, height: 1, durationSec: 1, status: 'neutral', rating: 3, heldOutRuleIds: ['r_tent'] })),
      ];
      const telemetry = evaluateRuleOutcomes(genome, evalShots, []);

      return {
        wCompOnComp, wCompOnStyle, wDefectOnComp, wTriage,
        surfaceExcluded: surfaceSamples.length === 0,
        compGrayscale: compSamples.length === 1 && compSamples[0].forceGrayscale === true,
        stripped,
        gateBlocked: gated.length === 1 && gated[0].admissionPassed === false && gated[0].admissionChecks.noLoraLeakage === false,
        exploreFrozenClean: compiledOn.frozenPrefixText.includes('线条干净') && !compiledOn.frozenPrefixText.includes('偏好俯视') && !compiledOn.frozenPrefixText.includes('试探逆光'),
        holdoutWorks: compiledOff.heldOutRuleIds.includes('r_tent') && compiledOn.injectedRuleIds.includes('r_tent') && compiledOn.frozenPrefixText === compiledOff.frozenPrefixText,
        burnRespected: explored.selections.every(s => s.weight < 0.38),
        promoteAction: telemetry.find(t => t.ruleId === 'r_tent')?.recommendedAction,
      };
    }""")
    print("UNIT_CHECKS:", json.dumps(unit, ensure_ascii=False))
    assert unit["wCompOnComp"]["weight"] == 1.5 and unit["wCompOnStyle"] is None
    assert unit["wDefectOnComp"] is None and unit["wTriage"] == {"y": 0, "weight": 0.7}
    assert unit["surfaceExcluded"] and unit["compGrayscale"]
    assert unit["stripped"].startswith("overhead shot of a cat")
    assert unit["gateBlocked"]
    assert unit["exploreFrozenClean"] and unit["holdoutWorks"]
    assert unit["burnRespected"]
    assert unit["promoteAction"] == "promote_to_stable"
    print("PASS axis isolation, grayscale flagging, prefix strip, zero-trust gate, holdout cache safety, burn ceiling, Ridge deconvolution")

    # 4. Test Genome UI panel rendering + rollback + pin/disable + retry real countdown & 401 fast-fail.
    page.evaluate("""() => {
      const s = store.getState();
      s.setAestheticGenome({
        schemaVersion: 1, genomeVersion: 1, parentVersion: null, checkpointFamily: 'krea2', updatedAt: new Date().toISOString(),
        ratedCount: 35, triageDeletedCount: 1, clusters: [], loraEnvelopes: [], changelog: [],
        rules: [{ ruleId: 'r_ui_1', axis: 'lighting', kind: 'prefer', statementZh: '偏好冷暖逆光对比', promptTokens: ['rim lighting'], status: 'tentative', origin: 'user_explicit', injectionSlot: 'dynamic_tail', allowedModes: ['explore', 'series', 'chat'], evidence: { supportingIds: [], contrastIds: [] }, createdVersion: 1, updatedVersion: 1 }],
      }, 'init');
      s.openSettingsAt('memory');
    }""")
    expect(page.get_by_role("heading", name="审美基因卡")).to_be_visible()
    expect(page.get_by_text("偏好冷暖逆光对比")).to_be_visible()
    page.get_by_role("button", name="钉选规则").first.click()
    expect(page.get_by_text("已钉选", exact=True)).to_be_visible()
    page.get_by_label("回滚审美基因卡版本").select_option("1")
    expect(page.get_by_text("试探", exact=True)).to_be_visible()
    print("PASS AestheticGenomePanel UI pin & version rollback")

    # 5. Test Adjustment Chat Sync (0-shot in-place vs in-progress segment split)
    page.evaluate("""() => {
      const s = store.getState();
      const runId = 'adj-run-test';
      const userId = 'msg_user_' + runId;
      const asstId = 'msg_auto_' + runId;
      store.setState({
        autoCreationRuns: [{
          id: runId, projectId: s.projects[0].id, sessionId: s.activeSessionId,
          messageId: asstId, messageIds: [asstId], userMessageIds: [userId],
          request: '初始方向', mode: 'explore', count: 10, status: 'paused',
          createdAt: new Date().toISOString(), completedCount: 0, shotIds: [],
          settings: { comfyEndpoint: 'http://127.0.0.1:8188', workflowId: '', checkpoint: 'anima.safetensors', modelKind: 'checkpoint', profileId: 'auto', pipelineMode: 'single_pass', autoLoras: true, selectedLoras: [], removedLoras: [], excludedContext: [], inheritedCardIds: [], cardSnapshot: [] },
        }],
        messages: [
          { id: userId, sessionId: s.activeSessionId, role: 'user', content: '自动创作 · 10 张\\n初始方向', timestamp: '10:00' },
          { id: asstId, sessionId: s.activeSessionId, role: 'assistant', content: '已暂停', timestamp: '10:00', toolSteps: [] },
        ],
      });
      s.updateAutoCreationRun(runId, { request: '零张原地修改方向' });
    }""")
    assert page.evaluate("store.getState().messages.filter(m => m.id.includes('adj-run-test')).length === 2 && store.getState().messages.find(m => m.id === 'msg_user_adj-run-test').content.includes('零张原地修改方向')")
    page.evaluate("""() => {
      store.setState(s => ({
        autoCreationRuns: s.autoCreationRuns.map(r => r.id === 'adj-run-test' ? { ...r, completedCount: 3, currentShotId: 's4' } : r),
      }));
      store.getState().updateAutoCreationRun('adj-run-test', { request: '新分段方向', settings: { width: 1920, height: 1080 } });
    }""")
    assert page.evaluate("""() => {
      const msgs = store.getState().messages.filter(m => m.id.includes('adj-run-test'));
      const run = store.getState().autoCreationRuns.find(r => r.id === 'adj-run-test');
      return msgs.length === 4
        && msgs[1].content.includes('已完成前 4 张')
        && msgs[2].content.includes('第 5 张起生效')
        && msgs[2].content.includes('新分段方向')
        && run.messageId === msgs[3].id
        && run.messageIds.length === 2;
    }""")
    print("PASS adjustment chat sync (0-shot in-place + active segment split)")

    # 6. Test real retryPlanning 1-second countdown + immediate state flip & 401 fast-fail.
    retry_check = page.evaluate("""async () => {
      const { planAutoCreationChecklist } = await import('/src/lib/studioAgent.ts');
      const route = {
        id: 'mock-retry', name: 'Mock', role: 'planner',
        config: { api: 'openai-completions', base_url: 'http://127.0.0.1:9', model: 'fixture', context_window: 16384 },
      };
      const saved = __TAURI_INTERNALS__.invoke;
      const updates = [];
      let attempts = 0;
      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd !== 'fetch_llm_completion') return saved(cmd, args);
        attempts++;
        if (attempts === 1) throw new Error('request timed out');
        const chunk = {
          id: 'r1', object: 'chat.completion.chunk', created: 1, model: 'fixture',
          choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'c1', type: 'function', function: { name: 'creation_checklist', arguments: JSON.stringify({ items: [{ title: 'T1', promptDraft: 'cat', fixedConstraints: '', variableNotes: '' }] }) } }] }, finish_reason: 'tool_calls' }],
        };
        args.channel.onmessage({ type: 'headers', status: 200, content_type: 'text/event-stream' });
        args.channel.onmessage({ type: 'chunk', bytes: new TextEncoder().encode('data: ' + JSON.stringify(chunk) + '\\n\\ndata: [DONE]\\n\\n') });
        args.channel.onmessage({ type: 'done' });
      };
      await planAutoCreationChecklist(route, undefined, [], { request: 'test' }, new AbortController().signal, (msg) => updates.push(msg));
      const transientAttempts = attempts;

      // 401 Unauthorized must fail fast on attempt 1 (never retry 5 times).
      attempts = 0;
      let authErr = '';
      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd !== 'fetch_llm_completion') return saved(cmd, args);
        attempts++;
        throw new Error('401 Unauthorized: invalid api key');
      };
      try {
        await planAutoCreationChecklist(route, undefined, [], { request: 'test' }, new AbortController().signal, () => {});
      } catch (err) {
        authErr = String(err);
      } finally {
        __TAURI_INTERNALS__.invoke = saved;
      }
      return { updates, transientAttempts, authAttempts: attempts, authErr };
    }""")
    print("RETRY_CHECK:", json.dumps(retry_check, ensure_ascii=False))
    assert retry_check["transientAttempts"] == 2
    assert any("1 秒后重试" in u and "请求超时" in u for u in retry_check["updates"])
    assert any("正在进行第 2/5 次重试…" in u and "请求超时" in u for u in retry_check["updates"])
    assert retry_check["authAttempts"] == 1 and "不可自动重试" in retry_check["authErr"]
    print("PASS retryPlanning 1s countdown, retrying state flip, brief reason & 401 fast-fail")

    # 7. Test ShotLightboxModal optional 1-line taste note & removeShots triage_delete archival.
    page.evaluate("""() => {
      const s = store.getState();
      const shot = {
        id: 'note-triage-1', sessionId: s.activeSessionId, round: 1, title: '短评测试图',
        modelShort: 'krea2', status: 'neutral', width: 1024, height: 1024, durationSec: 1.2,
        imageUrl: '/atelier-cover.webp', createdAt: new Date().toISOString(),
        recipe: { checkpoint: 'krea2.safetensors', positive: 'overhead view, sunny courtyard', negative: '', sampler: 'euler', steps: 20, cfg: 4, width: 1024, height: 1024, seed: 42 },
      };
      const unratedFresh = { ...shot, id: 'triage-fresh-2', title: '未评分秒删图' };
      store.setState({ shots: [shot, unratedFresh, ...s.shots], tasteMemories: [] });
      s.openLightbox('note-triage-1');
    }""")
    note_input = page.get_by_label("审美短评")
    expect(note_input).to_be_visible()
    note_input.fill("俯拍空间感很棒")
    note_input.press("Enter")
    assert page.evaluate("store.getState().shots.find(s => s.id === 'note-triage-1')?.note === '俯拍空间感很棒'")
    page.evaluate("""async () => {
      store.getState().closeLightbox();
      await store.getState().removeShots(['note-triage-1', 'triage-fresh-2']);
    }""")
    triage = page.evaluate("""() => {
      const tm = store.getState().tasteMemories;
      return {
        count: tm.length,
        noteMem: tm.find(m => m.id === 'note-triage-1'),
        triageMem: tm.find(m => m.id === 'triage-fresh-2'),
      };
    }""")
    assert triage["noteMem"] and triage["noteMem"]["note"] == "俯拍空间感很棒"
    assert triage["triageMem"] and triage["triageMem"]["deleteReason"] == "triage_delete"
    print("PASS ShotLightboxModal taste note & removeShots triage_delete archival")

    # 8. Test frozen genome prefix inside memoryInstructions & byte-identical unified-prefix explore micro-batch cache!
    cache_check = page.evaluate("""async () => {
      const saved = __TAURI_INTERNALS__.invoke;
      const recorded = [];
      const s = store.getState();
      s.setAestheticGenome({
        schemaVersion: 1, genomeVersion: 1, parentVersion: null, checkpointFamily: 'anima', updatedAt: new Date().toISOString(),
        ratedCount: 40, triageDeletedCount: 0, clusters: [], loraEnvelopes: [], changelog: [],
        rules: [
          { ruleId: 'r_pin_freeze', axis: 'quality', kind: 'floor', statementZh: '冻结质量底线规则', promptTokens: [], status: 'user_pinned', origin: 'user_explicit', injectionSlot: 'frozen_prefix', allowedModes: ['explore', 'series', 'chat'], evidence: { supportingIds: [], contrastIds: [] }, createdVersion: 1, updatedVersion: 1 },
        ],
      }, 'init');
      store.setState({
        excludedContext: [],
        comfyEndpoint: 'http://127.0.0.1:8188',
        selectedComfyWorkflow: '内置：Anima',
        selectedCheckpoint: 'anima.safetensors',
        selectedLoras: [],
        autoLoras: true,
        userPreferences: { system_prompt: '', liked_elements: '', preferred_style: '', default_width: 1024, default_height: 1024, batch_size: 1, favorite_profile: null, default_backend: 'comfy' },
        tasteMemories: [
          ...Array.from({length: 6}, (_, i) => ({
            id: 'tm_sw_' + i, recordedAt: new Date().toISOString(), baseFamily: 'anima',
            status: 'kept', rating: i < 4 ? 5 : 2, width: 1024, height: 1024,
            loras: [{ filename: 'sweet.safetensors', weight: i < 4 ? 0.5 : 1.1, category: 'style', enabled: true }],
          })),
        ],
      });
      __TAURI_INTERNALS__.invoke = async (cmd, args) => {
        if (cmd !== 'fetch_llm_completion') return saved(cmd, args);
        const body = args.request.body;
        recorded.push({
          sys: body.messages[0].content,
          staticInput: body.messages[1].content,
          dynamicInput: body.messages.at(-1).content,
          tools: JSON.stringify(body.tools),
        });
        const dyn = JSON.parse(body.messages.at(-1).content);
        const isMicro = dyn.任务阶段 === 'plan_microbatch';
        const name = isMicro ? 'micro_batch_seeds' : 'compiled_prompt';
        const payload = isMicro
          ? { seeds: dyn.待规划槽位表.map((slot, idx) => ({ slotIndex: slot.slotIndex, scene: '独立场景' + idx, action: '独立动作' + idx, props: ['道具' + idx], mood: '明亮', hook: '钩子' + idx, diffFrom: '不同' })) }
          : { positive: 'explore shot ' + recorded.length, negative: '', steps: 20, cfg: 4, loras: [], concept: { title: '探索' + recorded.length, scene: '场景' + recorded.length, actionProp: '动作' + recorded.length } };
        const chunk = {
          id: 'c' + recorded.length, object: 'chat.completion.chunk', created: 1, model: 'fixture',
          choices: [{ index: 0, delta: { role: 'assistant', tool_calls: [{ index: 0, id: 'call', type: 'function', function: { name, arguments: JSON.stringify(payload) } }] }, finish_reason: 'tool_calls' }],
        };
        args.channel.onmessage({ type: 'headers', status: 200, content_type: 'text/event-stream' });
        args.channel.onmessage({ type: 'chunk', bytes: new TextEncoder().encode('data: ' + JSON.stringify(chunk) + '\\n\\ndata: [DONE]\\n\\n') });
        args.channel.onmessage({ type: 'done' });
      };
      await store.getState().createAutoCreation('统一前缀与冻结基因卡验证', 3, { mode: 'explore' });
      const waitQueued = () => new Promise((res, rej) => {
        const t0 = Date.now();
        const poll = () => {
          const r = store.getState().autoCreationRuns.at(-1);
          if (r?.currentShotId) return res(r);
          if (r?.error) return rej(new Error(r.error));
          if (Date.now() - t0 > 8000) return rej(new Error('timeout waiting for shot'));
          setTimeout(poll, 100);
        };
        poll();
      });
      const r1 = await waitQueued();
      // Finish shot 1 AND mutate tasteMemories + aestheticGenome mid-run!
      store.getState().handleComfyCompleted({ shot_id: r1.currentShotId, prompt_id: 'f1', image_url: '/atelier-cover.webp', folder_type: 'output', filename: 'f1.png', subfolder: '', duration_sec: 1 });
      store.getState().rateShot(r1.currentShotId, 5);
      store.getState().setAestheticGenome({
        ...store.getState().aestheticGenome,
        rules: [
          ...store.getState().aestheticGenome.rules,
          { ruleId: 'r_mid_new', axis: 'lighting', kind: 'prefer', statementZh: '运行中新加规则不得污染前缀', promptTokens: [], status: 'user_pinned', origin: 'user_explicit', injectionSlot: 'frozen_prefix', allowedModes: ['explore', 'series', 'chat'], evidence: { supportingIds: [], contrastIds: [] }, createdVersion: 2, updatedVersion: 2 },
        ],
      }, 'mid_run');
      const waitCompleted1 = () => new Promise((res, rej) => {
        const t0 = Date.now();
        const poll = () => {
          const r = store.getState().autoCreationRuns.at(-1);
          if (r?.completedCount >= 1 && r?.currentShotId) return res(r);
          if (r?.error) return rej(new Error(r.error));
          if (Date.now() - t0 > 8000) return rej(new Error('timeout waiting for shot 2'));
          setTimeout(poll, 100);
        };
        poll();
      });
      const r2 = await waitCompleted1();
      await store.getState().stopAutoCreation(r2.id);
      __TAURI_INTERNALS__.invoke = saved;
      return {
        count: recorded.length,
        hasMicroAndExpand: recorded.some(x => x.dynamicInput.includes('"plan_microbatch"')) && recorded.some(x => x.dynamicInput.includes('"expand_seed"')),
        allSameSys: recorded.every(x => x.sys === recorded[0].sys),
        allSameStatic: recorded.every(x => x.staticInput === recorded[0].staticInput),
        allSameTools: recorded.every(x => x.tools === recorded[0].tools),
        frozenInSys: recorded[0].sys.includes('冻结质量底线规则'),
        midNotInSys: recorded.every(x => !x.sys.includes('运行中新加规则不得污染前缀')),
        noLiveLoraSweetInStatic: recorded.every(x => !x.staticInput.includes('LoRA甜点参考')),
        hasSoftSlotInExpand: recorded.some(x => x.dynamicInput.includes('"构图参考槽位"')) && recorded.every(x => !x.dynamicInput.includes('"本张强制槽位"')),
        noRigidSlotLockInSys: recorded.every(x => !x.sys.includes('禁止修改槽位指定的机位')),
      };
    }""")
    print("CACHE_CHECK:", json.dumps(cache_check, ensure_ascii=False))
    assert cache_check["count"] >= 3
    assert cache_check["hasMicroAndExpand"]
    assert cache_check["allSameSys"] and cache_check["allSameStatic"] and cache_check["allSameTools"]
    assert cache_check["frozenInSys"] and cache_check["midNotInSys"] and cache_check["noLiveLoraSweetInStatic"]
    assert cache_check["hasSoftSlotInExpand"] and cache_check["noRigidSlotLockInSys"]
    print("PASS frozen genome prefix & byte-identical unified-prefix explore micro-batch cache across mid-run rating")

    # 8b. Explore LoRA hygiene: drop dust weights, cap non-locked style LoRAs to 4, preserve locked & explicit multi-stack requests.
    lora_hygiene = page.evaluate("""async () => {
      const { sanitizeExploreLoraPicks } = await import('/src/lib/autoCreationEngine.ts');
      const entries = [
        { filename: 'lock_low.safetensors', category: 'style' },
        { filename: 'char_a.safetensors', category: 'character' },
        { filename: 's1.safetensors', category: 'style' },
        { filename: 's2.safetensors', category: 'style' },
        { filename: 's3.safetensors', category: 'style' },
        { filename: 's4.safetensors', category: 'style' },
        { filename: 's5.safetensors', category: 'style' },
        { filename: 's6.safetensors', category: 'style' },
        { filename: 'dust.safetensors', category: 'style' },
      ];
      const picks = [
        { filename: 'lock_low.safetensors', weight: 0.05 },
        { filename: 'char_a.safetensors', weight: 0.8 },
        { filename: 'dust.safetensors', weight: 0.08 },
        { filename: 's1.safetensors', weight: 0.3 },
        { filename: 's2.safetensors', weight: 0.85 },
        { filename: 's3.safetensors', weight: 0.2 },
        { filename: 's4.safetensors', weight: 0.7 },
        { filename: 's5.safetensors', weight: 0.6 },
        { filename: 's6.safetensors', weight: 0.5 },
        { filename: 'ghost.safetensors', weight: 0.9 },
      ];
      const normal = sanitizeExploreLoraPicks(picks, entries, [{ filename: 'lock_low.safetensors', weight: 0.05 }], '自由探索一张夜景');
      const heavy = sanitizeExploreLoraPicks(picks, entries, [{ filename: 'lock_low.safetensors', weight: 0.05 }], '使用多种lora叠加6个lora');
      return {
        normalNames: normal.map(x => x.filename),
        heavyNames: heavy.map(x => x.filename),
      };
    }""")
    print("LORA_HYGIENE:", json.dumps(lora_hygiene, ensure_ascii=False))
    assert lora_hygiene["normalNames"] == ['lock_low.safetensors', 'char_a.safetensors', 's2.safetensors', 's4.safetensors', 's5.safetensors', 's6.safetensors'], lora_hygiene
    assert lora_hygiene["heavyNames"] == ['lock_low.safetensors', 'char_a.safetensors', 's1.safetensors', 's2.safetensors', 's3.safetensors', 's4.safetensors', 's5.safetensors', 's6.safetensors'], lora_hygiene
    print("PASS explore LoRA hygiene (dust drop, locked preserve, 4-style cap, explicit multi-stack)")

    # 8. Cross-session explore composition diversity: 20 random 50-shot trials hold hard caps,
    # identical priors diverge across sessions, and shot #1 avoids repeating recent cross-session framing.
    div = page.evaluate("""async () => {
      const { allocateExploreSlots, buildCrossSessionExploreLedger } = await import('/src/lib/autoCreationEngine.ts');
      const makeRng = (seed) => {
        let s = seed >>> 0;
        return () => { s = (1664525 * s + 1013904223) >>> 0; return s / 4294967296; };
      };
      let allPass = true;
      let worst = null;
      for (let trial = 1; trial <= 20; trial++) {
        const slots = allocateExploreSlots([], 50, { mode: 'explore', rng: makeRng(trial * 7919) });
        const cam = {}, size = {};
        let consec = 0;
        for (let i = 0; i < slots.length; i++) {
          const ca = slots[i].slots.camera_angle;
          const ss = slots[i].slots.shot_size;
          cam[ca] = (cam[ca] || 0) + 1;
          size[ss] = (size[ss] || 0) + 1;
          if (i > 0 && (slots[i-1].slots.camera_angle === ca || slots[i-1].slots.shot_size === ss)) consec++;
        }
        const maxCam = Math.max(...Object.values(cam)) / 50;
        const maxSize = Math.max(...Object.values(size)) / 50;
        const fullWide = (size.full_body || 0) + (size.wide_env || 0);
        if (maxCam > 0.35 || maxSize > 0.35 || fullWide < 12 || consec > 0) {
          allPass = false;
          worst = { trial, maxCam, maxSize, fullWide, consec };
          break;
        }
      }
      const priors = { camera_angle: { overhead: 0.4 }, shot_size: { wide_env: 0.3 } };
      const seqA = allocateExploreSlots([], 8, { mode: 'explore', priors, rng: makeRng(101) }).map(s => s.slots.camera_angle + ':' + s.slots.shot_size).join(',');
      const seqB = allocateExploreSlots([], 8, { mode: 'explore', priors, rng: makeRng(202) }).map(s => s.slots.camera_angle + ':' + s.slots.shot_size).join(',');
      const foreignShots = [
        { id: 'f1', sessionId: 'other_sess', status: 'kept', recipe: { positive: 'overhead view, wide shot, rooftop', style: 'FOREIGN_SECRET_STYLE' } },
      ];
      const cross = buildCrossSessionExploreLedger(foreignShots, 'curr_sess', 24);
      const firstAfterCross = allocateExploreSlots([], 1, { mode: 'explore', priors, recentCrossSession: cross, rng: makeRng(101) })[0];
      return {
        allPass, worst, diverged: seqA !== seqB,
        noForeignStyleLeak: !JSON.stringify(cross).includes('FOREIGN_SECRET_STYLE'),
        avoidedRecentPair: !(firstAfterCross.slots.camera_angle === 'overhead' && firstAfterCross.slots.shot_size === 'wide_env'),
        avoidedRecentCam: firstAfterCross.slots.camera_angle !== 'overhead',
      };
    }""")
    print("CROSS_SESSION_DIVERSITY:", json.dumps(div, ensure_ascii=False))
    assert div["allPass"], div["worst"]
    assert div["diverged"]
    assert div["noForeignStyleLeak"]
    assert div["avoidedRecentPair"] and div["avoidedRecentCam"]
    print("PASS cross-session explore diversity: 20 random trials obey caps, sessions diverge & no style leak")


if __name__ == "__main__":
    with sync_playwright() as p:
        browser = p.chromium.launch()
        page = browser.new_page(viewport={"width": 1280, "height": 800})
        page.set_default_timeout(10000)
        errors = []
        page.on("pageerror", lambda err: errors.append(err.stack))
        try:
            verify(page)
            assert not errors, errors
        except Exception:
            print("PAGE_ERRORS:", errors)
            raise
        finally:
            browser.close()
