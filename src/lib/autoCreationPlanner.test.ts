import assert from 'node:assert/strict';
import test from 'node:test';
import { needsPlanConfirmation, normalizePlanItems, reconcilePlanAfterRestart, requestedImageSizes, selectNextPlanItem, validatePlanForConfirm } from './autoCreationPlanner.ts';
import type { AutoCreationPlanItem, AutoCreationRun } from '../types/autoCreation';

const item = (id: string, status: AutoCreationPlanItem['status'], dependsOnId?: string): AutoCreationPlanItem => ({
  id, status, title: id, promptDraft: id, fixedConstraints: '', variableNotes: '', dependsOnId,
});

test('simple requests start directly while lists and production briefs need review', () => {
  assert.equal(needsPlanConfirmation('给 PXOC 画一组现代幻想横屏壁纸。'), false);
  assert.equal(needsPlanConfirmation('Galgame 素材清单\n1. 角色立绘\n2. 表情差分\n3. 事件 CG'), true);
  assert.equal(needsPlanConfirmation('按顺序先画角色立绘，再画表情差分。'), true);
});

test('explicit final pixels are extracted once and reject out-of-range sizes', () => {
  assert.deepEqual(requestedImageSizes('横屏 1920×1080，竖屏 1080x1920，再重复 1920*1080，忽略 200x30000'), [
    { width: 1920, height: 1080 }, { width: 1080, height: 1920 },
  ]);
});

test('normalization assigns stable IDs and accepts only preceding dependencies', () => {
  const plan = normalizePlanItems([
    { title: '角色', promptDraft: '角色全身立绘', fixedConstraints: '银发', variableNotes: '', dependsOnIndex: 0 },
    { title: '差分', promptDraft: '微笑表情', fixedConstraints: '银发', variableNotes: '表情', dependsOnIndex: 0 },
    { title: '场景', promptDraft: '教室', fixedConstraints: '', variableNotes: '', dependsOnIndex: 2 },
  ]);
  assert.deepEqual(plan.map(({ id, dependsOnId }) => [id, dependsOnId]), [
    ['item-1', undefined], ['item-2', 'item-1'], ['item-3', undefined],
  ]);
});

test('confirmation requires usable plan rows', () => {
  assert.match(validatePlanForConfirm([]) ?? '', /至少/);
  assert.match(validatePlanForConfirm([item('', 'pending')]) ?? '', /名称/);
  assert.match(validatePlanForConfirm([{ ...item('a', 'pending'), promptDraft: ' ' }]) ?? '', /提示词/);
  assert.match(validatePlanForConfirm([item('a', 'pending', 'b'), item('b', 'pending')]) ?? '', /前置条目/);
  assert.equal(validatePlanForConfirm([item('a', 'pending')]), undefined);
});

test('scheduler selects runnable items and reports blocked plans', () => {
  assert.deepEqual(selectNextPlanItem([item('a', 'pending'), item('b', 'pending', 'a')]), { kind: 'item', item: item('a', 'pending') });
  assert.deepEqual(selectNextPlanItem([item('a', 'failed'), item('b', 'pending', 'a'), item('c', 'pending')]), { kind: 'item', item: item('c', 'pending') });
  assert.deepEqual(selectNextPlanItem([item('a', 'failed'), item('b', 'pending', 'a')]), { kind: 'blocked' });
  assert.deepEqual(selectNextPlanItem([item('a', 'skipped'), item('b', 'pending', 'a')]), { kind: 'blocked' });
  assert.deepEqual(selectNextPlanItem([item('a', 'skipped'), item('b', 'skipped', 'a')]), { kind: 'completed' });
});

test('restart reconciliation pauses work and releases a plan item without a submitted image', () => {
  const run = {
    id: 'run', projectId: 'project', sessionId: 'session', messageId: 'message', request: 'assets',
    count: 10, status: 'running', createdAt: '', completedCount: 0, shotIds: [], currentPlanItemId: 'a',
    plan: [item('a', 'running')],
  } as AutoCreationRun;
  const resumed = reconcilePlanAfterRestart(run);
  assert.equal(resumed.status, 'paused');
  assert.equal(resumed.pausedByRestart, true);
  assert.equal(resumed.plan?.[0].status, 'pending');
  assert.equal(resumed.currentPlanItemId, undefined);
});
