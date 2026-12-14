#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { defaultProfile, launchProfile } from './browser-profile.mjs';
import { configureInvitationProducts as configureExactOffer, verifyInvitationProducts } from './invitation-products.mjs';
import { applyInvitationText, selectDate as selectVerifiedCalendarDate, waitForInvitationSendResult } from './target-invitation-runner.mjs';
import {
  DEFAULT_INVITATION_SHARE_MESSAGE,
  buildDuplicateInvitationUrl,
  classifyMessageOutcomes,
  createInvitationPlan,
  invitationPreparationRetryDecision,
  invitationConfirmation,
  messageReinviteDecision,
  messageVerificationTarget,
  normalizeCommissionRate,
  parseCreatorCount,
  parseCreatorSelectionProgress,
  recoverInterruptedStates,
  refreshPlanSummary,
  summarizeCreatorPageSelection,
  targetInvitationReview,
  upgradeInvitationCheckpoint,
  validateSelectableCreatorCount,
} from './campaign-invitation-core.mjs';

const scriptFile = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptFile), '..');
const defaultCheckpoint = path.join(root, '.local', 'target-invitations', 'current.json');
const defaultTagState = path.join(root, '.local', 'gen-tagging', 'current.json');
const defaultEvidence = path.join(root, '.local', 'target-invitations', 'evidence');
const collaborationListUrl = 'https://affiliate-global.tiktok.com/affiliate/collaboration/target-invitation?shop_region=US';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function parseInteger(value, label, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = Number(value);
  assert(Number.isInteger(parsed) && parsed >= min && parsed <= max, `${label}은 ${min}~${max} 범위의 정수여야 합니다.`);
  return parsed;
}

function parseOptions(args) {
  const command = args[0];
  assert(['login', 'plan', 'run', 'status'].includes(command), '명령은 login, plan, run, status 중 하나여야 합니다.');
  const valueFlags = new Set([
    '--from', '--to', '--tags', '--campaign-file', '--max-tags', '--invitation-name', '--valid-until', '--template-id', '--shop-id',
    '--standard-commission-rate', '--shop-ads-commission-rate',
    '--shop-region', '--checkpoint', '--tag-state', '--profile-dir', '--evidence-dir', '--timeout-ms',
  ]);
  const booleanFlags = new Set([
    '--replace', '--apply', '--stop-on-error', '--retry-failed', '--retry-uncertain', '--share-message',
    '--confirmed-not-sent',
  ]);
  const raw = { command };
  for (let index = 1; index < args.length; index += 1) {
    const key = args[index];
    if (booleanFlags.has(key)) {
      assert(!Object.hasOwn(raw, key), `중복 옵션: ${key}`);
      raw[key] = true;
      continue;
    }
    const value = args[index + 1];
    assert(valueFlags.has(key) && value != null && !value.startsWith('--'), `잘못된 옵션: ${key}`);
    assert(!Object.hasOwn(raw, key), `중복 옵션: ${key}`);
    raw[key] = value;
    index += 1;
  }
  if (command === 'plan') {
    if (!raw['--campaign-file']) {
      for (const key of [
        '--from', '--to', '--invitation-name', '--valid-until', '--template-id', '--shop-id',
        '--standard-commission-rate', '--shop-ads-commission-rate',
      ]) {
        assert(raw[key], `plan에는 ${key}가 필요합니다.`);
      }
    }
  }
  if (command === 'run') assert(raw['--apply'], '실제 전송에는 --apply가 필요합니다.');
  return {
    ...raw,
    checkpoint: path.resolve(raw['--checkpoint'] || defaultCheckpoint),
    tagState: path.resolve(raw['--tag-state'] || defaultTagState),
    profileDir: path.resolve(raw['--profile-dir'] || defaultProfile),
    evidenceDir: path.resolve(raw['--evidence-dir'] || defaultEvidence),
    timeoutMs: raw['--timeout-ms'] ? parseInteger(raw['--timeout-ms'], '--timeout-ms', { min: 5_000, max: 120_000 }) : 30_000,
    maxTags: raw['--max-tags'] ? parseInteger(raw['--max-tags'], '--max-tags') : null,
  };
}

async function pathExists(file) {
  try { await fs.access(file); return true; }
  catch { return false; }
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const pending = `${file}.${process.pid}.pending`;
  const serialized = JSON.stringify(value, null, 2) + '\n';
  await fs.writeFile(pending, serialized);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await fs.rename(pending, file);
      for (let verifyAttempt = 0; verifyAttempt < 3; verifyAttempt += 1) {
        try {
          const saved = await fs.readFile(file, 'utf8');
          assert(saved === serialized, `CHECKPOINT_VERIFY_FAILED: 저장값이 다릅니다: ${file}`);
          JSON.parse(saved);
          return;
        } catch (error) {
          if (verifyAttempt === 2 || /CHECKPOINT_VERIFY_FAILED/.test(String(error?.message || error))) throw error;
          await new Promise(resolve => setTimeout(resolve, 150 * (verifyAttempt + 1)));
        }
      }
    } catch (error) {
      const retryable = ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);
      if (!retryable || attempt === 5) {
        error.message = `CHECKPOINT_WRITE_FAILED: ${error.message}`;
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}

async function askExact(expected) {
  assert(process.stdin.isTTY, `대화형 터미널에서 확인 문구가 필요합니다: ${expected}`);
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  let answer;
  try {
    answer = await terminal.question(
      `채팅에서 승인된 설정으로 실제 TikTok 초대 전송을 시작하려면 정확히 "${expected}"를 입력하세요: `,
    );
  }
  finally { terminal.close(); }
  assert(answer === expected, '확인 문구가 일치하지 않아 전송을 시작하지 않았습니다.');
}

export function formatTargetInvitationReview(state, queue = state.tags) {
  const review = targetInvitationReview(state, queue);
  return [
    '',
    '=== TARGET INVITATION 최종 설정 확인 ===',
    `대상 태그: ${review.target_tags} (${review.tag_count}개)`,
    `예상 대상 인원: ${review.expected_creator_count}명 (실제 선택 가능 인원은 화면에서 재검증)`,
    `콜라보 이름: ${review.invitation_name}`,
    `종료일: ${review.expiry_date}`,
    `복제 원본 invitation ID: ${review.base_template_id}`,
    '제품:',
    ...review.products.map((value, index) => {
      const offer = state.config.product_offers?.[index];
      return offer
        ? `  ${value} — Standard ${offer.standard_commission_rate}% / Shop Ads ${offer.shop_ads_commission_rate}%`
        : `  ${value}`;
    }),
    `초대 텍스트:\n${review.invitation_text}`,
    `표준 수수료: ${review.standard_commission_rate}`,
    `Shop Ads 수수료: ${review.shop_ads_commission_rate}`,
    `무료 샘플/신청 승인 설정: ${review.sample_settings_mode} (${state.config.expected_sample_approval || 'INHERIT'})`,
    `중복 creator 처리: ${review.overlap_policy}`,
    `초대 후 메시지: ${review.post_invite_message_enabled ? '발송' : '미발송'}`,
    ...(review.post_invite_message_enabled ? [`메시지 텍스트:\n${review.post_invite_message_text}`] : []),
    `Send 확인 실패 정책: ${review.unconfirmed_send_policy}`,
    '========================================',
    '',
  ].join('\n');
}

async function waitForEnter(message) {
  assert(process.stdin.isTTY, `${message} 대화형 터미널에서 실행하세요.`);
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  try { await terminal.question(`${message}\n완료 후 Enter를 누르세요. `); }
  finally { terminal.close(); }
}

function currentDurationText(estimate) {
  const format = seconds => {
    const minutes = Math.ceil(seconds / 60);
    const hours = Math.floor(minutes / 60);
    const remainder = minutes % 60;
    return hours ? `${hours}시간 ${remainder}분` : `${minutes}분`;
  };
  return `${format(estimate.min_seconds)}~${format(estimate.max_seconds)}`;
}

async function runPlan(options) {
  if (await pathExists(options.checkpoint)) {
    assert(options['--replace'], `체크포인트가 이미 있습니다. 새 계획은 --replace가 필요합니다: ${options.checkpoint}`);
  }
  const campaign = options['--campaign-file']
    ? await readJson(path.resolve(options['--campaign-file']))
    : {};
  const targetTags = options['--tags'] || campaign.target_tags || null;
  const tagState = targetTags ? null : await readJson(options.tagState);
  const messageConfig = campaign.post_invite_message || {};
  const state = createInvitationPlan({
    tagState,
    from: options['--from'] || campaign.from,
    to: options['--to'] || campaign.to,
    targetTags,
    targetTagCounts: campaign.target_tag_counts || null,
    maxTags: options.maxTags,
    invitationName: options['--invitation-name'] || campaign.invitation_name,
    validUntil: options['--valid-until'] || campaign.valid_until,
    templateId: options['--template-id'] || campaign.template_id,
    shopId: options['--shop-id'] || campaign.shop_id,
    shopRegion: options['--shop-region'] || campaign.shop_region || 'US',
    standardCommissionRate: options['--standard-commission-rate'] ?? campaign.standard_commission_rate,
    shopAdsCommissionRate: options['--shop-ads-commission-rate'] ?? campaign.shop_ads_commission_rate,
    products: campaign.products || null,
    invitationText: campaign.invitation_text ?? null,
    sampleSettingsMode: campaign.sample_settings_mode ?? null,
    continueAfterUnconfirmedInvite: campaign.continue_after_unconfirmed_invite ?? false,
    unconfirmedInviteRetryLimit: campaign.unconfirmed_invite_retry_limit ?? 0,
    shareToIm: Boolean(options['--share-message'] || messageConfig.enabled),
    messageText: messageConfig.text,
  });
  state.config.campaign_file = options['--campaign-file'] ? path.resolve(options['--campaign-file']) : null;
  refreshPlanSummary(state);
  await writeJsonAtomic(options.checkpoint, state);
  process.stdout.write(JSON.stringify({
    status: state.status,
    range: `${state.config.from}-${state.config.to}`,
    tags: state.tags.length,
    creators: state.tags.reduce((sum, item) => sum + item.expected_count, 0),
    invitation_name: state.config.invitation_name,
    valid_until: state.config.valid_until,
    standard_commission_rate: state.config.standard_commission_rate,
    shop_ads_commission_rate: state.config.shop_ads_commission_rate,
    sample_settings_mode: state.config.sample_settings_mode,
    continue_after_unconfirmed_invite: state.config.continue_after_unconfirmed_invite,
    unconfirmed_invite_retry_limit: state.config.unconfirmed_invite_retry_limit,
    overlap_policy: state.config.overlap_policy,
    share_to_im: state.config.share_to_im,
    estimated_time: currentDurationText(state.estimate),
    checkpoint: options.checkpoint,
  }, null, 2) + '\n');
  return state;
}

async function creatorTagControl(page) {
  const drawer = page.locator('[data-tid="m4b_drawer"]:visible').last();
  const matches = await drawer.getByText('Creator tags', { exact: true }).all();
  for (let index = matches.length - 1; index >= 0; index -= 1) {
    if (await matches[index].isVisible() && !await matches[index].evaluate(element => Boolean(element.closest('table')))) {
      return matches[index].locator('xpath=..');
    }
  }
  throw new Error('TAG_FILTER_UNVERIFIED: Creator tags 필터 컨트롤을 찾지 못했습니다.');
}

async function selectDate(page, dateInput) {
  if (await page.getByPlaceholder('End date', { exact: true }).filter({ visible: true }).count()) {
    return selectVerifiedCalendarDate(page, dateInput);
  }
  const [month, day, year] = dateInput.split('/').map(Number);
  const iso = `${year}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  const input = page.getByPlaceholder(/^(MM\/DD\/YYYY|End date)$/).first();
  await input.click();

  const popup = page.locator([
    '.core-picker-container:visible',
    '.arco-picker-container:visible',
    '.arco-picker-popup:visible',
    '[class*="picker-popup"]:visible',
  ].join(', ')).last();
  try { await popup.waitFor({ state: 'visible', timeout: 5_000 }); }
  catch { /* The exact-date selectors below may still be available in another popup wrapper. */ }

  const today = new Date();
  const monthDelta = (year - today.getFullYear()) * 12 + month - (today.getMonth() + 1);
  assert(monthDelta >= 0 && monthDelta <= 24, '만료일은 현재부터 24개월 이내의 미래 날짜여야 합니다.');

  const findDateCell = () => page.locator([
    `[data-date="${iso}"]`,
    `[data-value="${iso}"]`,
    `td[title="${iso}"]`,
    `time[datetime="${iso}"]`,
  ].join(', ')).filter({ visible: true }).last();

  if (!(await findDateCell().count())) {
    const calendar = (await popup.count()) ? popup : page.locator('body');
    for (let index = 0; index < monthDelta; index += 1) {
      const singleRight = calendar.locator([
        '.core-picker-header-icon:has(svg.arco-icon-right)',
        '.core-picker-header-icon:has(svg[class~="arco-icon-right"])',
        '.arco-picker-header-next-btn',
        '[class*="picker-header-next"]',
        '[class*="header-next"]',
        'button:has(svg.arco-icon-right)',
        'button:has(svg[class~="arco-icon-right"])',
      ].join(', '))
        .filter({ visible: true }).last();
      if (await singleRight.count()) await singleRight.click();
      else {
        const headerButtons = calendar.locator('.arco-picker-header button, [class*="picker-header"] button')
          .filter({ visible: true });
        assert(await headerButtons.count(), '달력의 다음 달 버튼을 찾지 못했습니다.');
        await headerButtons.last().click();
      }
      await page.waitForTimeout(120);
    }
  }

  let dateCell = findDateCell();
  if (await dateCell.count()) {
    await dateCell.click();
  } else {
    const calendar = (await popup.count()) ? popup : page.locator('body');
    const candidates = calendar.getByText(new RegExp(`^0?${day}$`)).filter({ visible: true });
    let clicked = false;
    for (let index = (await candidates.count()) - 1; index >= 0; index -= 1) {
      const candidate = candidates.nth(index);
      const disabled = await candidate.evaluate(element => {
        const cell = element.closest('td, [role="gridcell"], button, .core-picker-cell') || element;
        return cell.getAttribute('aria-disabled') === 'true'
          || cell.hasAttribute('disabled')
          || /not-current|disabled|outside/.test(String(cell.className))
          || (/core-picker-cell/.test(String(cell.className)) && !/core-picker-cell-in-view/.test(String(cell.className)));
      });
      if (!disabled) {
        await candidate.click();
        clicked = true;
        break;
      }
    }
    assert(clicked, `달력에서 ${dateInput}을 선택하지 못했습니다.`);
  }
  await page.waitForTimeout(100);
  assert((await input.inputValue()) === dateInput, `만료일 입력값이 다릅니다: ${await input.inputValue()}`);
}

async function assertSelectedCreatorTag(page, tagName) {
  const drawer = page.locator('[data-tid="m4b_drawer"]:visible').last();
  const selectedCount = await drawer.getByText(tagName, { exact: true }).filter({ visible: true })
    .evaluateAll(elements => elements.filter(element => !element.closest('table, .core-select-popup-inner')).length);
  assert(selectedCount === 1, `TAG_FILTER_UNVERIFIED: ${tagName} 필터의 선택 표시를 확인하지 못했습니다.`);
}

export async function chooseExactTag(page, tagName, timeoutMs = 15_000) {
  const tagControl = await creatorTagControl(page);
  await tagControl.click();
  const popup = page.locator('.core-select-popup-inner:visible').last();
  await popup.waitFor({ state: 'visible' });

  const input = tagControl.locator('input').last();
  if (await input.count()) await input.fill(tagName);
  else await page.keyboard.type(tagName);

  const exact = popup.getByText(tagName, { exact: true }).filter({ visible: true }).last();
  const startedAt = Date.now();
  const safeTimeoutMs = Math.max(5_000, Number(timeoutMs || 15_000));
  let scrolled = false;
  let refilled = false;
  while (Date.now() - startedAt < safeTimeoutMs) {
    if (await exact.count()) {
      await exact.click();
      await page.keyboard.press('Escape');
      await assertSelectedCreatorTag(page, tagName);
      return;
    }

    const elapsedMs = Date.now() - startedAt;
    if (!scrolled && elapsedMs >= 1_000) {
      await popup.evaluate(element => {
        element.scrollTop = element.scrollHeight;
        element.dispatchEvent(new Event('scroll', { bubbles: true }));
      });
      scrolled = true;
    }
    if (!refilled && elapsedMs >= 2_500 && await input.count()) {
      await input.fill('');
      await input.fill(tagName);
      refilled = true;
    }
    await page.waitForTimeout(100);
  }
  throw new Error(`Creator tags 목록에서 ${tagName}을 ${Math.round(safeTimeoutMs / 1_000)}초 동안 찾지 못했습니다.`);
}

async function selectDrawerPageSize(page, drawer, target) {
  const label = `${target}/Page`;
  const current = drawer.getByText(/^(10|20|50)\/Page$/, { exact: true }).filter({ visible: true }).last();
  try { await current.waitFor({ state: 'visible', timeout: 2_000 }); }
  catch {
    process.stdout.write(`${JSON.stringify({
      creator_page_size_control_absent: true,
      fallback: 'SELECT_ALL_COUNTER',
    })}\n`);
    return false;
  }
  if ((await current.innerText()).trim() === label) return false;
  const pageSizeControl = current.locator('xpath=../..');
  await pageSizeControl.evaluate(element => element.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(100);
  await pageSizeControl.evaluate(element => element.click());
  const option = page.getByText(label, { exact: true }).filter({ visible: true }).last();
  await option.waitFor({ state: 'visible' });
  await option.evaluate(element => element.scrollIntoView({ block: 'center' }));
  await option.evaluate(element => element.click());
  await drawer.getByText(label, { exact: true }).filter({ visible: true }).last()
    .waitFor({ state: 'visible' });
  await page.waitForTimeout(750);
  return true;
}

async function readTaggedCreatorPage(table, tagName) {
  return table.locator('tbody tr').evaluateAll((rows, expectedTag) => {
    const visibleRows = rows.filter(row => row.getClientRects().length);
    return {
      count: visibleRows.length,
      allTagged: visibleRows.length > 0 && visibleRows.every(row =>
        [...row.querySelectorAll('*')].some(element =>
          element.getClientRects().length && element.innerText?.trim() === expectedTag)),
      fingerprint: visibleRows.map(row => row.innerText.replace(/\s+/g, ' ').trim()).join('\n'),
    };
  }, tagName);
}

export async function assertTaggedCreatorPage(table, tagName, expectedPage) {
  const current = await readTaggedCreatorPage(table, tagName);
  assert(current.allTagged, `TAG_FILTER_UNVERIFIED: ${tagName}이 없는 creator 행이 표시되어 선택을 중단합니다.`);
  assert(current.fingerprint === expectedPage.fingerprint,
    `TAG_FILTER_UNVERIFIED: ${tagName} 목록이 확인 후 변경되어 선택을 중단합니다.`);
}

async function clickVerifiedCreatorCheckbox(checkbox, tagName, expectedPage) {
  await checkbox.evaluate((element, proof) => {
    const rows = [...element.closest('table').querySelectorAll('tbody tr')]
      .filter(row => row.getClientRects().length);
    const fingerprint = rows.map(row => row.innerText.replace(/\s+/g, ' ').trim()).join('\n');
    const allTagged = rows.length > 0 && rows.every(row =>
      [...row.querySelectorAll('*')].some(node =>
        node.getClientRects().length && node.innerText?.trim() === proof.tagName));
    if (!allTagged || fingerprint !== proof.fingerprint) {
      throw new Error(`TAG_FILTER_UNVERIFIED: ${proof.tagName} 목록이 바뀌어 체크박스를 선택하지 않습니다.`);
    }
    element.click();
  }, { tagName, fingerprint: expectedPage.fingerprint });
}

export async function waitForStableTaggedRows(page, table, tagName, timeoutMs = 20_000) {
  const started = Date.now();
  let previousFingerprint = null;
  let stableSamples = 0;
  while (Date.now() - started < timeoutMs) {
    const current = await readTaggedCreatorPage(table, tagName);
    stableSamples = current.allTagged
      ? (current.fingerprint === previousFingerprint ? stableSamples + 1 : 1)
      : 0;
    previousFingerprint = current.fingerprint;
    if (stableSamples >= 5) return current;
    await page.waitForTimeout(250);
  }
  throw new Error(`TAG_FILTER_UNVERIFIED: ${tagName} 목록의 모든 행과 안정화를 ${timeoutMs}ms 안에 확인하지 못했습니다.`);
}

async function waitForStableCreatorSelection(page, selectedText, beforeCount, timeoutMs = 5_000) {
  const startedAt = Date.now();
  let latest = beforeCount;
  let stableSamples = 0;
  while (Date.now() - startedAt < timeoutMs) {
    const current = parseCreatorCount(await selectedText.innerText(), 'creators selected');
    if (current === latest) stableSamples += 1;
    else {
      latest = current;
      stableSamples = 0;
    }
    if (current !== beforeCount && stableSamples >= 3) return current;
    await page.waitForTimeout(150);
  }
  return latest;
}

export async function selectRemainingAvailableRows(page, table, selectedText, selectedCount, tagName, expectedPage) {
  const rows = table.locator('tbody tr');
  const rowCount = await rows.count();
  let currentCount = selectedCount;
  for (let index = 0; index < rowCount && currentCount < 50; index += 1) {
    const row = rows.nth(index);
    if (!(await row.isVisible())) continue;
    const checkbox = row.getByRole('checkbox').first();
    if (!(await checkbox.count())) continue;
    const disabled = await checkbox.isDisabled().catch(() => false);
    const checked = await checkbox.isChecked().catch(() => false);
    if (disabled || checked) continue;

    await assertTaggedCreatorPage(table, tagName, expectedPage);
    const before = currentCount;
    await clickVerifiedCreatorCheckbox(checkbox, tagName, expectedPage);
    const after = await waitForStableCreatorSelection(page, selectedText, before, 1_500);
    if (after > before) currentCount = after;
  }
  return currentCount;
}

async function tableFingerprint(table) {
  const rows = await table.locator('tbody tr').allTextContents();
  return rows.map(value => value.replace(/\s+/g, ' ').trim()).join('\n');
}

async function moveToNextCreatorPage(page, drawer, table, previousFingerprint) {
  const next = drawer.getByRole('listitem', { name: 'Next', exact: true }).filter({ visible: true }).last();
  await next.waitFor({ state: 'visible' });
  const disabled = await next.evaluate(element => {
    const ownClass = String(element.className || '');
    const parentClass = String(element.parentElement?.className || '');
    return element.getAttribute('aria-disabled') === 'true'
      || element.hasAttribute('disabled')
      || /disabled/i.test(`${ownClass} ${parentClass}`)
      || Boolean(element.querySelector('[aria-disabled="true"], [disabled], [class*="disabled"]'));
  });
  if (disabled) return false;
  await next.click();
  for (let attempt = 0; attempt < 80; attempt += 1) {
    await page.waitForTimeout(250);
    const currentFingerprint = await tableFingerprint(table);
    if (currentFingerprint && currentFingerprint !== previousFingerprint) return true;
  }
  throw new Error('다음 creator 페이지가 20초 안에 로드되지 않았습니다.');
}

async function discardPartialCreatorSelection(page, drawer) {
  const cancel = drawer.getByRole('button', { name: 'Cancel', exact: true });
  if (await cancel.count()) await cancel.click({ force: true });

  const dialog = page.getByRole('dialog', { name: 'Discard changes?', exact: true }).filter({ visible: true }).last();
  try {
    await dialog.waitFor({ state: 'visible', timeout: 2_000 });
    await dialog.getByRole('button', { name: 'Discard', exact: true }).click();
  } catch (error) {
    if (await dialog.count()) throw error;
  }
  await drawer.waitFor({ state: 'hidden' });
}

export async function addTagCreators(page, tagName, expectedCount, config = {}) {
  const addFromManage = page.getByRole('button', { name: 'Add from Manage creators', exact: true });
  if (!(await addFromManage.isVisible())) {
    const chooseCreators = page.getByRole('button', { name: 'Choose creators', exact: true }).first();
    await chooseCreators.waitFor({ state: 'visible' });
    await chooseCreators.click();
  }
  let lastError = null;
  for (let drawerAttempt = 0; drawerAttempt < 3; drawerAttempt += 1) {
    await addFromManage.waitFor({ state: 'visible' });
    await addFromManage.click();
    const drawer = page.locator('[data-tid="m4b_drawer"]:visible').last();
    await drawer.getByText('Add from Manage creators', { exact: true }).last().waitFor({ state: 'visible' });
    const table = drawer.getByRole('table').filter({ hasText: 'Avg. LIVE viewers' }).first();
    await table.waitFor({ state: 'visible' });
    const beforeFilter = await readTaggedCreatorPage(table, tagName);
    await chooseExactTag(page, tagName, config.tag_filter_timeout_ms);
    await page.waitForTimeout(750);
    await selectDrawerPageSize(page, drawer, 20);

    const selectedText = drawer.getByText(/\d+\s*\/\s*50\s*creators selected/i).last();
    await selectedText.waitFor({ state: 'visible' });
    assert(parseCreatorCount(await selectedText.innerText(), 'creators selected') === 0,
      `TAG_FILTER_UNVERIFIED: ${tagName} 선택 전에 기존 선택이 남아 있습니다.`);
    let selectedCount = 0;
    let selectionFailed = false;
    let verifiedPage;

    for (let pageIndex = 0; pageIndex < 3; pageIndex += 1) {
      verifiedPage = await waitForStableTaggedRows(
        page,
        table,
        tagName,
        Math.max(20_000, Number(config.tagged_rows_timeout_ms || 30_000)),
      );
      const visibleRows = verifiedPage.count;
      await assertSelectedCreatorTag(page, tagName);
      assert(pageIndex > 0 || verifiedPage.fingerprint !== beforeFilter.fingerprint || beforeFilter.allTagged,
        `TAG_FILTER_UNVERIFIED: ${tagName} 필터 적용 후 목록이 갱신되지 않았습니다.`);

      const beforeCount = parseCreatorCount(await selectedText.innerText(), 'creators selected');
      const headerCheckbox = table.getByRole('checkbox').first();
      await headerCheckbox.evaluate(element => element.scrollIntoView({ block: 'center' }));
      await assertTaggedCreatorPage(table, tagName, verifiedPage);
      await clickVerifiedCreatorCheckbox(headerCheckbox, tagName, verifiedPage);
      selectedCount = await waitForStableCreatorSelection(page, selectedText, beforeCount);
      await assertTaggedCreatorPage(table, tagName, verifiedPage);
      const maximumAfterPage = Math.min(50, beforeCount + visibleRows);
      if (selectedCount < maximumAfterPage) {
        selectedCount = await selectRemainingAvailableRows(page, table, selectedText, selectedCount, tagName, verifiedPage);
      }

      let pageSelection;
      try {
        pageSelection = summarizeCreatorPageSelection(beforeCount, selectedCount, visibleRows);
      } catch (error) {
        lastError = new Error(`${tagName} ${pageIndex + 1}페이지 ${error.message}`);
        selectionFailed = true;
        break;
      }
      if (!pageSelection.progressed) {
        lastError = new Error(
          `${tagName} ${pageIndex + 1}페이지에서 선택 인원이 증가하지 않았습니다: ${beforeCount} -> ${selectedCount}`,
        );
        selectionFailed = true;
        break;
      }

      if (pageSelection.unavailable > 0) {
        process.stderr.write(
          `[${tagName}] page ${pageIndex + 1}: 화면 ${visibleRows}행 중 `
          + `${pageSelection.gained}명 선택, ${pageSelection.unavailable}명 미선택 상태로 계속합니다.\n`,
        );
      }

      process.stdout.write(
        `[${tagName}] CREATOR SELECT ${selectedCount}/50 `
        + `(page ${pageIndex + 1}, checkpoint expected ${expectedCount})\n`,
      );
      if (selectedCount >= 50) break;
      const fingerprint = await tableFingerprint(table);
      let moved;
      try {
        moved = await moveToNextCreatorPage(page, drawer, table, fingerprint);
      } catch (error) {
        lastError = error;
        selectionFailed = true;
        break;
      }
      if (!moved) break;
    }

    if (!selectionFailed && selectedCount >= 1 && selectedCount <= 50) {
      await assertSelectedCreatorTag(page, tagName);
      await assertTaggedCreatorPage(table, tagName, verifiedPage);
      validateSelectableCreatorCount(selectedCount);
      if (selectedCount !== expectedCount) {
        process.stdout.write(
          `[${tagName}] 현재 선택 가능 인원 ${selectedCount}명으로 진행합니다 `
          + `(체크포인트 예상 ${expectedCount}명)\n`,
        );
      }
      await drawer.getByRole('button', { name: 'Add', exact: true }).click();
      await drawer.waitFor({ state: 'hidden' });
      return selectedCount;
    }

    process.stderr.write(
      `[${tagName}] ${lastError.message}; 20/Page 누적 선택을 처음부터 재시도합니다 `
      + `(${drawerAttempt + 1}/3)\n`,
    );
    await discardPartialCreatorSelection(page, drawer);
  }
  throw lastError || new Error(`${tagName} creator 선택을 완료하지 못했습니다.`);
}

async function moveInvitationOverlaps(page, selectedCount, config = {}) {
  const banner = page.getByText(/\d+ creators cannot be invited/i).first();
  try { await banner.waitFor({ state: 'visible', timeout: 3_500 }); }
  catch { return 0; }
  const overlapCount = Number(/(\d+)/.exec(await banner.innerText())?.[1] || 0);
  assert(overlapCount >= 1 && overlapCount <= selectedCount, `중복 인원을 읽지 못했습니다: ${overlapCount}`);

  await page.getByRole('button', { name: 'Resolve overlaps', exact: true }).click();
  const move = page.getByRole('radio', { name: /Move creators to this invitation/i });
  await move.waitFor({ state: 'attached' });
  if (!(await move.isChecked())) await move.evaluate(element => element.click());
  assert(await move.isChecked(), '중복 처리 옵션을 Move로 선택하지 못했습니다.');
  await page.getByRole('button', { name: 'Resolve', exact: true }).click();
  await page.getByText(new RegExp(`Move ${overlapCount} creators to this invitation\\?`, 'i')).waitFor({ state: 'visible' });
  await page.getByRole('button', { name: 'Move', exact: true }).click();
  const timeoutMs = Math.max(5_000, Number(config.overlap_resolution_timeout_ms || 15_000));
  try {
    await banner.waitFor({ state: 'hidden', timeout: timeoutMs });
  } catch {
    throw new Error(
      `OVERLAP_RESOLUTION_STALE: ${overlapCount} creators cannot be invited 경고가 `
      + `${Math.round(timeoutMs / 1_000)}초 안에 사라지지 않았습니다.`,
    );
  }
  return overlapCount;
}

export async function configureProductCommissionRates(page, standardRateInput, shopAdsRateInput) {
  const standardRate = normalizeCommissionRate(standardRateInput, 'standard commission rate');
  const shopAdsRate = normalizeCommissionRate(shopAdsRateInput, 'Shop Ads commission rate');
  const productTable = page.locator('table').filter({ hasText: 'Standard commission rate' })
    .filter({ visible: true }).first();
  if (!(await productTable.count())) {
    const productHeader = page.getByText('Choose products', { exact: true }).filter({ visible: true }).last();
    await productHeader.waitFor({ state: 'visible' });
    await productHeader.click();
  }
  const table = page.locator('table').filter({ hasText: 'Standard commission rate' })
    .filter({ visible: true }).first();
  await table.waitFor({ state: 'visible' });
  const rows = table.locator('tbody tr').filter({ visible: true });
  const rowCount = await rows.count();
  assert(rowCount >= 1, 'COMMISSION_UNVERIFIED: 수수료를 설정할 제품 행이 없습니다.');

  for (let index = 0; index < rowCount; index += 1) {
    const row = rows.nth(index);
    let inputs = row.getByPlaceholder('1.00-80.00').filter({ visible: true });
    assert(await inputs.count() >= 1, `COMMISSION_UNVERIFIED: ${index + 1}번째 제품의 표준 수수료 입력칸이 없습니다.`);
    await inputs.first().fill(standardRate);

    const shopAdsSwitch = row.getByRole('switch').filter({ visible: true }).first();
    await shopAdsSwitch.waitFor({ state: 'visible' });
    if (await shopAdsSwitch.getAttribute('aria-checked') !== 'true') await shopAdsSwitch.click();
    assert(await shopAdsSwitch.getAttribute('aria-checked') === 'true',
      `COMMISSION_UNVERIFIED: ${index + 1}번째 제품의 Shop Ads 수수료 스위치를 켜지 못했습니다.`);

    for (let attempt = 0; attempt < 40; attempt += 1) {
      inputs = row.getByPlaceholder('1.00-80.00').filter({ visible: true });
      if (await inputs.count() >= 2) break;
      await page.waitForTimeout(100);
    }
    assert(await inputs.count() === 2,
      `COMMISSION_UNVERIFIED: ${index + 1}번째 제품의 Shop Ads 수수료 입력칸을 확인하지 못했습니다.`);
    await inputs.nth(1).fill(shopAdsRate);
  }

  for (let index = 0; index < rowCount; index += 1) {
    const row = rows.nth(index);
    const inputs = row.getByPlaceholder('1.00-80.00').filter({ visible: true });
    assert(await inputs.count() === 2, `COMMISSION_UNVERIFIED: ${index + 1}번째 제품의 수수료 입력칸 수가 다릅니다.`);
    assert(await inputs.first().inputValue() === standardRate,
      `COMMISSION_UNVERIFIED: ${index + 1}번째 제품의 표준 수수료가 ${standardRate}%가 아닙니다.`);
    assert(await inputs.nth(1).inputValue() === shopAdsRate,
      `COMMISSION_UNVERIFIED: ${index + 1}번째 제품의 Shop Ads 수수료가 ${shopAdsRate}%가 아닙니다.`);
  }
  return { productCount: rowCount, standardRate, shopAdsRate };
}

async function visibleProductTable(page) {
  const existing = page.locator('table').filter({ hasText: 'Standard commission rate' })
    .filter({ visible: true }).first();
  if (await existing.count()) return existing;
  const productHeader = page.getByText('Choose products', { exact: true }).filter({ visible: true }).last();
  await productHeader.waitFor({ state: 'visible' });
  await productHeader.click();
  const table = page.locator('table').filter({ hasText: 'Standard commission rate' })
    .filter({ visible: true }).first();
  await table.waitFor({ state: 'visible' });
  return table;
}

export async function configureInvitationProducts(page, products, { applyChanges = true } = {}) {
  if (!products) return null;
  assert(Array.isArray(products) && products.length > 0, 'PRODUCTS_UNVERIFIED: 제품 계획이 비어 있습니다.');

  let table = await visibleProductTable(page);
  let rows = table.locator('tbody tr').filter({ visible: true });
  let rowTexts = await rows.allInnerTexts();
  const includesName = (text, name) => String(text).toLowerCase().includes(String(name).toLowerCase());
  const desiredRow = text => products.some(product => includesName(text, product.name));
  const unexpectedIndexes = rowTexts
    .map((text, index) => ({ text, index }))
    .filter(item => !desiredRow(item.text))
    .map(item => item.index)
    .reverse();

  if (unexpectedIndexes.length && applyChanges) {
    for (const index of unexpectedIndexes) {
      const row = rows.nth(index);
      const beforeCount = await rows.count();
      const controls = [
        row.getByRole('button', { name: /^(Remove|Delete)( product)?$/i }).filter({ visible: true }).first(),
        row.locator('[aria-label*="remove" i], [aria-label*="delete" i], [title*="remove" i], [title*="delete" i]')
          .filter({ visible: true }).first(),
        row.locator('button:has(svg[class*="Delete" i]), button:has(svg[class*="Trash" i])')
          .filter({ visible: true }).first(),
      ];
      let removeControl = null;
      for (const candidate of controls) {
        if (await candidate.count()) {
          removeControl = candidate;
          break;
        }
      }
      if (!removeControl) {
        const diagnostics = await row.locator('button, [role="button"], svg').evaluateAll(elements => elements.map(element => ({
          tag: element.tagName,
          text: String(element.textContent || '').trim().slice(0, 80),
          aria: element.getAttribute('aria-label'),
          title: element.getAttribute('title'),
          class: element.getAttribute('class'),
        })));
        throw new Error(`PRODUCTS_UNVERIFIED: 제외 제품 삭제 컨트롤을 찾지 못했습니다: ${JSON.stringify(diagnostics).slice(0, 1_000)}`);
      }
      await removeControl.click();
      const dialog = page.locator('[role="dialog"]:visible').last();
      if (await dialog.count()) {
        const confirm = dialog.getByRole('button', { name: /^(Remove|Delete|Confirm)$/i })
          .filter({ visible: true }).last();
        if (await confirm.count()) await confirm.click();
      }
      let removed = false;
      for (let attempt = 0; attempt < 30; attempt += 1) {
        if (await table.locator('tbody tr').filter({ visible: true }).count() < beforeCount) {
          removed = true;
          break;
        }
        await page.waitForTimeout(100);
      }
      assert(removed, 'PRODUCTS_UNVERIFIED: 제외 제품 삭제 결과를 확인하지 못했습니다.');
      table = await visibleProductTable(page);
      rows = table.locator('tbody tr').filter({ visible: true });
    }
    rowTexts = await rows.allInnerTexts();
  }
  const missing = products.filter(product => !rowTexts.some(text => includesName(text, product.name)));

  if (missing.length && applyChanges) {
    await page.getByRole('button', { name: 'Add products', exact: true }).click();
    const drawer = page.locator('[data-tid="m4b_drawer"]:visible').last();
    await drawer.waitFor({ state: 'visible' });
    for (const product of missing) {
      const checkbox = drawer.locator(`input[type="checkbox"][value="${product.id}"]`);
      await checkbox.waitFor({ state: 'attached' });
      assert(!await checkbox.isDisabled(), `PRODUCTS_UNVERIFIED: ${product.name} 제품을 선택할 수 없습니다.`);
      if (!await checkbox.isChecked()) await checkbox.evaluate(element => element.click());
      assert(await checkbox.isChecked(), `PRODUCTS_UNVERIFIED: ${product.name} 제품 선택을 확인하지 못했습니다.`);
    }
    await drawer.getByRole('button', { name: 'Add', exact: true }).click();
    await drawer.waitFor({ state: 'hidden' });
    table = await visibleProductTable(page);
    rows = table.locator('tbody tr').filter({ visible: true });
    rowTexts = await rows.allInnerTexts();
  }

  assert(rowTexts.length === products.length,
    `PRODUCTS_UNVERIFIED: 제품 수가 계획과 다릅니다: ${rowTexts.length} != ${products.length}`);
  for (const product of products) {
    assert(rowTexts.some(text => includesName(text, product.name)),
      `PRODUCTS_UNVERIFIED: 제품이 없습니다: ${product.name}`);
  }
  return { count: rowTexts.length, names: products.map(product => product.name) };
}

export async function configureInvitationText(page, invitationText, { applyChanges = true } = {}) {
  if (invitationText == null) return null;
  const input = page.locator('#target_complete_details_message_input').filter({ visible: true }).first();
  await input.waitFor({ state: 'visible' });
  if (applyChanges) await input.fill(invitationText);
  const actual = await input.inputValue();
  assert(actual === invitationText, 'INVITATION_TEXT_UNVERIFIED: 초대장 본문이 계획값과 다릅니다.');
  return actual;
}

export async function configureSampleSettings(page, sampleSettingsMode) {
  if (sampleSettingsMode == null) return null;
  assert(sampleSettingsMode === 'PRODUCT_LEVEL',
    `SAMPLE_SETTINGS_UNVERIFIED: 지원하지 않는 샘플 설정입니다: ${sampleSettingsMode}`);
  let radio = page.locator('input[type="radio"][value="follow"]').last();
  if (!await radio.count()) {
    const sectionHeader = page.getByText('Set up free samples', { exact: true })
      .filter({ visible: true }).last();
    await sectionHeader.waitFor({ state: 'visible' });
    await sectionHeader.click();
    radio = page.locator('input[type="radio"][value="follow"]').last();
    await radio.waitFor({ state: 'attached' });
  }
  await radio.waitFor({ state: 'attached' });
  if (!await radio.isChecked()) {
    const label = radio.locator('xpath=ancestor::label[1]');
    if (!await label.isVisible()) {
      const sectionHeader = page.getByText('Set up free samples', { exact: true })
        .filter({ visible: true }).last();
      await sectionHeader.waitFor({ state: 'visible' });
      await sectionHeader.click();
      await label.waitFor({ state: 'visible' });
    }
    await radio.evaluate(element => element.click());
  }
  await page.waitForFunction(
    element => element instanceof HTMLInputElement && element.checked,
    await radio.elementHandle(),
  );
  assert(await radio.isChecked(),
    'SAMPLE_SETTINGS_UNVERIFIED: product-level sample settings 선택을 확인하지 못했습니다.');
  return { mode: sampleSettingsMode, value: await radio.getAttribute('value') };
}

export async function invitationIdFromSuccessPage(page, { excludeIds = [] } = {}) {
  const excluded = new Set(excludeIds.map(String));
  const urls = [...await page.locator('a[href]').evaluateAll(links => links.map(link => link.href)), page.url()];
  const found = new Set();
  for (const value of urls) {
    try {
      const url = new URL(value);
      const candidates = [
        url.searchParams.get('invitation_id'),
        ...[...url.pathname.matchAll(/(?:^|\/)(\d{10,})(?:\/|$)/g)].map(match => match[1]),
      ];
      for (const candidate of candidates) {
        if (/^\d+$/.test(String(candidate || '')) && !excluded.has(String(candidate))) found.add(String(candidate));
      }
    } catch { /* Ignore non-URL href values. */ }
  }
  const text = await page.locator('body').innerText();
  const match = /Invitation\s*ID\s*:?\s*(\d{10,})/i.exec(text);
  if (match?.[1] && !excluded.has(match[1])) found.add(match[1]);
  return found.size === 1 ? [...found][0] : null;
}

export async function invitationIdFromInvitationList(page, invitationName, {
  excludeIds = [],
  listUrl = collaborationListUrl,
  attempts = 6,
  rowTimeoutMs = 15_000,
  retryDelayMs = 2_000,
} = {}) {
  const excluded = new Set(excludeIds.map(String));
  const listPage = await page.context().newPage();
  try {
    await listPage.goto(listUrl, { waitUntil: 'domcontentloaded' });
    for (let attempt = 0; attempt < attempts; attempt += 1) {
      if (/login/i.test(listPage.url())) throw new Error('SESSION_EXPIRED: TikTok 로그인이 필요합니다.');
      if (await listPage.getByText(/captcha|verification code|verify your identity/i).filter({ visible: true }).count()) {
        throw new Error('AUTH_CHALLENGE: CAPTCHA 또는 추가 인증이 필요합니다.');
      }
      try {
        const rows = listPage.locator('tr').filter({ has: listPage.getByText(String(invitationName), { exact: true }) });
        await rows.first().waitFor({ state: 'visible', timeout: rowTimeoutMs });
        const rowCount = await rows.count();
        for (let index = 0; index < rowCount; index += 1) {
          const row = rows.nth(index);
          const roleView = row.getByRole('button', { name: 'View', exact: true }).filter({ visible: true });
          const textView = row.getByText('View', { exact: true }).filter({ visible: true });
          const view = await roleView.count() ? roleView.last() : textView.last();
          if (!await view.count()) continue;
          const pagesBeforeView = new Set(listPage.context().pages());
          await view.evaluate(element => element.click());
          let detailPage = null;
          let openedPopup = false;
          const detailStarted = Date.now();
          while (Date.now() - detailStarted < 10_000) {
            const popup = listPage.context().pages().find(candidate =>
              !pagesBeforeView.has(candidate) && /target-invitation\/detail/i.test(candidate.url()));
            if (popup) {
              detailPage = popup;
              openedPopup = true;
              break;
            }
            if (/target-invitation\/detail/i.test(listPage.url())) {
              detailPage = listPage;
              break;
            }
            await listPage.waitForTimeout(100);
          }
          if (!detailPage) continue;
          const invitationId = new URL(detailPage.url()).searchParams.get('invitation_id');
          if (/^\d+$/.test(String(invitationId || '')) && !excluded.has(String(invitationId))) {
            if (openedPopup) await detailPage.close().catch(() => {});
            return String(invitationId);
          }
          if (openedPopup) await detailPage.close().catch(() => {});
          else {
            await listPage.goBack({ waitUntil: 'domcontentloaded' });
            await listPage.waitForTimeout(500);
          }
        }
      } catch { /* The new invitation row can take time to appear; retry the list. */ }
      if (attempt === attempts - 1) break;
      await listPage.goto(listUrl, { waitUntil: 'domcontentloaded' });
      await listPage.waitForTimeout(retryDelayMs);
    }
    return null;
  } finally {
    await listPage.close().catch(() => {});
  }
}

export async function confirmInvitationAfterSend(page, state, item) {
  const config = state.config;
  const success = page.getByText('Collab invite sent!', { exact: true });
  const excludeIds = [
    config.base_template_id, config.promoted_template_id,
    ...state.tags.map(candidate => candidate.invitation_id),
  ].filter(Boolean);
  let successSource = null;
  let initialError = null;
  try {
    await waitForInvitationSendResult(page, config);
    successSource = 'SUCCESS_PAGE';
    const invitationId = await invitationIdFromSuccessPage(page, { excludeIds });
    if (invitationId) return { confirmed: true, source: successSource, invitationId };
  } catch (error) {
    initialError = error;
  }

  const reloadLimit = successSource ? 0 : Math.max(0, Number(config.post_send_reload_retry_limit ?? 1));
  for (let attempt = 0; attempt < reloadLimit; attempt += 1) {
    if (page.isClosed()) break;
    try {
      await page.reload({ waitUntil: 'domcontentloaded' });
      if (/login/i.test(page.url())) throw new Error('SESSION_EXPIRED: TikTok 로그인이 필요합니다.');
      if (await page.getByText(/captcha|verification code|verify your identity/i).filter({ visible: true }).count()) {
        throw new Error('AUTH_CHALLENGE: CAPTCHA 또는 추가 인증이 필요합니다.');
      }
      await success.waitFor({ state: 'visible', timeout: 15_000 });
      successSource = 'SUCCESS_PAGE_RELOAD';
      const invitationId = await invitationIdFromSuccessPage(page, { excludeIds });
      if (invitationId) return { confirmed: true, source: successSource, invitationId };
      break;
    } catch (error) {
      if (isFatalError(error)) throw error;
    }
  }

  const listUrl = new URL(collaborationListUrl);
  listUrl.searchParams.set('shop_id', config.shop_id);
  listUrl.searchParams.set('shop_region', config.shop_region);
  const invitationId = await invitationIdFromInvitationList(page, config.invitation_name, {
    excludeIds,
    listUrl: listUrl.toString(),
    attempts: Math.max(2, Number(config.post_send_reconcile_attempts || 4)),
    rowTimeoutMs: Math.max(100, Number(config.post_send_reconcile_row_timeout_ms || 10_000)),
    retryDelayMs: Math.max(500, Number(config.post_send_reconcile_delay_ms || 2_500)),
  });
  if (invitationId) {
    return { confirmed: true, source: successSource || 'INVITATION_LIST', invitationId };
  }

  const error = new Error(
    `POST_SEND_UNCONFIRMED: ${item.tag_name}의 새 초대 ID를 확인하지 못했습니다. `
    + '중복 방지를 위해 Send를 다시 누르지 않습니다.',
  );
  error.cause = initialError;
  throw error;
}

async function promoteFirstSuccessfulInvitation(state, item, page, knownInvitationId = null) {
  if (!state.config.promote_first_success_as_template || state.config.promoted_template_id) return null;
  let invitationId = knownInvitationId;
  if (!invitationId) invitationId = await invitationIdFromSuccessPage(page, { excludeIds: [state.config.base_template_id] });
  if (!invitationId) {
    invitationId = await invitationIdFromInvitationList(page, state.config.invitation_name, {
      excludeIds: [state.config.base_template_id],
    });
  }
  assert(invitationId, 'DUPLICATE_SOURCE_UNVERIFIED: 첫 성공 초대의 invitation ID를 찾지 못했습니다.');
  assert(invitationId !== state.config.base_template_id,
    'DUPLICATE_SOURCE_UNVERIFIED: 첫 성공 초대가 아닌 기존 원본 ID가 감지됐습니다.');
  state.config.promoted_template_id = invitationId;
  state.config.duplicate_source_tag = item.tag_name;
  state.config.duplicate_source_promoted_at = new Date().toISOString();
  state.config.duplicate_url = buildDuplicateInvitationUrl({
    templateId: invitationId,
    shopId: state.config.shop_id,
    shopRegion: state.config.shop_region,
  });
  return invitationId;
}

async function recoverPromotedInvitationSource(state, page) {
  if (!state.config.duplicate_source_error || state.config.promoted_template_id) return null;
  const sourceItem = state.tags.find(item => ['SENT', 'INVITE_SENT'].includes(item.status)
    && /^VERIFIED/.test(String(item.invite_confirmation_status || '')));
  assert(sourceItem, 'DUPLICATE_SOURCE_UNVERIFIED: 복구할 첫 성공 초대 기록이 없습니다.');
  const invitationId = await invitationIdFromInvitationList(page, state.config.invitation_name, {
    excludeIds: [state.config.base_template_id],
  });
  assert(invitationId, 'DUPLICATE_SOURCE_UNVERIFIED: 초대 목록에서 첫 성공 초대 ID를 찾지 못했습니다.');
  state.config.promoted_template_id = invitationId;
  state.config.duplicate_source_tag = sourceItem.tag_name;
  state.config.duplicate_source_promoted_at = new Date().toISOString();
  state.config.duplicate_url = buildDuplicateInvitationUrl({
    templateId: invitationId,
    shopId: state.config.shop_id,
    shopRegion: state.config.shop_region,
  });
  delete state.config.duplicate_source_error;
  delete state.user_action_required;
  return { invitationId, sourceItem };
}

export async function prepareCampaignOffer(page, config) {
  await page.goto(config.duplicate_url, { waitUntil: 'domcontentloaded' });
  if (/login|passport|session_expire/i.test(page.url())) throw new Error('SESSION_EXPIRED: TikTok 로그인이 필요합니다.');
  await page.getByText('Create invitation', { exact: true }).first().waitFor({ state: 'visible' });
  if (await page.getByText(/captcha|verification code|verify your identity/i).filter({ visible: true }).count()) {
    throw new Error('AUTH_CHALLENGE: CAPTCHA 또는 추가 인증이 필요합니다.');
  }
  assert(new URL(page.url()).searchParams.get('shop_id') === config.shop_id, 'OFFER_MISMATCH: Shop ID가 다릅니다.');
  const name = page.getByPlaceholder('Invitation name');
  const date = page.getByPlaceholder(/^(MM\/DD\/YYYY|End date)$/).first();
  await name.fill(config.invitation_name);
  await selectDate(page, config.valid_until);
  const changeProducts = !config.promoted_template_id;
  const readyProducts = await configureInvitationProducts(page, config.products, { applyChanges: changeProducts });
  const commissions = config.product_offers
    ? await configureExactOffer(page, config.product_offers)
    : await configureProductCommissionRates(page, config.standard_commission_rate, config.shop_ads_commission_rate);
  const textProof = await applyInvitationText(page, config.invitation_text);
  const sampleSettings = await configureSampleSettings(page, config.sample_settings_mode);
  assert((await name.inputValue()) === config.invitation_name, 'OFFER_MISMATCH: 초대 이름이 변경됐습니다.');
  assert((await date.inputValue()) === config.valid_until, 'OFFER_MISMATCH: 종료일이 변경됐습니다.');
  if (config.product_offers) await verifyInvitationProducts(page, config.product_offers);
  if (textProof) await configureInvitationText(page, textProof.text, { applyChanges: false });
  return { readyProducts, commissions, sampleSettings };
}

async function prepareInvitation(page, config, item) {
  let lastError;
  const retryLimit = Math.max(0, Number(config.invitation_prepare_retry_limit ?? 2));
  const authRefreshLimit = Math.max(0, Number(config.auth_refresh_retry_limit ?? 1));
  let authRefreshAttempts = 0;
  for (let preparationAttempt = 0; preparationAttempt <= retryLimit; preparationAttempt += 1) {
    try {
      const { commissions, sampleSettings } = await prepareCampaignOffer(page, config);
      const selectedCount = await addTagCreators(page, item.tag_name, item.expected_count, config);
      if (config.require_full_creator_selection) {
        assert(selectedCount === item.expected_count, `선택 가능 인원이 계획과 다릅니다: ${selectedCount}/${item.expected_count}`);
      }
      const overlapCount = await moveInvitationOverlaps(page, selectedCount, config);
      const totalText = page.getByText(/\d+\s*\/\s*50\s*creators in total/i).first();
      const totalCount = parseCreatorCount(await totalText.innerText(), 'creators in total');
      assert(totalCount === selectedCount, `${item.tag_name} 최종 인원이 다릅니다: ${selectedCount} != ${totalCount}`);
      return { selectedCount, overlapCount, commissions, sampleSettings };
    } catch (error) {
      lastError = error;
      if (isFatalError(error) && authRefreshAttempts < authRefreshLimit) {
        authRefreshAttempts += 1;
        process.stderr.write(
          `[${item.tag_name}] AUTH REFRESH RETRY ${authRefreshAttempts}/${authRefreshLimit}: `
          + '현재 페이지를 새로고침한 뒤 같은 작업을 한 번 더 확인합니다.\n',
        );
        await page.reload({ waitUntil: 'domcontentloaded' });
        await page.waitForTimeout(1_000);
        preparationAttempt -= 1;
        continue;
      }
      const decision = invitationPreparationRetryDecision(preparationAttempt, config, {
        fatal: isFatalError(error),
      });
      if (decision.action === 'STOP_FATAL' || decision.action === 'FAIL_TAG_AND_CONTINUE') throw error;
      process.stderr.write(
        `[${item.tag_name}] INVITE PREP RETRY: ${String(error?.message || error).slice(0, 500)} `
        + `새 Duplicate 폼 ${decision.next}/${decision.limit}으로 다시 시도합니다.\n`,
      );
      await page.waitForTimeout(Math.min(2_000, decision.next * 750));
    }
  }
  throw lastError || new Error(`${item.tag_name} 준비를 완료하지 못했습니다.`);
}

async function openMessageCreators(context, invitationPage, previousChatPage = null) {
  const previousUrl = previousChatPage && !previousChatPage.isClosed() ? previousChatPage.url() : null;
  const button = invitationPage.getByRole('button', { name: 'Message creators', exact: true });
  await button.waitFor({ state: 'visible' });
  await button.click();

  for (let attempt = 0; attempt < 150; attempt += 1) {
    const candidates = context.pages().filter(candidate => /affiliate-global\.tiktok\.com\/seller\/im/.test(candidate.url()));
    const newChatPage = candidates.find(candidate => candidate !== previousChatPage);
    const reusedChatPage = previousChatPage
      && !previousChatPage.isClosed()
      && previousChatPage.url() !== previousUrl
      ? previousChatPage
      : null;
    const chatPage = newChatPage || reusedChatPage || (!previousChatPage ? candidates[0] : null);
    if (chatPage) {
      await chatPage.waitForLoadState('domcontentloaded').catch(() => {});
      if (/login/i.test(chatPage.url())) throw new Error('SESSION_EXPIRED: TikTok 로그인이 필요합니다.');
      return chatPage;
    }
    await invitationPage.waitForTimeout(200);
  }
  throw new Error('MESSAGE_PAGE_NOT_OPENED: Cooperation Chat 탭을 찾지 못했습니다.');
}

async function findSendInvitationDialog(chatPage, timeoutMs = 60_000) {
  const title = chatPage.getByText('Send invitation', { exact: true }).filter({ visible: true }).last();
  await title.waitFor({ state: 'visible', timeout: timeoutMs });

  let dialog = title.locator('xpath=ancestor::*[@role="dialog"][1]');
  if (!(await dialog.count())) {
    dialog = title.locator(
      'xpath=ancestor::*[.//button[normalize-space(.)="Share"] and .//*[contains(normalize-space(.), "creators selected")]][1]',
    );
  }
  assert(await dialog.count(), 'Send invitation 모달 범위를 찾지 못했습니다.');
  await dialog.waitFor({ state: 'visible' });
  return dialog;
}

async function leftCreatorListHandles(dialog, expectedCount) {
  const dialogHandle = await dialog.elementHandle();
  assert(dialogHandle, 'Send invitation 모달 DOM을 읽지 못했습니다.');
  const selectTitle = dialog.getByText('Select creators', { exact: true }).filter({ visible: true }).last();
  const previewTitle = dialog.getByText('Preview', { exact: true }).filter({ visible: true }).last();
  await selectTitle.waitFor({ state: 'visible' });
  await previewTitle.waitFor({ state: 'visible' });
  const previewHandle = await previewTitle.elementHandle();
  assert(previewHandle, 'Preview 패널 DOM을 읽지 못했습니다.');

  const candidates = await selectTitle.evaluate((title, { root, preview }) => {
    const collect = (container, predicate = () => true) => {
      const values = [];
      const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
      while (walker.nextNode()) {
        const textNode = walker.currentNode;
        const parent = textNode.parentElement;
        if (!parent || !predicate(parent)) continue;
        const style = window.getComputedStyle(parent);
        const rect = parent.getBoundingClientRect();
        if (style.display === 'none' || style.visibility === 'hidden' || rect.width === 0 || rect.height === 0) continue;
        const value = String(textNode.textContent || '').trim();
        if (/^@[A-Za-z0-9._]+$/.test(value)) values.push(value.slice(1));
      }
      return [...new Set(values)];
    };

    let leftPanel = title;
    while (leftPanel.parentElement && leftPanel.parentElement !== root && !leftPanel.parentElement.contains(preview)) {
      leftPanel = leftPanel.parentElement;
    }
    const previewLeft = preview.getBoundingClientRect().left;
    return {
      structural: collect(leftPanel),
      geometric: collect(root, element => element.getBoundingClientRect().right <= previewLeft),
    };
  }, { root: dialogHandle, preview: previewHandle });

  const ranked = [candidates.structural, candidates.geometric]
    .sort((left, right) => {
      const distance = Math.abs(left.length - expectedCount) - Math.abs(right.length - expectedCount);
      if (distance !== 0) return distance;
      return right.length - left.length;
    });
  const accepted = ranked.find(handles => handles.length >= 1);
  if (accepted) return accepted;
  process.stderr.write(
    `[MESSAGE] 왼쪽 creator handle을 읽지 못했습니다. `
    + `구조 ${candidates.structural.length}, 위치 ${candidates.geometric.length}, 선택 ${expectedCount}; `
    + `Share 후 결과는 미확인으로 기록합니다.\n`,
  );
  return [];
}

async function waitForMessageSelection(chatPage, selectedText, expectedCount, timeoutMs = 2_500) {
  const startedAt = Date.now();
  let selection = parseCreatorSelectionProgress(await selectedText.innerText());
  while (Date.now() - startedAt < timeoutMs) {
    selection = parseCreatorSelectionProgress(await selectedText.innerText());
    assert(
      selection.total === expectedCount,
      `메시지 전체 인원이 초대 인원과 다릅니다: ${selection.total}/${expectedCount}`,
    );
    if (selection.selected === expectedCount) return selection;
    await chatPage.waitForTimeout(100);
  }
  return selection;
}

async function completeMessageSelection(chatPage, dialog, selectedText, expectedCount) {
  let selection = parseCreatorSelectionProgress(await selectedText.innerText());
  if (selection.selected === expectedCount) return selection;

  const roleCheckboxes = dialog.getByRole('checkbox').filter({ visible: true });
  if (await roleCheckboxes.count()) {
    await roleCheckboxes.first().click();
    selection = await waitForMessageSelection(chatPage, selectedText, expectedCount);
    if (selection.selected === expectedCount) return selection;
    if (selection.selected === 0) {
      await roleCheckboxes.first().click();
      selection = await waitForMessageSelection(chatPage, selectedText, expectedCount);
      if (selection.selected === expectedCount) return selection;
    }
  }

  const creatorsLabel = dialog.getByText('Creators', { exact: true }).filter({ visible: true }).first();
  await creatorsLabel.waitFor({ state: 'visible' });
  const labelBox = await creatorsLabel.boundingBox();
  assert(labelBox, '메시지 Creators 헤더 위치를 읽지 못했습니다.');
  const clickY = labelBox.y + (labelBox.height / 2);

  for (const offset of [24, 18, 30]) {
    const clickX = labelBox.x - offset;
    const before = selection.selected;
    await chatPage.mouse.click(clickX, clickY);
    selection = await waitForMessageSelection(chatPage, selectedText, expectedCount);
    if (selection.selected === expectedCount) return selection;
    if (selection.selected === 0) {
      await chatPage.mouse.click(clickX, clickY);
      selection = await waitForMessageSelection(chatPage, selectedText, expectedCount);
      if (selection.selected === expectedCount) return selection;
    }
    if (selection.selected !== before) break;
  }

  return selection;
}

async function selectMessageRecipients(chatPage, dialog, expectedCount, config = {}) {
  const selectedText = dialog.getByText(/\d+\s*\/\s*\d+\s*creators selected/i).last();
  await selectedText.waitFor({ state: 'visible', timeout: 60_000 });
  let selection = parseCreatorSelectionProgress(await selectedText.innerText());
  assert(
    selection.total === expectedCount,
    `메시지 전체 인원이 초대 인원과 다릅니다: ${selection.total}/${expectedCount}`,
  );
  let selectedCount = selection.selected;
  if (selectedCount !== expectedCount) {
    selection = await completeMessageSelection(chatPage, dialog, selectedText, expectedCount);
    selectedCount = selection.selected;
  }
  assert(selectedCount >= 1, `메시지 선택 인원이 0명입니다: ${selectedCount}/${expectedCount}`);
  if (config.require_full_message_selection) {
    assert(selectedCount === expectedCount, `메시지 전원 선택이 필요합니다: ${selectedCount}/${expectedCount}`);
  }
  if (selectedCount !== expectedCount) {
    process.stderr.write(
      `[MESSAGE] 전체선택이 ${selectedCount}/${expectedCount}에서 멈췄습니다. `
      + `Share가 활성화되면 현재 ${selectedCount}명에게 그대로 전송합니다.\n`,
    );
  }

  const handles = await leftCreatorListHandles(dialog, selectedCount);
  const verificationTarget = messageVerificationTarget(selectedCount, handles.length);
  if (handles.length !== selectedCount) {
    process.stdout.write(
      `[MESSAGE] UI 선택 ${selectedCount}명, handle 후보 ${handles.length}명, `
      + `완료 확인 ${verificationTarget}명으로 진행합니다.\n`,
    );
  }
  return { handles, verificationTarget, selectedCount };
}

async function startMessageShare(context, invitationPage, previousChatPage, expectedCount, messageText, config = {}) {
  const chatPage = await openMessageCreators(context, invitationPage, previousChatPage);
  try {
    const dialogTimeoutMs = Math.max(1_000, Number(config.message_dialog_timeout_ms || 20_000));
    const reloadRetries = Math.max(0, Number(config.message_dialog_reload_retries ?? 2));
    let dialog;
    let lastDialogError;
    for (let attempt = 0; attempt <= reloadRetries; attempt += 1) {
      try {
        dialog = await findSendInvitationDialog(chatPage, dialogTimeoutMs);
        break;
      } catch (error) {
        lastDialogError = error;
        if (attempt >= reloadRetries) break;
        process.stderr.write(
          `[MESSAGE] Send invitation 창이 나타나지 않아 Cooperation Chat을 새로고침합니다 `
          + `(${attempt + 1}/${reloadRetries}).\n`,
        );
        await chatPage.reload({ waitUntil: 'domcontentloaded' });
        if (/login/i.test(chatPage.url())) throw new Error('SESSION_EXPIRED: TikTok 로그인이 필요합니다.');
        if (await chatPage.getByText(/captcha|verification code|verify your identity/i).filter({ visible: true }).count()) {
          throw new Error('AUTH_CHALLENGE: CAPTCHA 또는 추가 인증이 필요합니다.');
        }
      }
    }
    if (!dialog) throw lastDialogError;
    const recipients = await selectMessageRecipients(chatPage, dialog, expectedCount, config);
    const cleanMessageText = String(messageText || '').trim();
    assert(cleanMessageText.length >= 1 && cleanMessageText.length <= 500, '메시지 본문은 1~500자여야 합니다.');
    const messageBox = dialog.getByPlaceholder('Write a message', { exact: true }).filter({ visible: true }).last();
    await messageBox.waitFor({ state: 'visible' });
    await messageBox.fill(cleanMessageText);
    assert(
      (await messageBox.inputValue()) === cleanMessageText,
      '메시지 본문이 지정 문구와 정확히 일치하지 않습니다.',
    );
    const share = dialog.getByRole('button', { name: 'Share', exact: true });
    await share.waitFor({ state: 'visible' });
    assert(await share.isEnabled(), '메시지 Share 버튼이 활성화되지 않았습니다.');
    return { chatPage, ...recipients, share };
  } catch (error) {
    error.capturePage = chatPage;
    throw error;
  }
}

async function waitForMessageCompletion(chatPage, handles, verificationTarget, config, onProgress = () => {}) {
  const pollMs = Number(config.message_poll_ms || 2_000);
  const stabilizeMs = Number(config.message_stabilize_ms || 10_000);
  const quietTimeoutMs = Number(config.message_quiet_timeout_ms || 20_000);
  const totalTimeoutMs = Number(config.message_total_timeout_ms || 900_000);
  const started = Date.now();
  let lastProgressAt = started;
  let lastCount = 0;
  let allReachedAt = null;
  let latest = new Map();

  const summarize = reason => {
    const verified = [...latest.values()].slice(0, verificationTarget);
    const delivered = verified.filter(value => value === 'DELIVERED').length;
    const restricted = verified.filter(value => value === 'RESTRICTED').length;
    const actualTarget = Number(config.current_message_target || verificationTarget);
    return {
      delivered,
      restricted,
      verified: verified.length,
      unverified: Math.max(0, actualTarget - verified.length),
      total: actualTarget,
      candidate_count: handles.length,
      monitoring_status: reason,
      elapsed_seconds: Math.round((Date.now() - started) / 100) / 10,
    };
  };

  while (Date.now() - started < totalTimeoutMs) {
    const bodyText = await chatPage.locator('body').innerText();
    latest = classifyMessageOutcomes(
      bodyText,
      handles,
      config.message_text || DEFAULT_INVITATION_SHARE_MESSAGE,
    );
    if (latest.size > lastCount) {
      lastCount = latest.size;
      lastProgressAt = Date.now();
      onProgress({ count: Math.min(lastCount, verificationTarget), total: verificationTarget });
    }
    if (latest.size >= verificationTarget) {
      allReachedAt ||= Date.now();
      if (Date.now() - allReachedAt >= stabilizeMs) {
        return summarize('COMPLETE');
      }
    } else if (Date.now() - lastProgressAt >= quietTimeoutMs) {
      return summarize('QUIET_TIMEOUT_BEST_EFFORT');
    }
    await chatPage.waitForTimeout(pollMs);
  }
  return summarize('TOTAL_TIMEOUT_BEST_EFFORT');
}

function queueForRun(state, options) {
  return state.tags.filter(item => {
    if (item.status === 'PENDING') return true;
    if (item.status === 'INVITE_SENT' || item.status === 'MESSAGE_FAILED') return Boolean(state.config.share_to_im);
    if (item.status === 'FAILED') return Boolean(options['--retry-failed']);
    if (item.status === 'UNCERTAIN' || item.status === 'MESSAGE_UNCERTAIN') {
      if (item.status === 'UNCERTAIN' && options['--retry-uncertain']) {
        assert(options['--confirmed-not-sent'],
          '--retry-uncertain으로 초대를 다시 보내려면 TikTok 목록에서 미발송을 확인한 뒤 --confirmed-not-sent를 함께 사용해야 합니다.');
      }
      return Boolean(options['--retry-uncertain']);
    }
    return false;
  });
}

function isFatalError(error) {
  return /SESSION_EXPIRED|AUTH_CHALLENGE/.test(String(error?.message || error));
}

function isBrowserSurfaceError(error) {
  return /Target page, context or browser has been closed|Page closed|Browser has been closed|Execution context was destroyed|crashed/i
    .test(String(error?.message || error));
}

function requireUserAction(state, { type, item = null, error, request }) {
  state.user_action_required = {
    type,
    tag_name: item?.tag_name || null,
    requested_at: new Date().toISOString(),
    reason: String(error?.message || error).slice(0, 1_000),
    request,
  };
  refreshPlanSummary(state);
}

function clearUserAction(state) {
  delete state.user_action_required;
  refreshPlanSummary(state);
}

async function captureFailure(page, evidenceDir, item, error) {
  await fs.mkdir(evidenceDir, { recursive: true });
  const basename = `${new Date().toISOString().replaceAll(':', '-')}-${item.tag_name}`;
  try { await page.screenshot({ path: path.join(evidenceDir, `${basename}.png`), fullPage: true }); }
  catch { /* Preserve the original error. */ }
  await fs.writeFile(path.join(evidenceDir, `${basename}.txt`), String(error?.stack || error));
}

async function runBatch(options) {
  let state = recoverInterruptedStates(upgradeInvitationCheckpoint(await readJson(options.checkpoint)));
  const queue = queueForRun(state, options);
  assert(queue.length, '전송할 PENDING 태그가 없습니다. status 또는 retry 옵션을 확인하세요.');
  const expected = invitationConfirmation(state, queue);
  process.stdout.write(formatTargetInvitationReview(state, queue));
  await askExact(expected);
  clearUserAction(state);
  if (options['--stop-on-error']) {
    process.stderr.write(
      '[OUTREACH] --stop-on-error는 진단용입니다. Send 전 UI 오류는 새 폼 재시도를 마친 뒤 '
      + '해당 GEN만 FAILED로 남기고 다음 GEN을 계속합니다.\n',
    );
  }
  state.status = 'RUNNING';
  state.started_at ||= new Date().toISOString();
  state.confirmation = expected;
  await writeJsonAtomic(options.checkpoint, state);

  const context = await launchProfile(options.profileDir);
  let page = context.pages()[0] || await context.newPage();
  page.setDefaultTimeout(options.timeoutMs);
  let activeMessage = null;
  let chatPage = null;
  let checkpointWriteFailed = false;

  const settleActiveMessage = async () => {
    if (!activeMessage) return;
    const current = activeMessage;
    activeMessage = null;
    const outcome = await current.promise;
    if (!outcome.ok) {
      const expected = Number(current.item.message_expected_count || current.item.selected_count || current.item.expected_count || 0);
      current.item.status = 'SENT';
      current.item.sent_at = new Date().toISOString();
      current.item.failed_at = new Date().toISOString();
      current.item.message_verified_count = 0;
      current.item.message_unverified_count = expected;
      current.item.message_monitoring_status = 'MONITOR_ERROR_BEST_EFFORT';
      current.item.note = `Message Share was clicked; monitoring error was not retried: ${String(outcome.error?.message || outcome.error).slice(0, 800)}`;
      refreshPlanSummary(state);
      await writeJsonAtomic(options.checkpoint, state);
      await captureFailure(current.chatPage, options.evidenceDir, current.item, outcome.error);
      process.stderr.write(`[${current.item.tag_name}] MESSAGE MONITOR WARNING: ${current.item.note}\n`);
      if (isFatalError(outcome.error)) {
        requireUserAction(state, {
          type: 'AUTHENTICATION',
          item: current.item,
          error: outcome.error,
          request: '메시지 배치는 재전송하지 않습니다. 열린 Chrome에서 로그인·OTP·CAPTCHA를 완료한 뒤 재개해 주세요.',
        });
        await writeJsonAtomic(options.checkpoint, state);
        throw outcome.error;
      }
      return;
    }
    current.item.status = 'SENT';
    current.item.sent_at = new Date().toISOString();
    current.item.message_elapsed_seconds = outcome.result.elapsed_seconds;
    current.item.message_delivered_count = outcome.result.delivered;
    current.item.message_restricted_count = outcome.result.restricted;
    current.item.message_verified_count = outcome.result.verified;
    current.item.message_unverified_count = outcome.result.unverified;
    current.item.message_monitoring_status = outcome.result.monitoring_status;
    delete current.item.message_recovery_active;
    current.item.note = `Invite and message Share completed; delivered=${outcome.result.delivered}; restricted=${outcome.result.restricted}; unverified=${outcome.result.unverified}; monitoring=${outcome.result.monitoring_status}.`;
    refreshPlanSummary(state);
    await writeJsonAtomic(options.checkpoint, state);
    process.stdout.write(
      `[${current.item.tag_name}] MESSAGE COMPLETE ${outcome.result.verified}/${outcome.result.total}명 확인 `
      + `(정상 ${outcome.result.delivered}, 제한 ${outcome.result.restricted}, 미확인 ${outcome.result.unverified}), `
      + `${outcome.result.elapsed_seconds}s\n`,
    );
  };

  const handlePreShareRecoveryFailure = async ({ item, error, capturePage, index, phase }) => {
    if (isFatalError(error) || !state.config.reinvite_on_message_prepare_failure) return false;

    item.status = 'MESSAGE_FAILED';
    item.failed_at = new Date().toISOString();
    const decision = messageReinviteDecision(item, state.config);
    const detail = String(error?.message || error).slice(0, 700);
    state.failures.push({
      tag_name: item.tag_name,
      status: item.status,
      failed_at: item.failed_at,
      error: `${phase}: ${detail}`,
    });

    if (decision.action === 'REINVITE') {
      item.note = `${phase} failed before Message Share; fresh invitation retry ${decision.next}/${decision.limit} queued: ${detail}`;
      refreshPlanSummary(state);
      await writeJsonAtomic(options.checkpoint, state);
      await captureFailure(capturePage, options.evidenceDir, item, error);
      process.stderr.write(
        `[${item.tag_name}] MESSAGE RECOVERY: ${phase} failed; `
        + `fresh invitation ${decision.next}/${decision.limit} will be created.\n`,
      );
      queue.splice(index + 1, 0, item);
      return true;
    }

    item.status = 'SENT';
    item.sent_at = new Date().toISOString();
    delete item.message_recovery_active;
    item.message_monitoring_status = decision.action === 'SKIP_RESUME_UNAVAILABLE'
      ? 'SKIPPED_RESUME_UNAVAILABLE'
      : 'SKIPPED_AFTER_REINVITE';
    item.message_skipped_count = Number(item.selected_count || item.expected_count || 0);
    item.note = `${phase} failed before Message Share after ${decision.used} fresh invitation retries; message skipped and continuing: ${detail}`;
    refreshPlanSummary(state);
    await writeJsonAtomic(options.checkpoint, state);
    await captureFailure(capturePage, options.evidenceDir, item, error);
    process.stderr.write(`[${item.tag_name}] MESSAGE SKIPPED: fresh invitation retry limit reached; continuing.\n`);
    return true;
  };

  try {
    let recoveredSource;
    try {
      recoveredSource = await recoverPromotedInvitationSource(state, page);
    } catch (error) {
      requireUserAction(state, {
        type: isFatalError(error) ? 'AUTHENTICATION' : 'DUPLICATE_SOURCE_CONFIRMATION',
        error,
        request: isFatalError(error)
          ? '열린 Chrome에서 로그인·OTP·CAPTCHA를 완료한 뒤 다시 실행해 주세요.'
          : 'Target Collaboration 목록에서 첫 성공 초대의 View 링크 또는 invitation ID를 확인해 주세요.',
      });
      await writeJsonAtomic(options.checkpoint, state);
      throw error;
    }
    if (recoveredSource) {
      recoveredSource.sourceItem.note = `${recoveredSource.sourceItem.note || 'Success screen verified.'} `
        + `Promoted invitation ${recoveredSource.invitationId} as the Duplicate source after list recovery.`;
      refreshPlanSummary(state);
      await writeJsonAtomic(options.checkpoint, state);
      process.stdout.write(
        `[${recoveredSource.sourceItem.tag_name}] DUPLICATE SOURCE RECOVERED `
        + `${recoveredSource.invitationId}\n`,
      );
    }
    for (let index = 0; index < queue.length; index += 1) {
      const item = queue[index];
      const started = Date.now();
      const reinviteDecision = messageReinviteDecision(item, state.config);
      if (reinviteDecision.action === 'SKIP' || reinviteDecision.action === 'SKIP_RESUME_UNAVAILABLE') {
        item.status = 'SENT';
        item.sent_at = new Date().toISOString();
        delete item.message_recovery_active;
        item.message_monitoring_status = reinviteDecision.action === 'SKIP'
          ? 'SKIPPED_AFTER_REINVITE'
          : 'SKIPPED_RESUME_UNAVAILABLE';
        item.message_skipped_count = Number(item.selected_count || item.expected_count || 0);
        item.note = reinviteDecision.action === 'SKIP'
          ? `Message preparation failed after ${reinviteDecision.used} fresh invitation retries; message skipped and continuing.`
          : 'Stored invitation success pages cannot be restored and fresh reinvites are disabled; message skipped and continuing.';
        refreshPlanSummary(state);
        await writeJsonAtomic(options.checkpoint, state);
        process.stderr.write(`[${item.tag_name}] MESSAGE SKIPPED: ${item.note}\n`);
        continue;
      }

      const messageRecoveryAttempt = reinviteDecision.action === 'REINVITE'
        || item.message_recovery_active === true;
      if (reinviteDecision.action === 'REINVITE') {
        const previousStatus = item.status;
        item.message_reinvite_count = reinviteDecision.next;
        item.message_reinvite_started_at = new Date().toISOString();
        item.message_reinvite_reason = previousStatus;
        item.message_recovery_active = true;
        item.unconfirmed_send_count = 0;
        delete item.success_url;
        delete item.ready_at;
        delete item.send_clicked_at;
        delete item.invite_sent_at;
        delete item.invite_confirmation_status;
        delete item.message_expected_count;
        delete item.message_candidate_count;
        delete item.message_verification_target;
        delete item.message_share_clicked_at;
        process.stderr.write(
          `[${item.tag_name}] MESSAGE PREP RECOVERY: fresh invitation `
          + `${reinviteDecision.next}/${reinviteDecision.limit} will be created.\n`,
        );
      }

      const resumeMessage = reinviteDecision.action !== 'REINVITE' && (
        item.status === 'INVITE_SENT'
        || item.status === 'MESSAGE_FAILED'
        || item.status === 'MESSAGE_UNCERTAIN'
      );

      if (!resumeMessage) {
        item.status = 'PREPARING';
        item.attempts += 1;
        item.started_at = new Date().toISOString();
        delete item.failed_at;
        refreshPlanSummary(state);
        await writeJsonAtomic(options.checkpoint, state);
        process.stdout.write(`[${index + 1}/${queue.length}] ${item.tag_name} 초대 준비\n`);
        try {
          const prepared = await prepareInvitation(page, state.config, item);
          item.selected_count = prepared.selectedCount;
          item.overlap_count = prepared.overlapCount;
          item.status = 'READY';
          item.ready_at = new Date().toISOString();
          refreshPlanSummary(state);
          await writeJsonAtomic(options.checkpoint, state);

          item.status = 'SEND_CLICKED';
          item.send_clicked_at = new Date().toISOString();
          refreshPlanSummary(state);
          await writeJsonAtomic(options.checkpoint, state);
          await page.getByRole('button', { name: 'Send', exact: true }).click();
          const sendConfirmation = await confirmInvitationAfterSend(page, state, item);

          let promotionError = null;
          let promotedTemplateId = null;
          try {
            promotedTemplateId = await promoteFirstSuccessfulInvitation(
              state,
              item,
              page,
              sendConfirmation.invitationId,
            );
          } catch (error) {
            promotionError = error;
            error.invitationAlreadySent = true;
            state.config.duplicate_source_error = String(error?.message || error).slice(0, 1_000);
          }

          item.invite_sent_at = new Date().toISOString();
          item.invitation_id = sendConfirmation.invitationId;
          item.invite_confirmation_status = sendConfirmation.source === 'INVITATION_LIST'
            ? 'VERIFIED_BY_LIST'
            : 'VERIFIED';
          if (sendConfirmation.source !== 'INVITATION_LIST') item.success_url = page.url();
          item.elapsed_seconds = Math.round((Date.now() - started) / 100) / 10;
          const messagePageAvailable = sendConfirmation.source !== 'INVITATION_LIST';
          item.status = state.config.share_to_im && messagePageAvailable ? 'INVITE_SENT' : 'SENT';
          if (!state.config.share_to_im) {
            item.sent_at = item.invite_sent_at;
            item.note = `Invitation verified by ${sendConfirmation.source}; overlap=${prepared.overlapCount}; Share to IM skipped.`;
          } else if (!messagePageAvailable) {
            item.sent_at = item.invite_sent_at;
            item.message_monitoring_status = 'SKIPPED_NO_SUCCESS_PAGE';
            item.message_skipped_count = Number(item.selected_count || item.expected_count || 0);
            item.note = 'Invitation verified in the invitation list after page recovery; Message creators was skipped because no verified success page was available.';
          }
          if (promotedTemplateId) {
            item.note = `${item.note || 'Success screen verified.'} Promoted invitation ${promotedTemplateId} as the Duplicate source.`;
          }
          refreshPlanSummary(state);
          await writeJsonAtomic(options.checkpoint, state);
          process.stdout.write(
            `[${item.tag_name}] INVITE SENT ${prepared.selectedCount}명, `
            + `중복 이동 ${prepared.overlapCount}명, ${item.elapsed_seconds}s\n`,
          );
          if (promotionError) throw promotionError;
        } catch (error) {
          if (error?.invitationAlreadySent) {
            requireUserAction(state, {
              type: 'DUPLICATE_SOURCE_CONFIRMATION',
              item,
              error,
              request: 'Target Collaboration 목록에서 방금 생성된 초대의 View 링크 또는 invitation ID를 확인해 주세요.',
            });
            state.failures.push({
              tag_name: item.tag_name,
              status: item.status,
              failed_at: new Date().toISOString(),
              error: state.config.duplicate_source_error,
            });
            await captureFailure(page, options.evidenceDir, item, error);
            await writeJsonAtomic(options.checkpoint, state);
            throw error;
          }
          const afterSend = item.status === 'SEND_CLICKED';
          const fatal = isFatalError(error);
          if (!afterSend && isBrowserSurfaceError(error)) {
            const recoveryLimit = Math.max(0, Number(state.config.page_recovery_retry_limit ?? 1));
            item.page_recovery_count = Number(item.page_recovery_count || 0) + 1;
            if (item.page_recovery_count <= recoveryLimit) {
              item.status = 'PENDING';
              item.note = `Browser page recovery ${item.page_recovery_count}/${recoveryLimit}; retrying the same tag from checkpoint.`;
              refreshPlanSummary(state);
              await writeJsonAtomic(options.checkpoint, state);
              if (!page.isClosed()) await page.close().catch(() => {});
              try {
                page = await context.newPage();
              } catch (pageError) {
                requireUserAction(state, {
                  type: 'BROWSER_RESTART',
                  item,
                  error: pageError,
                  request: 'Playwright Chrome을 다시 연 뒤 같은 체크포인트로 실행해 주세요.',
                });
                await writeJsonAtomic(options.checkpoint, state);
                throw pageError;
              }
              page.setDefaultTimeout(options.timeoutMs);
              queue.splice(index + 1, 0, item);
              process.stderr.write(`[${item.tag_name}] PAGE RECOVERY: 새 페이지에서 같은 작업을 다시 시도합니다.\n`);
              continue;
            }
          }
          if (messageRecoveryAttempt && !fatal) {
            const handled = await handlePreShareRecoveryFailure({
              item,
              error,
              capturePage: page,
              index,
              phase: afterSend ? 'Fresh invitation confirmation' : 'Fresh invitation preparation',
            });
            if (handled) continue;
          }
          const continueAfterUnconfirmed = afterSend
            && state.config.continue_after_unconfirmed_invite
            && !fatal;
          if (continueAfterUnconfirmed) {
            const retryLimit = Math.max(0, Number(state.config.unconfirmed_invite_retry_limit || 0));
            item.unconfirmed_send_count = Number(item.unconfirmed_send_count || 0) + 1;
            item.failed_at = new Date().toISOString();
            item.elapsed_seconds = Math.round((Date.now() - started) / 100) / 10;
            await captureFailure(page, options.evidenceDir, item, error);

            if (item.unconfirmed_send_count <= retryLimit) {
              item.status = 'FAILED';
              item.invite_confirmation_status = 'RETRY_PENDING';
              item.note = `Send was clicked but the success screen was not confirmed; duplicate retry ${item.unconfirmed_send_count}/${retryLimit} is allowed.`;
              refreshPlanSummary(state);
              await writeJsonAtomic(options.checkpoint, state);
              process.stderr.write(`[${item.tag_name}] INVITE CONFIRMATION WARNING: ${item.note}\n`);
              queue.splice(index + 1, 0, item);
              continue;
            }

            item.status = 'SENT';
            item.invite_sent_at ||= item.send_clicked_at;
            item.sent_at = new Date().toISOString();
            item.invite_confirmation_status = 'ASSUMED_SENT';
            item.message_monitoring_status = 'SKIPPED_NO_SUCCESS_PAGE';
            item.message_skipped_count = Number(item.selected_count || item.expected_count || 0);
            item.note = `Send was clicked ${item.unconfirmed_send_count} times without a success screen; treated as sent, message skipped, continuing to the next tag.`;
            refreshPlanSummary(state);
            await writeJsonAtomic(options.checkpoint, state);
            process.stderr.write(`[${item.tag_name}] INVITE ASSUMED SENT: ${item.note}\n`);
            continue;
          }

          item.status = afterSend ? 'UNCERTAIN' : 'FAILED';
          item.failed_at = new Date().toISOString();
          item.elapsed_seconds = Math.round((Date.now() - started) / 100) / 10;
          item.note = String(error?.message || error).slice(0, 1000);
          state.failures.push({
            tag_name: item.tag_name,
            status: item.status,
            failed_at: item.failed_at,
            error: item.note,
          });
          refreshPlanSummary(state);
          await writeJsonAtomic(options.checkpoint, state);
          await captureFailure(page, options.evidenceDir, item, error);
          process.stderr.write(`[${item.tag_name}] ${item.status}: ${item.note}\n`);
          if (fatal) {
            requireUserAction(state, {
              type: 'AUTHENTICATION',
              item,
              error,
              request: '열린 Chrome에서 로그인·OTP·CAPTCHA를 완료한 뒤 같은 체크포인트로 다시 실행해 주세요.',
            });
            await writeJsonAtomic(options.checkpoint, state);
            throw error;
          }
          if (afterSend) {
            requireUserAction(state, {
              type: 'INVITATION_CONFIRMATION',
              item,
              error,
              request: 'Target Collaboration 목록에서 해당 콜라보 이름의 새 초대가 생성됐는지 확인해 주세요. 확인 전에는 재발송하지 않습니다.',
            });
            await writeJsonAtomic(options.checkpoint, state);
            throw error;
          }
          continue;
        }
      } else {
        assert(item.success_url, `${item.tag_name} 초대 성공 URL이 없어 메시지를 안전하게 재개할 수 없습니다.`);
        await page.goto(item.success_url, { waitUntil: 'domcontentloaded' });
        await page.getByText('Collab invite sent!', { exact: true }).waitFor({ state: 'visible', timeout: 60_000 });
      }

      if (!state.config.share_to_im || item.message_monitoring_status === 'SKIPPED_NO_SUCCESS_PAGE') continue;

      // The next invitation is prepared while the previous Share runs. Never open the
      // next Message creators page until the previous batch has an explicit result for all recipients.
      await settleActiveMessage();

      try {
        item.status = 'MESSAGE_PREPARING';
        refreshPlanSummary(state);
        await writeJsonAtomic(options.checkpoint, state);
        const preparedMessage = await startMessageShare(
          context,
          page,
          chatPage,
          item.selected_count || item.expected_count,
          state.config.message_text || DEFAULT_INVITATION_SHARE_MESSAGE,
          state.config,
        );
        chatPage = preparedMessage.chatPage;
        chatPage.setDefaultTimeout(options.timeoutMs);
        item.message_expected_count = preparedMessage.selectedCount;
        item.message_candidate_count = preparedMessage.handles.length;
        item.message_verification_target = preparedMessage.verificationTarget;
        item.status = 'MESSAGE_SHARE_CLICKED';
        item.message_share_clicked_at = new Date().toISOString();
        delete item.message_recovery_active;
        refreshPlanSummary(state);
        await writeJsonAtomic(options.checkpoint, state);
        await preparedMessage.share.click();
        const promise = waitForMessageCompletion(
          chatPage,
          preparedMessage.handles,
          preparedMessage.verificationTarget,
          {
            ...state.config,
            current_message_target: preparedMessage.selectedCount,
          },
          progress => process.stdout.write(`[${item.tag_name}] MESSAGE ${progress.count}/${progress.total}\n`),
        ).then(
          result => ({ ok: true, result }),
          error => ({ ok: false, error }),
        );
        activeMessage = { item, chatPage, promise };
      } catch (error) {
        const afterShare = item.status === 'MESSAGE_SHARE_CLICKED';
        const fatal = isFatalError(error);
        if (!afterShare && !fatal) {
          const handled = await handlePreShareRecoveryFailure({
            item,
            error,
            capturePage: error.capturePage || chatPage || page,
            index,
            phase: 'Message preparation',
          });
          if (handled) continue;
        }
        item.status = afterShare ? 'SENT' : 'MESSAGE_FAILED';
        item.failed_at = new Date().toISOString();
        if (afterShare) {
          const expected = Number(item.message_expected_count || item.selected_count || item.expected_count || 0);
          item.sent_at = new Date().toISOString();
          item.message_verified_count = 0;
          item.message_unverified_count = expected;
          item.message_monitoring_status = 'POST_SHARE_ERROR_BEST_EFFORT';
          delete item.message_recovery_active;
          item.note = `Message Share may have been accepted; no automatic retry: ${String(error?.message || error).slice(0, 800)}`;
        } else {
          item.note = String(error?.message || error).slice(0, 1000);
          state.failures.push({
            tag_name: item.tag_name,
            status: item.status,
            failed_at: item.failed_at,
            error: item.note,
          });
        }
        refreshPlanSummary(state);
        await writeJsonAtomic(options.checkpoint, state);
        await captureFailure(error.capturePage || chatPage || page, options.evidenceDir, item, error);
        process.stderr.write(`[${item.tag_name}] ${afterShare ? 'MESSAGE WARNING' : item.status}: ${item.note}\n`);
        if (fatal) {
          requireUserAction(state, {
            type: 'AUTHENTICATION',
            item,
            error,
            request: afterShare
              ? '메시지는 다시 보내지 않습니다. 열린 Chrome에서 로그인·OTP·CAPTCHA를 완료한 뒤 재개해 주세요.'
              : '열린 Chrome에서 로그인·OTP·CAPTCHA를 완료한 뒤 같은 체크포인트로 다시 실행해 주세요.',
          });
          await writeJsonAtomic(options.checkpoint, state);
        }
        if (fatal || (!afterShare && options['--stop-on-error'])) throw error;
      }
    }
    await settleActiveMessage();
  } catch (error) {
    checkpointWriteFailed = /CHECKPOINT_(?:WRITE|VERIFY)_FAILED/.test(String(error?.message || error));
    if (!state.user_action_required) {
      const browserFailure = isBrowserSurfaceError(error);
      requireUserAction(state, {
        type: checkpointWriteFailed ? 'CHECKPOINT_FILE' : (browserFailure ? 'BROWSER_RESTART' : 'OPERATION_REVIEW'),
        error,
        request: checkpointWriteFailed
          ? '체크포인트 파일을 사용 중인 프로그램을 닫거나 파일 잠금을 해제한 뒤 재개해 주세요. 저장 확인 전에는 외부 작업을 다시 실행하지 않습니다.'
          : (browserFailure
            ? 'Playwright Chrome을 다시 연 뒤 같은 체크포인트로 실행해 주세요.'
            : '기록된 오류와 증거 화면을 확인한 뒤 같은 체크포인트로 재개해 주세요.'),
      });
      if (!checkpointWriteFailed) await writeJsonAtomic(options.checkpoint, state);
    }
    process.stderr.write(`[OUTREACH WAITING USER] ${state.user_action_required?.request || error.message}\n`);
    throw error;
  } finally {
    if (activeMessage) {
      try { await settleActiveMessage(); }
      catch (error) { process.stderr.write(`[MESSAGE FINALIZE] ${error.message}\n`); }
    }
    refreshPlanSummary(state);
    if (state.counts.sent === state.counts.total) state.completed_at = new Date().toISOString();
    if (!checkpointWriteFailed) await writeJsonAtomic(options.checkpoint, state);
    await context.close();
  }
  process.stdout.write(JSON.stringify({
    status: state.status,
    counts: state.counts,
    checkpoint: options.checkpoint,
    failures: state.failures.slice(-20),
  }, null, 2) + '\n');
  return state;
}

async function runLogin(options) {
  const context = await launchProfile(options.profileDir);
  const page = context.pages()[0] || await context.newPage();
  try {
    await page.goto(collaborationListUrl, { waitUntil: 'domcontentloaded' });
    await waitForEnter('열린 Chrome에서 TikTok 로그인을 완료하고 Target Collaboration 화면 접근을 확인하세요.');
  } finally { await context.close(); }
}

async function runStatus(options) {
  const state = recoverInterruptedStates(upgradeInvitationCheckpoint(await readJson(options.checkpoint)));
  await writeJsonAtomic(options.checkpoint, state);
  process.stdout.write(JSON.stringify({
    status: state.status,
    config: state.config,
    counts: state.counts,
    estimate: state.estimate,
    recent_failures: state.failures.slice(-20),
    user_action_required: state.user_action_required || null,
    checkpoint: options.checkpoint,
  }, null, 2) + '\n');
  return state;
}

export async function main(args = process.argv.slice(2)) {
  const options = parseOptions(args);
  if (options.command === 'login') return runLogin(options);
  if (options.command === 'plan') return runPlan(options);
  if (options.command === 'run') return runBatch(options);
  return runStatus(options);
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptFile) {
  try { await main(); }
  catch (error) { process.stderr.write(`ERROR: ${error.message}\n`); process.exitCode = 1; }
}
