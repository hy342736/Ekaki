export type TasteAxis =
  | 'composition'
  | 'lighting'
  | 'color'
  | 'style'
  | 'texture'
  | 'character'
  | 'quality';

export type VocabAxis = 'composition' | 'lighting' | 'color' | 'texture';

export type FeatureKey =
  | 'camera_angle'
  | 'shot_size'
  | 'lens_fov'
  | 'layout'
  | 'light_type'
  | 'time_of_day'
  | 'hue_family'
  | 'render';

export type SlotSourceKind = 'forced' | 'tilted' | 'llm_default' | 'user';

export type CheckpointFamily =
  | 'krea2'
  | 'illustrious_eps'
  | 'noobai_vpred'
  | 'pony_xl'
  | 'anima'
  | 'flux'
  | 'sdxl_generic'
  | 'other';

export interface ShotConcept {
  title: string;
  scene: string;
  cameraAngle?: string;
  shotSize?: string;
  layout?: string;
  actionProp: string;
  lighting?: string;
  timeOfDay?: string;
  moodOutfit?: string;
}

export type LoraBucketKey = 'low' | 'mid' | 'high';

export interface LoraBucketEstimate {
  mu: number;
  se: number;
  nEff: number;
  failRate: number;
  failQ10: number;
}

export interface LoraSweetSpotEnvelope {
  filename: string;
  name: string;
  category: 'character' | 'style' | 'lighting' | 'other';
  checkpointFamily: CheckpointFamily;
  buckets: Record<LoraBucketKey, LoraBucketEstimate>;
  recommendedRange: [number, number];
  burnCeiling?: number;
  conflictWith: string[];
  status: 'exploring' | 'sweet_spot' | 'caution' | 'avoid';
  sampleCount: number;
}

export interface LoraMutationMeta {
  parentStackKey: string;
  kind: 'weight' | 'swap' | 'add' | 'remove';
  detail: string;
}

export type GenomeRuleKind = 'floor' | 'prefer' | 'avoid' | 'lora_range';
export type GenomeRuleStatus =
  | 'proposed'
  | 'tentative'
  | 'stable'
  | 'user_pinned'
  | 'disabled'
  | 'archived';
export type GenomeRuleOrigin = 'rust_stats' | 'vlm_contrastive' | 'user_explicit';

export interface GenomeRule {
  ruleId: string;
  axis: TasteAxis;
  kind: GenomeRuleKind;
  statementZh: string;
  feature?: { key: FeatureKey; value: string };
  promptTokens: string[];
  negativeTokens?: string[];
  loraConstraint?: { filename: string; min: number; max: number };
  status: GenomeRuleStatus;
  origin: GenomeRuleOrigin;
  injectionSlot: 'frozen_prefix' | 'dynamic_tail';
  allowedModes: Array<'explore' | 'series' | 'checklist' | 'chat'>;
  evidence: {
    supportingIds: string[];
    contrastIds: string[];
    ebLift?: number;
    ci90?: [number, number];
    monroeZ?: number;
    nEff?: number;
  };
  createdVersion: number;
  updatedVersion: number;
}

export interface TasteCluster {
  clusterId: string;
  name: string;
  description: string;
  memberIds: string[];
  medoidIds: string[];
  anchorLoras: Array<{ filename: string; idfWeight: number }>;
  anchorTags: Array<{ tag: string; idfWeight: number }>;
  avgRating: number;
  cardId?: string | null;
}

export interface RuleTelemetry {
  ruleId: string;
  axis: TasteAxis;
  nInjected: number;
  nHeldOut: number;
  naiveHitOn: number;
  naiveHitOff: number;
  ridgeCausalDelta: number;
  deltaSe: number;
  driftAlert: boolean;
  recommendedAction:
    | 'keep_observing'
    | 'promote_to_stable'
    | 'auto_archive_tentative'
    | 'flag_stale_for_user';
}

export interface GenomeDiffOp {
  opId: string;
  action: 'add' | 'update' | 'archive';
  ruleId: string;
  before?: GenomeRule | null;
  after?: GenomeRule | null;
  admissionPassed: boolean;
  admissionChecks: {
    axisIsolationVerified: boolean;
    minSupportVerified: boolean;
    noLoraLeakage: boolean;
    statsConsistent: boolean;
  };
  rationaleZh: string;
  userDecision: 'pending' | 'accepted' | 'rejected';
}

export interface GenomeChangelogEntry {
  version: number;
  at: string;
  op: 'add' | 'update' | 'archive' | 'pin' | 'disable' | 'enable' | 'rollback' | 'sync_stats';
  ruleId?: string;
  reason: string;
}

export interface AestheticGenome {
  schemaVersion: 1;
  genomeVersion: number;
  parentVersion: number | null;
  checkpointFamily: CheckpointFamily;
  updatedAt: string;
  ratedCount: number;
  triageDeletedCount: number;
  rules: GenomeRule[];
  clusters: TasteCluster[];
  loraEnvelopes: LoraSweetSpotEnvelope[];
  changelog: GenomeChangelogEntry[];
}
