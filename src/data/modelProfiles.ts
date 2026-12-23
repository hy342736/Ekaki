import tags from '../../profiles/_base_tags.json';
import natural from '../../profiles/_base_natural.json';
import anima from '../../profiles/anima.json';
import flux from '../../profiles/flux_dev.json';
import krea2 from '../../profiles/krea2.json';
import illustrious from '../../profiles/illustrious_xl.json';
import noobai from '../../profiles/noobai_xl.json';
import sdxl from '../../profiles/sdxl_base.json';
import type { DialectProfileSummary, RecipeData } from '@/types/studio';

const profiles = [
  [illustrious, tags, 'Illustrious 系标签预设'],
  [noobai, tags, 'NoobAI 系标签预设'],
  [sdxl, tags, 'SDXL 通用预设'],
  [anima, tags, '支持标签和自然语言混写'],
  [krea2, natural, '自然语言描述，负向条件由正向条件零化'],
  [flux, natural, '自然语言描述，无负面词'],
  [tags, tags, '通用标签回退档案'],
  [natural, natural, '通用自然语言回退档案'],
] as const;

export const BUILTIN_PROFILES: DialectProfileSummary[] = [
  {
    id: 'auto',
    name: '自动匹配',
    syntax: 'auto',
    summary: '根据当前底模选择方言。',
  },
  ...profiles.map(([profile, base, summary]) => {
    const override = 'recommended_params' in profile ? profile.recommended_params : undefined;
    const params = { ...base.recommended_params, ...override };
    const syntax: RecipeData['dialect'] = base === tags ? 'tag_based' : 'natural_language';
    return {
      id: profile.id,
      name: profile.display_name,
      syntax,
      file: `profiles/${profile.id}.json`,
      sampler: params.sampler,
      steps: params.steps,
      cfg: params.cfg,
      summary,
    };
  }),
];
