import assert from 'node:assert/strict';
import test from 'node:test';
import { chromium } from 'playwright-core';
import {
  addTagCreators,
  assertTaggedCreatorPage,
  chooseExactTag,
  confirmInvitationAfterSend,
  prepareCampaignOffer,
  configureInvitationProducts,
  configureInvitationText,
  configureProductCommissionRates,
  configureSampleSettings,
  formatTargetInvitationReview,
  invitationIdFromInvitationList,
  invitationIdFromSuccessPage,
  selectRemainingAvailableRows,
  waitForStableTaggedRows,
} from '../scripts/campaign-invitation-runner.mjs';
import {
  DEFAULT_INVITATION_SHARE_MESSAGE,
  buildDuplicateInvitationUrl,
  classifyMessageOutcomes,
  createInvitationPlan,
  estimateBatchDuration,
  estimateMessagePipelineDuration,
  expandTargetTagSpec,
  invitationPreparationRetryDecision,
  invitationConfirmation,
  messageReinviteDecision,
  messageVerificationTarget,
  normalizeCommissionRate,
  normalizeCampaignProducts,
  normalizeSampleSettingsMode,
  parseCreatorCount,
  parseCreatorSelectionProgress,
  parseUsDate,
  recoverInterruptedStates,
  refreshPlanSummary,
  summarizeCreatorPageSelection,
  targetInvitationReview,
  upgradeInvitationCheckpoint,
  validateSelectableCreatorCount,
} from '../scripts/campaign-invitation-core.mjs';

const tagState = {
  status: 'FINALIZED',
  tags: Array.from({ length: 365 }, (_, index) => ({
    tag_name: `GEN${index + 1}`,
    actual_count: index === 364 ? 24 : 50,
  })),
};

function plan(overrides = {}) {
  return createInvitationPlan({
    tagState,
    from: 'GEN3',
    to: 'GEN365',
    invitationName: '9.21',
    validUntil: '10/26/2026',
    templateId: '7687885932175591181',
    shopId: '8651858975596646872',
    standardCommissionRate: '30',
    shopAdsCommissionRate: '15',
    now: new Date('2026-09-21T00:00:00Z'),
    ...overrides,
  });
}

test('builds the fixed GEN3-GEN365 invitation plan without stale outreach ledger input', () => {
  const state = plan();
  assert.equal(state.tags.length, 363);
  assert.equal(state.tags[0].tag_name, 'GEN3');
  assert.equal(state.tags.at(-1).tag_name, 'GEN365');
  assert.equal(state.tags.at(-1).expected_count, 24);
  assert.equal(state.config.invitation_name, '9.21');
  assert.equal(state.config.valid_until, '10/26/2026');
  assert.equal(state.config.overlap_policy, 'MOVE_TO_THIS_INVITATION');
  assert.equal(state.config.standard_commission_rate, '30.00');
  assert.equal(state.config.shop_ads_commission_rate, '15.00');
  assert.equal(state.config.share_to_im, false);
  assert.equal(invitationConfirmation(state, state.tags), 'SEND INVITATIONS GEN3-GEN365 363');
});

test('supports a bounded pilot without changing tag names or invitation name', () => {
  const state = plan({ maxTags: 2 });
  assert.deepEqual(state.tags.map(item => item.tag_name), ['GEN3', 'GEN4']);
  assert.equal(state.config.to, 'GEN4');
  assert.equal(invitationConfirmation(state, state.tags), 'SEND INVITATIONS GEN3-GEN4 2');
});

test('shows every campaign condition before the action-time confirmation', () => {
  const state = createInvitationPlan({
    targetTags: 'L3-1-L3-2',
    invitationName: '11.11추가인원',
    validUntil: '12/16/2026',
    templateId: '7688275903915443982',
    shopId: '8651858975596646872',
    products: [{ id: '1001', name: 'Product A' }],
    invitationText: 'Approved invitation text',
    standardCommissionRate: 50,
    shopAdsCommissionRate: 15,
    sampleSettingsMode: 'PRODUCT_LEVEL',
    shareToIm: true,
    messageText: 'Approved post-invite message',
  });
  const review = targetInvitationReview(state);
  assert.equal(review.target_tags, 'L3-1-L3-2');
  assert.equal(review.invitation_name, '11.11추가인원');
  assert.equal(review.expiry_date, '12/16/2026');
  assert.equal(review.standard_commission_rate, '50.00%');
  assert.equal(review.shop_ads_commission_rate, '15.00%');
  assert.equal(review.post_invite_message_enabled, true);
  assert.match(review.unconfirmed_send_policy, /Send 재클릭 금지/);

  const output = formatTargetInvitationReview(state);
  for (const expected of [
    '대상 태그: L3-1-L3-2',
    '콜라보 이름: 11.11추가인원',
    '종료일: 12/16/2026',
    'Product A (ID 1001)',
    'Approved invitation text',
    '표준 수수료: 50.00%',
    'Shop Ads 수수료: 15.00%',
    '초대 후 메시지: 발송',
    'Approved post-invite message',
    'Send 재클릭 금지',
  ]) assert.match(output, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
});

test('builds a message-enabled pipeline plan with a distinct confirmation and estimate', () => {
  const state = plan({ maxTags: 2, shareToIm: true });
  assert.equal(state.schema_version, 6);
  assert.equal(state.config.invitation_prepare_retry_limit, 2);
  assert.equal(state.config.tag_filter_timeout_ms, 15_000);
  assert.equal(state.config.tagged_rows_timeout_ms, 30_000);
  assert.equal(state.config.overlap_resolution_timeout_ms, 15_000);
  assert.equal(state.config.share_to_im, true);
  assert.equal(state.config.message_text, DEFAULT_INVITATION_SHARE_MESSAGE);
  assert.equal(state.config.message_dialog_timeout_ms, 30_000);
  assert.equal(state.config.message_dialog_reload_retries, 2);
  assert.equal(state.config.reinvite_on_message_prepare_failure, true);
  assert.equal(state.config.message_reinvite_limit, 2);
  assert.equal(state.config.message_quiet_timeout_ms, 45_000);
  assert.equal(state.config.invite_success_timeout_ms, 45_000);
  assert.equal(state.config.continue_after_unconfirmed_invite, false);
  assert.equal(state.config.unconfirmed_invite_retry_limit, 0);
  assert.equal(invitationConfirmation(state, state.tags), 'SEND INVITATIONS AND MESSAGES GEN3-GEN4 2');
  assert.deepEqual(state.estimate, { min_seconds: 440, max_seconds: 660 });
});

test('invitation preparation retries a fresh form twice, then fails only that tag', () => {
  const config = { invitation_prepare_retry_limit: 2 };
  assert.deepEqual(invitationPreparationRetryDecision(0, config), {
    action: 'RETRY_FRESH_FORM', used: 0, next: 1, limit: 2,
  });
  assert.deepEqual(invitationPreparationRetryDecision(1, config), {
    action: 'RETRY_FRESH_FORM', used: 1, next: 2, limit: 2,
  });
  assert.deepEqual(invitationPreparationRetryDecision(2, config), {
    action: 'FAIL_TAG_AND_CONTINUE', used: 2, limit: 2,
  });
  assert.deepEqual(invitationPreparationRetryDecision(0, config, { fatal: true }), {
    action: 'STOP_FATAL', used: 0, limit: 2,
  });
});

test('message preparation recovery uses bounded fresh invitation retries', () => {
  const config = {
    reinvite_on_message_prepare_failure: true,
    message_reinvite_limit: 2,
  };
  assert.deepEqual(messageReinviteDecision({ status: 'MESSAGE_FAILED' }, config), {
    action: 'REINVITE', used: 0, next: 1, limit: 2,
  });
  assert.deepEqual(messageReinviteDecision({ status: 'MESSAGE_FAILED', message_reinvite_count: 1 }, config), {
    action: 'REINVITE', used: 1, next: 2, limit: 2,
  });
  assert.deepEqual(messageReinviteDecision({ status: 'FAILED', message_reinvite_count: 1 }, config), {
    action: 'REINVITE', used: 1, next: 2, limit: 2,
  });
  assert.deepEqual(messageReinviteDecision({ status: 'MESSAGE_FAILED', message_reinvite_count: 2 }, config), {
    action: 'SKIP', used: 2, limit: 2,
  });
  assert.deepEqual(messageReinviteDecision({ status: 'MESSAGE_SHARE_CLICKED' }, config), {
    action: 'NONE', used: 0, limit: 2,
  });
  assert.deepEqual(messageReinviteDecision({ status: 'MESSAGE_FAILED' }, {
    ...config,
    reinvite_on_message_prepare_failure: false,
  }), { action: 'SKIP_RESUME_UNAVAILABLE', used: 0, limit: 2 });
});

test('legacy GEN178 checkpoint is upgraded without changing completed or pending tags', () => {
  const state = plan({ from: 'GEN1', to: 'GEN365', shareToIm: true });
  state.schema_version = 2;
  for (const key of [
    'invitation_prepare_retry_limit',
    'overlap_resolution_timeout_ms',
    'message_dialog_timeout_ms',
    'message_dialog_reload_retries',
    'reinvite_on_message_prepare_failure',
    'message_reinvite_limit',
    'invite_success_timeout_ms',
    'continue_after_unconfirmed_invite',
    'unconfirmed_invite_retry_limit',
  ]) delete state.config[key];
  for (let index = 0; index < 177; index += 1) state.tags[index].status = 'SENT';
  state.tags[177].status = 'MESSAGE_FAILED';
  state.tags[177].success_url = 'https://affiliate-global.tiktok.com/affiliate/collaboration/target-invitation/create?stale=1';

  const upgraded = recoverInterruptedStates(upgradeInvitationCheckpoint(state));
  assert.equal(upgraded.schema_version, 6);
  assert.equal(upgraded.checkpoint_upgrade, 'SAFE_RECOVERY_V3');
  assert.equal(upgraded.config.invitation_prepare_retry_limit, 2);
  assert.equal(upgraded.config.overlap_resolution_timeout_ms, 15_000);
  assert.equal(upgraded.config.reinvite_on_message_prepare_failure, true);
  assert.equal(upgraded.config.message_reinvite_limit, 2);
  assert.equal(upgraded.config.message_dialog_timeout_ms, 30_000);
  assert.equal(upgraded.config.message_dialog_reload_retries, 2);
  assert.equal(upgraded.counts.sent, 177);
  assert.equal(upgraded.counts.message_failed, 1);
  assert.equal(upgraded.counts.pending, 187);
  assert.equal(upgraded.tags[177].status, 'MESSAGE_FAILED');
  assert.deepEqual(messageReinviteDecision(upgraded.tags[177], upgraded.config), {
    action: 'REINVITE', used: 0, next: 1, limit: 2,
  });
});

test('checkpoint upgrade preserves explicit recovery opt-outs', () => {
  const state = plan({ maxTags: 1, shareToIm: true });
  state.config.reinvite_on_message_prepare_failure = false;
  state.config.continue_after_unconfirmed_invite = false;
  upgradeInvitationCheckpoint(state);
  assert.equal(state.config.reinvite_on_message_prepare_failure, false);
  assert.equal(state.config.continue_after_unconfirmed_invite, false);
});

test('legacy invite-only checkpoint gains preparation retries without changing tag progress', () => {
  const state = plan({ maxTags: 3 });
  state.schema_version = 3;
  delete state.config.invitation_prepare_retry_limit;
  delete state.config.overlap_resolution_timeout_ms;
  state.tags[0].status = 'SENT';
  state.tags[1].status = 'FAILED';

  const upgraded = recoverInterruptedStates(upgradeInvitationCheckpoint(state));
  assert.equal(upgraded.schema_version, 6);
  assert.equal(upgraded.config.invitation_prepare_retry_limit, 2);
  assert.equal(upgraded.config.overlap_resolution_timeout_ms, 15_000);
  assert.deepEqual(upgraded.tags.map(item => item.status), ['SENT', 'FAILED', 'PENDING']);
});

test('rejects missing GEN tags and invalid dates', () => {
  assert.throws(() => plan({ tagState: { tags: tagState.tags.filter(item => item.tag_name !== 'GEN10') } }), /GEN10/);
  assert.throws(() => parseUsDate('2026-10-26'), /MM\/DD\/YYYY/);
  assert.throws(() => parseUsDate('02/30/2026'), /존재하지/);
});

test('normalizes and validates both commission rates', () => {
  assert.equal(normalizeCommissionRate('30%'), '30.00');
  assert.equal(normalizeCommissionRate(15), '15.00');
  assert.throws(() => normalizeCommissionRate(0), /1~80/);
  assert.throws(() => normalizeCommissionRate(81), /1~80/);
});

test('normalizes the product-level sample settings mode', () => {
  assert.equal(normalizeSampleSettingsMode('product_level'), 'PRODUCT_LEVEL');
  assert.equal(normalizeSampleSettingsMode(null), null);
  assert.throws(() => normalizeSampleSettingsMode('manual'), /PRODUCT_LEVEL/);
});

test('expands arbitrary numbered target tags and stores the complete campaign brief', () => {
  assert.deepEqual(expandTargetTagSpec('lv4up1-lv4up3,priority'), ['lv4up1', 'lv4up2', 'lv4up3', 'priority']);
  assert.deepEqual(expandTargetTagSpec('L3-1'), ['L3-1']);
  assert.deepEqual(expandTargetTagSpec('L3-1-L3-3'), ['L3-1', 'L3-2', 'L3-3']);
  assert.throws(() => expandTargetTagSpec('lv4up3-lv4up1'), /시작이 끝보다/);
  const products = normalizeCampaignProducts([
    { id: '1001', name: 'Volufiline Serum Set of 2' },
    { id: '1002', name: 'Blue Copper Peptide Daily Serum' },
  ]);
  const state = createInvitationPlan({
    targetTags: 'lv4up1-lv4up3',
    invitationName: '11.04',
    validUntil: '12/09/2026',
    templateId: '7688275903915443982',
    shopId: '8651858975596646872',
    standardCommissionRate: 30,
    shopAdsCommissionRate: 15,
    products,
    invitationText: 'Approved invitation copy',
    sampleSettingsMode: 'PRODUCT_LEVEL',
    continueAfterUnconfirmedInvite: false,
    unconfirmedInviteRetryLimit: 0,
  });
  assert.deepEqual(state.tags.map(item => item.tag_name), ['lv4up1', 'lv4up2', 'lv4up3']);
  assert.deepEqual(state.tags.map(item => item.expected_count), [50, 50, 50]);
  assert.deepEqual(state.config.products, products);
  assert.equal(state.config.invitation_text, 'Approved invitation copy');
  assert.equal(state.config.sample_settings_mode, 'PRODUCT_LEVEL');
  assert.equal(state.config.continue_after_unconfirmed_invite, false);
  assert.equal(state.config.unconfirmed_invite_retry_limit, 0);
  assert.equal(state.config.promote_first_success_as_template, true);
  assert.equal(state.config.base_template_id, '7688275903915443982');
});

test('uses exact tag-count overrides for mixed ranges', () => {
  const state = createInvitationPlan({
    targetTags: 'L3-1-L3-2,ADD1111-1-ADD1111-2',
    targetTagCounts: { 'L3-2': 45, 'ADD1111-2': 48 },
    invitationName: '11.11 L3+ 70%',
    validUntil: '12/16/2026',
    templateId: '7706768083566987022',
    shopId: '8651858975596646872',
    standardCommissionRate: 70,
    shopAdsCommissionRate: 15,
  });
  assert.deepEqual(state.tags.map(item => item.expected_count), [50, 45, 50, 48]);
  assert.equal(targetInvitationReview(state).expected_creator_count, 193);
  assert.deepEqual(state.config.target_tag_counts, { 'L3-2': 45, 'ADD1111-2': 48 });
  assert.throws(() => createInvitationPlan({
    targetTags: 'L3-1',
    targetTagCounts: { 'L3-2': 45 },
    invitationName: 'invalid count map',
    validUntil: '12/16/2026',
    templateId: '7706768083566987022',
    shopId: '8651858975596646872',
    standardCommissionRate: 70,
    shopAdsCommissionRate: 15,
  }), /대상 범위 밖/);
});

test('builds only the public duplicate UI URL and validates counts', () => {
  const url = new URL(buildDuplicateInvitationUrl({
    templateId: '7687885932175591181',
    shopId: '8651858975596646872',
    shopRegion: 'us',
  }));
  assert.equal(url.origin, 'https://affiliate-global.tiktok.com');
  assert.equal(url.searchParams.get('enter_method'), 'duplicate');
  assert.equal(url.searchParams.get('shop_region'), 'US');
  assert.equal(parseCreatorCount('50/50 creators selected', 'creators selected'), 50);
  assert.equal(parseCreatorCount('24 / 50 creators in total', 'creators in total'), 24);
  assert.deepEqual(parseCreatorSelectionProgress('49 / 49 creators selected'), { selected: 49, total: 49 });
  assert.deepEqual(parseCreatorSelectionProgress('48/48 creators selected'), { selected: 48, total: 48 });
  assert.deepEqual(parseCreatorSelectionProgress('0 / 49 creators selected'), { selected: 0, total: 49 });
  assert.throws(() => parseCreatorSelectionProgress('49 / 48 creators selected'), /범위를 벗어났습니다/);
  assert.equal(messageVerificationTarget(50, 50), 50);
  assert.equal(messageVerificationTarget(50, 51), 50);
  assert.equal(messageVerificationTarget(50, 49), 49);
  assert.equal(messageVerificationTarget(50, 55), 50);
  assert.equal(messageVerificationTarget(50, 20), 20);
  assert.equal(messageVerificationTarget(50, 0), 0);
  assert.equal(validateSelectableCreatorCount(48), 48);
  assert.throws(() => validateSelectableCreatorCount(0), /1~50/);
  assert.throws(() => validateSelectableCreatorCount(51), /1~50/);
});

test('page selection accepts unavailable visible creators but rejects no progress or a decrease', () => {
  assert.deepEqual(summarizeCreatorPageSelection(20, 39, 20), {
    before: 20,
    after: 39,
    visible: 20,
    gained: 19,
    unavailable: 1,
    progressed: true,
  });
  assert.deepEqual(summarizeCreatorPageSelection(39, 49, 11), {
    before: 39,
    after: 49,
    visible: 11,
    gained: 10,
    unavailable: 1,
    progressed: true,
  });
  assert.equal(summarizeCreatorPageSelection(39, 39, 11).progressed, false);
  assert.throws(() => summarizeCreatorPageSelection(39, 20, 20), /감소했습니다/);
});

test('checkpoint recovery queues unconfirmed sends for duplicate retry when allowed', () => {
  const state = plan({
    maxTags: 4,
    continueAfterUnconfirmedInvite: true,
    unconfirmedInviteRetryLimit: 2,
  });
  state.tags[0].status = 'PREPARING';
  state.tags[1].status = 'READY';
  state.tags[2].status = 'SEND_CLICKED';
  state.tags[3].status = 'SENT';
  recoverInterruptedStates(state);
  assert.deepEqual(state.tags.map(item => item.status), ['PENDING', 'PENDING', 'FAILED', 'SENT']);
  assert.equal(state.counts.pending, 2);
  assert.equal(state.counts.failed, 1);
  assert.equal(state.counts.sent, 1);
  assert.equal(state.tags[2].invite_confirmation_status, 'RETRY_PENDING');
});

test('checkpoint recovery preserves an in-progress message recovery budget', () => {
  const state = plan({ maxTags: 1, shareToIm: true });
  state.tags[0].status = 'PREPARING';
  state.tags[0].message_reinvite_count = 1;
  state.tags[0].message_recovery_active = true;
  recoverInterruptedStates(state);
  assert.equal(state.tags[0].status, 'PENDING');
  assert.equal(state.tags[0].message_reinvite_count, 1);
  assert.equal(state.tags[0].message_recovery_active, true);
});

test('checkpoint recovery preserves uncertain sends when duplicate retry is disabled', () => {
  const state = plan({ maxTags: 2 });
  state.config.continue_after_unconfirmed_invite = false;
  state.tags[0].status = 'SEND_CLICKED';
  state.tags[1].status = 'UNCERTAIN';
  recoverInterruptedStates(state);
  assert.deepEqual(state.tags.map(item => item.status), ['UNCERTAIN', 'UNCERTAIN']);
  assert.equal(state.counts.uncertain, 2);
  assert.equal(state.status, 'WAITING_USER');
  assert.equal(state.user_action_required.type, 'INVITATION_CONFIRMATION');
});

test('checkpoint recovery preserves invitations and never retries a clicked message Share', () => {
  const state = plan({ maxTags: 4, shareToIm: true });
  state.tags[0].status = 'MESSAGE_PREPARING';
  state.tags[1].status = 'MESSAGE_SHARE_CLICKED';
  state.tags[2].status = 'INVITE_SENT';
  state.tags[3].status = 'MESSAGE_UNCERTAIN';
  state.tags[3].selected_count = 50;
  state.tags[3].note = 'MESSAGE_STALLED: 47/50 결과 후 20초 동안 변화가 없습니다.';
  recoverInterruptedStates(state);
  assert.deepEqual(state.tags.map(item => item.status), ['INVITE_SENT', 'SENT', 'INVITE_SENT', 'SENT']);
  assert.equal(state.counts.invite_sent, 2);
  assert.equal(state.counts.sent, 2);
  assert.equal(state.tags[3].message_verified_count, 47);
  assert.equal(state.tags[3].message_unverified_count, 3);
  assert.equal(state.status, 'RUNNING');
});

test('classifies delivered and explicit TikTok message-limit outcomes without storing handles', () => {
  const text = [
    'creator_one',
    '12:09 PM',
    'Dear creator_one,',
    'We would love to collaborate.',
    'creator_two',
    '12:09 PM',
    "It seems that you've sent too many messages to this creator consecutively.",
    'unrelated_creator',
    'Dear unrelated_creator,',
  ].join('\n');
  const outcomes = classifyMessageOutcomes(text, ['@creator_one', '@creator_two']);
  assert.deepEqual([...outcomes.entries()], [
    ['creator_one', 'DELIVERED'],
    ['creator_two', 'RESTRICTED'],
  ]);
});

test('classifies the configured friendly message even when the greeting is not creator-specific', () => {
  const text = [
    'creator_one',
    '12:09 PM',
    'Hi [First Name]! 💙 We love your content and think you’d be a great fit for Celdyque ✨',
    'We’d love to collaborate with you on our [Product Name], featuring [key benefit / selling point].',
    'creator_two',
    '12:10 PM',
    "It seems that you've sent too many messages to this creator consecutively.",
  ].join('\n');
  const outcomes = classifyMessageOutcomes(
    text,
    ['@creator_one', '@creator_two'],
    DEFAULT_INVITATION_SHARE_MESSAGE,
  );
  assert.deepEqual([...outcomes.entries()], [
    ['creator_one', 'DELIVERED'],
    ['creator_two', 'RESTRICTED'],
  ]);
});

test('summary and duration remain deterministic', () => {
  const state = plan({ maxTags: 2 });
  state.tags.forEach(item => { item.status = 'SENT'; });
  refreshPlanSummary(state);
  assert.equal(state.status, 'COMPLETE');
  assert.deepEqual(estimateBatchDuration(3), { min_seconds: 48, max_seconds: 78 });
  assert.deepEqual(estimateMessagePipelineDuration(3), { min_seconds: 660, max_seconds: 990 });
});

async function creatorFilterFixture(t, options = {}) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.route('**/*', route => route.abort());
  await page.setContent(`
    <button id="open">Add from Manage creators</button>
    <section data-tid="m4b_drawer" style="display:none">
      <h2>Add from Manage creators</h2>
      <div id="filter"><span>Creator tags</span><input><span id="selected-tag"></span></div>
      <div class="core-select-popup-inner" style="display:none"><span id="option">GEN7</span></div>
      <span>20/Page</span><p id="counter">0 / 50 creators selected</p>
      <table><thead><tr><th><input type="checkbox" id="all"></th>
        <th>Avg. LIVE viewers</th><th>Creator tags</th></tr></thead><tbody></tbody></table>
      <ul><li role="listitem" aria-label="Next">Next</li></ul>
      <button id="add">Add</button>
    </section><button id="send">Send</button>
  `);
  await page.evaluate(settings => {
    const fixture = window.fixture = {
      headerClicks: 0, rowClicks: 0, addClicks: 0, sendClicks: 0,
      selected: new Set(), index: 0,
      pages: settings.pages || [[{ id: 'eligible-a', tags: ['GEN7'] }]],
    };
    const drawer = document.querySelector('section');
    const popup = document.querySelector('.core-select-popup-inner');
    const next = document.querySelector('[aria-label="Next"]');
    const counter = document.querySelector('#counter');
    const updateCounter = () => { counter.textContent = `${fixture.selected.size} / 50 creators selected`; };
    fixture.render = rows => {
      document.querySelector('tbody').innerHTML = rows.map(row => `<tr><td><input type="checkbox"
        data-id="${row.id}" ${row.disabled ? 'disabled' : ''}></td><td>${row.id}</td>
        <td>${row.tags.map(tag => `<span>${tag}</span>`).join(' ')}</td></tr>`).join('');
      next.className = fixture.index === fixture.pages.length - 1 ? 'core-pagination-item-disabled' : '';
      for (const box of document.querySelectorAll('tbody input')) {
        box.checked = fixture.selected.has(box.dataset.id);
        box.onclick = () => {
          fixture.rowClicks++;
          if (box.checked) fixture.selected.add(box.dataset.id);
          else fixture.selected.delete(box.dataset.id);
          updateCounter();
          if (settings.mutateAfterRowSelection) fixture.render([{ id: 'wrong-after-row', tags: ['GEN8'] }]);
        };
      }
    };
    fixture.render(settings.initialRows || [{ id: 'previous-unfiltered', tags: ['GEN2'] }]);
    document.querySelector('#open').onclick = () => { drawer.style.display = 'block'; };
    document.querySelector('#filter').onclick = () => { popup.style.display = 'block'; };
    document.querySelector('#option').onclick = () => {
      if (!settings.missingChip) document.querySelector('#selected-tag').textContent = 'GEN7';
      if (settings.hidePlaceholder) document.querySelector('#filter > span').style.display = 'none';
      popup.style.display = 'none';
      if (!settings.stale) setTimeout(() => fixture.render(fixture.pages[0]), settings.delay || 0);
    };
    document.addEventListener('keydown', event => {
      if (event.key === 'Escape') popup.style.display = 'none';
    });
    document.querySelector('#all').onclick = () => {
      fixture.headerClicks++;
      const boxes = [...document.querySelectorAll('tbody input:not(:disabled)')];
      for (const box of settings.partialHeader ? boxes.slice(0, -1) : boxes) {
        box.checked = true;
        fixture.selected.add(box.dataset.id);
      }
      updateCounter();
      if (settings.mutateAfterSelection) fixture.render([{ id: 'wrong-after-selection', tags: ['GEN8'] }]);
    };
    next.onclick = () => {
      if (!next.className.includes('disabled')) fixture.render(fixture.pages[++fixture.index]);
    };
    document.querySelector('#add').onclick = () => { fixture.addClicks++; drawer.style.display = 'none'; };
    document.querySelector('#send').onclick = () => { fixture.sendClicks++; };
  }, options);
  return {
    page,
    table: page.getByRole('table'),
    counters: () => page.evaluate(() => ({
      header: window.fixture.headerClicks, row: window.fixture.rowClicks,
      add: window.fixture.addClicks, send: window.fixture.sendClicks,
    })),
  };
}

test('tag filter waits for delayed results and verifies every page before Add', async t => {
  const fixture = await creatorFilterFixture(t, {
    delay: 1200,
    pages: [
      [{ id: 'first', tags: ['GEN7'] }, { id: 'unavailable', tags: ['GEN7'], disabled: true }],
      [{ id: 'second', tags: ['GEN7', 'VIP1'] }],
    ],
  });
  assert.equal(await addTagCreators(fixture.page, 'GEN7', 3), 2);
  assert.deepEqual(await fixture.counters(), { header: 2, row: 0, add: 1, send: 0 });
});

test('unapplied tag filter times out before any creator selection or Add', async t => {
  const fixture = await creatorFilterFixture(t, { stale: true });
  await assert.rejects(addTagCreators(fixture.page, 'GEN7', 1), /TAG_FILTER_UNVERIFIED/);
  assert.deepEqual(await fixture.counters(), { header: 0, row: 0, add: 0, send: 0 });
});

test('missing selected-filter chip blocks even when results have the requested tag', async t => {
  const fixture = await creatorFilterFixture(t, { missingChip: true });
  await fixture.page.getByRole('button', { name: 'Add from Manage creators', exact: true }).click();
  await assert.rejects(chooseExactTag(fixture.page, 'GEN7'), /TAG_FILTER_UNVERIFIED/);
  assert.deepEqual(await fixture.counters(), { header: 0, row: 0, add: 0, send: 0 });
});

test('duplicate matching badges on one row cannot hide an untagged row', async t => {
  const fixture = await creatorFilterFixture(t);
  await fixture.page.getByRole('button', { name: 'Add from Manage creators', exact: true }).click();
  await fixture.page.evaluate(() => window.fixture.render([
    { id: 'matching', tags: ['GEN7', 'GEN7'] }, { id: 'outsider', tags: ['GEN70'] },
  ]));
  await assert.rejects(waitForStableTaggedRows(fixture.page, fixture.table, 'GEN7', 650), /TAG_FILTER_UNVERIFIED/);
});

test('same row count with changing creators never passes stabilization', async t => {
  const fixture = await creatorFilterFixture(t);
  await fixture.page.getByRole('button', { name: 'Add from Manage creators', exact: true }).click();
  await fixture.page.evaluate(() => {
    let version = 0;
    window.fixture.render([{ id: `changing-${version}`, tags: ['GEN7'] }]);
    window.changingRows = setInterval(() => {
      window.fixture.render([{ id: `changing-${++version}`, tags: ['GEN7'] }]);
    }, 100);
  });
  await assert.rejects(waitForStableTaggedRows(fixture.page, fixture.table, 'GEN7', 1400), /TAG_FILTER_UNVERIFIED/);
});

test('hidden tag text cannot prove membership', async t => {
  const fixture = await creatorFilterFixture(t);
  await fixture.page.getByRole('button', { name: 'Add from Manage creators', exact: true }).click();
  await fixture.page.evaluate(() => {
    window.fixture.render([{ id: 'hidden-badge', tags: ['GEN7'] }]);
    document.querySelector('tbody span').style.display = 'none';
  });
  await assert.rejects(waitForStableTaggedRows(fixture.page, fixture.table, 'GEN7', 650), /TAG_FILTER_UNVERIFIED/);
});

test('results changing after select-all cannot reach Add', async t => {
  const fixture = await creatorFilterFixture(t, { mutateAfterSelection: true });
  await assert.rejects(addTagCreators(fixture.page, 'GEN7', 1), /TAG_FILTER_UNVERIFIED/);
  assert.deepEqual(await fixture.counters(), { header: 1, row: 0, add: 0, send: 0 });
});

test('individual fallback refuses rows replaced since the tagged page was verified', async t => {
  const fixture = await creatorFilterFixture(t);
  await fixture.page.getByRole('button', { name: 'Add from Manage creators', exact: true }).click();
  await fixture.page.evaluate(() => window.fixture.render([{ id: 'original', tags: ['GEN7'] }]));
  const proof = await waitForStableTaggedRows(fixture.page, fixture.table, 'GEN7');
  await fixture.page.evaluate(() => window.fixture.render([{ id: 'replacement', tags: ['GEN8'] }]));
  await assert.rejects(assertTaggedCreatorPage(fixture.table, 'GEN7', proof), /TAG_FILTER_UNVERIFIED/);
  await assert.rejects(selectRemainingAvailableRows(
    fixture.page, fixture.table, fixture.page.locator('#counter'), 0, 'GEN7', proof,
  ), /TAG_FILTER_UNVERIFIED/);
  assert.deepEqual(await fixture.counters(), { header: 0, row: 0, add: 0, send: 0 });
});

test('a list changed by the last individual selection is blocked before Add', async t => {
  const fixture = await creatorFilterFixture(t, {
    partialHeader: true,
    mutateAfterRowSelection: true,
    pages: [[{ id: 'first', tags: ['GEN7'] }, { id: 'last', tags: ['GEN7'] }]],
  });
  await assert.rejects(addTagCreators(fixture.page, 'GEN7', 2), /TAG_FILTER_UNVERIFIED/);
  assert.deepEqual(await fixture.counters(), { header: 1, row: 1, add: 0, send: 0 });
});

test('an already matching table is accepted only with a confirmed selected filter', async t => {
  const rows = [{ id: 'already-correct', tags: ['GEN7'] }];
  const fixture = await creatorFilterFixture(t, { initialRows: rows, pages: [rows] });
  assert.equal(await addTagCreators(fixture.page, 'GEN7', 1), 1);
  assert.deepEqual(await fixture.counters(), { header: 1, row: 0, add: 1, send: 0 });
});

test('selected chip remains verifiable when it replaces the Creator tags placeholder', async t => {
  const fixture = await creatorFilterFixture(t, { hidePlaceholder: true });
  assert.equal(await addTagCreators(fixture.page, 'GEN7', 1), 1);
  assert.deepEqual(await fixture.counters(), { header: 1, row: 0, add: 1, send: 0 });
});

test('sets and verifies standard and Shop Ads commission rates for every product', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <button id="products">Choose products</button>
    <table>
      <thead><tr><th>Product</th><th>Standard commission rate</th><th>Shop Ads commission</th><th>Shop Ads commission rate</th></tr></thead>
      <tbody>
        <tr><td>Product A</td><td><input placeholder="1.00-80.00"></td><td><button role="switch" aria-checked="false"></button></td><td class="ads"></td></tr>
        <tr><td>Product B</td><td><input placeholder="1.00-80.00" value="20.00"></td><td><button role="switch" aria-checked="false"></button></td><td class="ads"></td></tr>
      </tbody>
    </table>
    <script>
      for (const button of document.querySelectorAll('[role="switch"]')) {
        button.addEventListener('click', () => {
          button.setAttribute('aria-checked', 'true');
          const input = document.createElement('input');
          input.placeholder = '1.00-80.00';
          button.closest('tr').querySelector('.ads').append(input);
        });
      }
    </script>
  `);
  const result = await configureProductCommissionRates(page, '30', '15');
  assert.deepEqual(result, { productCount: 2, standardRate: '30.00', shopAdsRate: '15.00' });
  const values = await page.locator('tbody tr').evaluateAll(rows => rows.map(row =>
    [...row.querySelectorAll('input')].map(input => input.value)));
  assert.deepEqual(values, [['30.00', '15.00'], ['30.00', '15.00']]);
});

test('selects and verifies product-level sample settings', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <button id="sample-header">Set up free samples</button>
    <div id="sample-options" hidden>
      <label>
        <input type="radio" name="sample-setting" value="follow">
        <div>Use product-level sample settings</div>
      </label>
      <label>
        <input type="radio" name="sample-setting" value="manual">
        <div>Manually review sample requests</div>
      </label>
    </div>
    <script>
      document.querySelector('#sample-header').addEventListener('click', () => {
        document.querySelector('#sample-options').hidden = false;
      });
    </script>
  `);
  assert.deepEqual(await configureSampleSettings(page, 'PRODUCT_LEVEL'), {
    mode: 'PRODUCT_LEVEL', value: 'follow',
  });
  assert.equal(await page.locator('input[value="follow"]').isChecked(), true);
  await assert.rejects(configureSampleSettings(page, 'MANUAL'), /지원하지 않는/);
});

test('verifies the exact inherited product set and invitation text before later batches', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <table>
      <thead><tr><th>Product</th><th>Standard commission rate</th></tr></thead>
      <tbody>
        <tr><td>Volufiline Serum Set of 2</td><td></td></tr>
        <tr><td>Blue Copper Peptide Daily Serum</td><td></td></tr>
      </tbody>
    </table>
    <textarea id="target_complete_details_message_input">Approved invitation copy</textarea>
    <a href="https://affiliate-global.tiktok.com/example?invitation_id=9000000000000000001">View invitation</a>
  `);
  const products = [
    { id: '1001', name: 'Volufiline Serum Set of 2' },
    { id: '1002', name: 'Blue Copper Peptide Daily Serum' },
  ];
  assert.deepEqual(await configureInvitationProducts(page, products, { applyChanges: false }), {
    count: 2,
    names: products.map(product => product.name),
  });
  assert.equal(await configureInvitationText(page, 'Approved invitation copy', { applyChanges: false }),
    'Approved invitation copy');
  assert.equal(await invitationIdFromSuccessPage(page), '9000000000000000001');
  await page.locator('tbody').evaluate(body => body.insertAdjacentHTML('beforeend', '<tr><td>Unexpected product</td><td></td></tr>'));
  await assert.rejects(configureInvitationProducts(page, products, { applyChanges: false }), /제품 수가 계획과 다릅니다/);
});

test('removes inherited products that are not in the approved campaign set', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage();
  await page.setContent(`
    <table>
      <thead><tr><th>Product</th><th>Standard commission rate</th><th>Action</th></tr></thead>
      <tbody>
        <tr><td>Volufiline Serum Set of 2</td><td></td><td><button aria-label="Remove product">Remove</button></td></tr>
        <tr><td>Blue Copper Peptide Daily Serum</td><td></td><td><button aria-label="Remove product">Remove</button></td></tr>
      </tbody>
    </table>
    <script>
      for (const button of document.querySelectorAll('[aria-label="Remove product"]')) {
        button.addEventListener('click', () => button.closest('tr').remove());
      }
    </script>
  `);
  const products = [{ id: '1001', name: 'Volufiline Serum Set of 2' }];
  assert.deepEqual(await configureInvitationProducts(page, products), {
    count: 1,
    names: ['Volufiline Serum Set of 2'],
  });
  assert.deepEqual(await page.locator('tbody tr').allInnerTexts(), ['Volufiline Serum Set of 2\t\tRemove']);
});

test('the handoff preflight prepares one exact product from a two-product template without sending', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  const product = { id: '1111111111111111111', name: 'Product A', standard_commission_rate: 70, shop_ads_commission_rate: 15 };
  await context.route('https://affiliate-global.tiktok.com/**', route => route.fulfill({
    contentType: 'text/html',
    body: `<h1>Create invitation</h1>
      <input placeholder="Invitation name">
      <input id="expiry" placeholder="End date" readonly onclick="picker.hidden=false">
      <div class="core-picker-container" id="picker" hidden>
        <div class="core-picker-header-value">01/2030</div>
        <div class="core-picker-cell-in-view" onclick="expiry.value='01/03/2030';picker.hidden=true"><span>03</span></div>
      </div>
      <textarea id="target_complete_details_message_input"></textarea>
      <table><thead><tr><th>Standard commission rate</th></tr></thead><tbody>
        <tr><td><input type="checkbox" value="${product.id}">Product A
          <input placeholder="1.00-80.00"><button role="switch" aria-checked="true"></button>
          <input placeholder="1.00-80.00"></td></tr>
        <tr><td><input type="checkbox" value="2222222222222222222">Product B
          <button aria-label="Remove product" onclick="this.closest('tr').remove()">Remove</button></td></tr>
      </tbody></table>
      <label><input type="radio" value="follow" checked>Use product-level sample settings</label>
      <button onclick="window.sent=true">Send</button>`,
  }));
  const page = await context.newPage();
  const result = await prepareCampaignOffer(page, {
    duplicate_url: 'https://affiliate-global.tiktok.com/affiliate/collaboration/target-invitation/create?shop_id=777',
    shop_id: '777', invitation_name: 'Example invitation', valid_until: '01/03/2030',
    invitation_text: 'Example text for Product A', products: [product], product_offers: [product],
    sample_settings_mode: 'PRODUCT_LEVEL',
  });
  assert.deepEqual(result.commissions.products.map(item => item.id), [product.id]);
  assert.equal(result.commissions.products[0].standard_commission_rate, 70);
  assert.equal(result.commissions.products[0].shop_ads_commission_rate, 15);
  assert.equal(result.sampleSettings.value, 'follow');
  assert.equal(await page.evaluate(() => Boolean(window.sent)), false);
});

test('recovers a newly sent invitation ID from the invitation list detail URL', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.route('https://affiliate-global.tiktok.com/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/target-invitation')) {
      await route.fulfill({
        contentType: 'text/html',
        body: `<table><tbody>
          <tr><td>11.05</td><td>50 creators invited</td><td><button onclick="location.href='/affiliate/collaboration/target-invitation/detail?invitation_id=7704565162624108302'">View</button></td></tr>
          <tr><td>11.05</td><td>50 creators invited</td><td><button onclick="location.href='/affiliate/collaboration/target-invitation/detail?invitation_id=7704561544416478989'">View</button></td></tr>
        </tbody></table>`,
      });
      return;
    }
    await route.fulfill({ contentType: 'text/html', body: '<div>Invitation detail</div>' });
  });
  const page = await context.newPage();
  await page.setContent('<div>Collab invite sent!</div>');
  assert.equal(await invitationIdFromInvitationList(page, '11.05', {
    excludeIds: ['7704561544416478989'],
  }), '7704565162624108302');
});

test('retries the invitation list when the new row is not visible on the first load', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  let listRequests = 0;
  await context.route('https://affiliate-global.tiktok.com/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/target-invitation')) {
      listRequests += 1;
      await route.fulfill({
        contentType: 'text/html',
        body: listRequests === 1
          ? '<table><tbody></tbody></table>'
          : `<table><tbody><tr><td>11.09</td><td><button
              onclick="location.href='/affiliate/collaboration/target-invitation/detail?invitation_id=7709999999999999999'">View</button>
            </td></tr></tbody></table>`,
      });
      return;
    }
    await route.fulfill({ contentType: 'text/html', body: '<div>Invitation detail</div>' });
  });
  const page = await context.newPage();
  await page.setContent('<div>Collab invite sent!</div>');
  assert.equal(await invitationIdFromInvitationList(page, '11.09', {
    excludeIds: ['7704565162624108302'],
    attempts: 2,
    rowTimeoutMs: 100,
    retryDelayMs: 0,
  }), '7709999999999999999');
  assert.equal(listRequests, 2);
});

test('reconciles a timed-out Send from the invitation list without clicking Send again', async t => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  t.after(() => browser.close());
  const context = await browser.newContext();
  await context.route('https://affiliate-global.tiktok.com/**', async route => {
    const url = new URL(route.request().url());
    if (url.pathname.endsWith('/target-invitation')) {
      await route.fulfill({
        contentType: 'text/html',
        body: `<table><tbody><tr><td>11.11</td><td><button
          onclick="location.href='/affiliate/collaboration/target-invitation/detail?invitation_id=7711111111111111111'">View</button>
        </td></tr></tbody></table>`,
      });
      return;
    }
    await route.fulfill({ contentType: 'text/html', body: '<div>Invitation detail</div>' });
  });
  const page = await context.newPage();
  await page.setContent('<div id="send-clicked">No success banner</div>');
  const state = createInvitationPlan({
    targetTags: 'L3-1',
    invitationName: '11.11',
    validUntil: '12/16/2026',
    templateId: '7688275903915443982',
    shopId: '8651858975596646872',
    standardCommissionRate: 50,
    shopAdsCommissionRate: 15,
  });
  state.config.invite_success_timeout_ms = 50;
  state.config.post_send_reload_retry_limit = 0;
  state.config.post_send_reconcile_attempts = 2;
  state.config.post_send_reconcile_row_timeout_ms = 100;
  state.config.post_send_reconcile_delay_ms = 0;
  const result = await confirmInvitationAfterSend(page, state, state.tags[0]);
  assert.deepEqual(result, {
    confirmed: true,
    source: 'INVITATION_LIST',
    invitationId: '7711111111111111111',
  });
  const duplicateSource = '7722222222222222222';
  state.config.promoted_template_id = duplicateSource;
  state.tags.push({ tag_name: 'L3-2', invitation_id: duplicateSource, status: 'SENT' });
  state.config.invite_success_timeout_ms = 1_000;
  await page.setContent(`<h2>Collab invite sent!</h2><a href="https://affiliate-global.tiktok.com/affiliate/collaboration/target-invitation/detail?invitation_id=${duplicateSource}">View</a>`);
  const next = await confirmInvitationAfterSend(page, state, state.tags[0]);
  assert.equal(next.invitationId, '7711111111111111111');
  assert.equal(next.source, 'SUCCESS_PAGE');
});
