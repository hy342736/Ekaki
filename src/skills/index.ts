import art from './ekaki-art-direction/SKILL.md?raw';
import image from './ekaki-image-design/SKILL.md?raw';
import lora from './ekaki-lora-planner/SKILL.md?raw';
import references from './ekaki-reference-director/SKILL.md?raw';
import research from './ekaki-art-research/SKILL.md?raw';
import reverse from './ekaki-style-reverse/SKILL.md?raw';
import design from './ekaki-workflow-design/SKILL.md?raw';
import guide from './ekaki-workflow-guide/SKILL.md?raw';
import patch from './ekaki-workflow-patch/SKILL.md?raw';

// Only bundled instructions reach Pi. Metadata and source notes stay in the repository.
const skills = { art, image, lora, references, research, reverse, design, guide, patch };
export function skill(name: keyof typeof skills) {
  return skills[name].split('## Sources')[0].replace(/^---[\s\S]*?\n---\s*/, '').trim();
}
