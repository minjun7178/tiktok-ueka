import assert from 'node:assert/strict';
import test from 'node:test';
import path from 'node:path';
import fs from 'node:fs/promises';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import {
  root, readJson, validateConfig, buildProjectPlan, configHash, assertNotCompleted,
  assertFreshStart, addDays, projectPath, formatSettings,
} from '../scripts/project-config.mjs';
import { kstDate } from '../scripts/lv4-vvip-core.mjs';

const example = await readJson(path.join(root, 'config.example.json'));
const records = await readJson(path.join(root, 'data/completed-campaigns.json'));
const product = {
  id: '1111111111111111111', name: 'Product A', standard_commission_rate: 70, shop_ads_commission_rate: 15,
};
const config = {
  ...example, campaign_id: 'l4-single-offer-test', shop_id: '3333333333333333333',
  template_id: '4444444444444444444', target_tags: 'lv4up1-lv4up52',
  target_tag_counts: { lv4up41: 34 }, expected_sample_approval: 'AUTO', products: [product],
};

test('plans the recent L4 single-product, invitation-only pattern', () => {
  const plan = buildProjectPlan(config);
  assert.equal(plan.tags.length, 52);
  assert.equal(plan.tags[40].expected_count, 34);
  assert.deepEqual(plan.config.product_offers, [product]);
  assert.equal(plan.config.standard_commission_rate, '70.00');
  assert.equal(plan.config.shop_ads_commission_rate, '15.00');
  assert.equal(plan.config.share_to_im, false);
  assert.equal(plan.config.message_text, null);
  assert.equal(plan.config.expected_sample_approval, 'AUTO');
  assert.equal(plan.config.continue_after_unconfirmed_invite, false);
  assert.equal(plan.config.reinvite_on_message_prepare_failure, false);
  assert.equal(plan.config.project_config_hash, configHash(config));
  assert.notEqual(configHash({ ...config, invitation_name: 'changed' }), configHash(config));
});

test('plans mixed L2/L3/L4 cohorts with two independent product offers and a message', () => {
  const other = { ...product, id: '2222222222222222222', name: 'Product B', standard_commission_rate: 50 };
  const plan = buildProjectPlan({
    ...config, target_tags: 'L2NEW-1116,L3-1-L3-2,lv4up1,ADD1111-1', target_tag_counts: { 'L2NEW-1116': 12 },
    products: [product, other], share_to_im: true, message_text: 'Thank you for considering this collaboration.',
  });
  assert.deepEqual(plan.tags.map(tag => tag.tag_name), ['L2NEW-1116', 'L3-1', 'L3-2', 'lv4up1', 'ADD1111-1']);
  assert.equal(plan.tags[0].expected_count, 12);
  assert.deepEqual(plan.config.product_offers.map(offer => offer.standard_commission_rate), [70, 50]);
  assert.equal(plan.config.message_text, 'Thank you for considering this collaboration.');
});

test('legacy snapshots still plan and archived campaign IDs remain blocked', () => {
  const { target_tags, target_tag_counts, ...rest } = config;
  const legacy = {
    ...rest, shop_name: 'CELDYQUE', shop_id: '8651858975596646872',
    minimum_creator_level: 4, tag_family: 'lv4up', from: 'lv4up1', to: 'lv4up1', tag_snapshot: '.local/legacy-tags.json',
  };
  const tags = {
    workflow: 'LV4UP_TAGGING', status: 'COMPLETE', shop_id: legacy.shop_id, min_level: 4,
    tags: [{ tag_name: 'lv4up1', tag_number: 1, actual_count: 12, status: 'COMPLETE' }],
  };
  assert.equal(buildProjectPlan(legacy, tags).tags[0].expected_count, 12);
  assert.throws(() => assertNotCompleted({ ...legacy, campaign_id: 'vvip-lv4-2026-11-02' }, records), /이미 완료/);
});

test('new campaigns require a fresh date and valid configuration', () => {
  const plan = buildProjectPlan(config);
  assert.doesNotThrow(() => assertFreshStart(config, plan, new Date('2029-12-31T23:00:00Z')));
  assert.throws(() => assertFreshStart(config, plan, new Date('2030-01-01T23:00:00Z')), /시작일/);
  plan.tags[0].send_clicked_at = '2030-01-01T01:00:00Z';
  assert.doesNotThrow(() => assertFreshStart(config, plan, new Date('2030-01-01T23:00:00Z')));
  assert.throws(() => assertFreshStart(config, plan, new Date('2030-02-06T00:00:00Z')), /만료/);
  assert.throws(() => validateConfig({ ...config, shop_region: 'XX' }), /US Shop/);
  assert.throws(() => validateConfig({ ...config, valid_until_iso: '2030-02-08' }), /일치/);
  assert.throws(() => validateConfig({ ...config, products: [product, product] }), /중복/);
  assert.throws(() => validateConfig({ ...config, campaign_id: '../outside' }), /campaign_id/);
  assert.throws(() => projectPath('../outside.json'), /내부/);
  assert.equal(addDays('2026-12-01', 35), '2027-01-05');
  assert.throws(() => addDays('2026-02-30', 35), /유효/);
  const summary = formatSettings(config);
  for (const value of ['lv4up1-lv4up52', 'Standard 70%', 'Shop Ads 활성화 15%', 'AUTO', config.invitation_text, '미발송']) {
    assert.ok(summary.includes(value));
  }
});

test('a relocated fresh setup blocks examples and can plan a real configuration locally', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'tiktok-ueka-test-'));
  try {
    await fs.cp(path.join(root, 'scripts'), path.join(temp, 'scripts'), { recursive: true });
    await fs.cp(path.join(root, 'data'), path.join(temp, 'data'), { recursive: true });
    await fs.copyFile(path.join(root, 'config.example.json'), path.join(temp, 'config.example.json'));
    const run = spawnSync(process.execPath, ['scripts/project.mjs', 'run'], { cwd: temp, encoding: 'utf8' });
    assert.equal(run.status, 1);
    assert.match(run.stderr, /캠페인 ID/);
    const start = kstDate();
    const local = { ...config, start_date: start, valid_until_iso: addDays(start, config.duration_days) };
    await fs.mkdir(path.join(temp, '.local'));
    await fs.writeFile(path.join(temp, '.local', 'config.json'), JSON.stringify(local));
    const cli = command => spawnSync(process.execPath, ['scripts/project.mjs', command], { cwd: temp, encoding: 'utf8' });
    const planned = cli('plan');
    assert.equal(planned.status, 0, planned.stderr);
    assert.equal(JSON.parse(planned.stdout).tags, 52);
    assert.match(cli('plan').stderr, /덮어쓰지 않습니다/);
    assert.match(cli('run').stderr, /preflight\.json/);
  } finally {
    assert.equal(path.dirname(temp), path.resolve(os.tmpdir()));
    assert.ok(path.basename(temp).startsWith('tiktok-ueka-test-'));
    await fs.rm(temp, { recursive: true, force: true });
  }
});
