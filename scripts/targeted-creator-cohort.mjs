#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { launchProfile, defaultProfile } from './browser-profile.mjs';
import {
  applyTag,
  openManagedPage,
  readCreatorRows,
  refreshBatchTagMode,
  verifyTagOnCurrentPage,
} from './campaign-gen-tagging.mjs';

const scriptFile = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptFile), '..');
const defaultShopId = '8651858975596646872';
const defaultState = path.join(root, '.local', 'targeted-creator-cohort', 'current.json');

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function creatorManagementUrl({ shopId, shopRegion }) {
  return `https://affiliate-global.tiktok.com/affiliate/assets/creator-management?view_blocked_creator=&shop_region=${encodeURIComponent(shopRegion)}&shop_id=${encodeURIComponent(shopId)}`;
}

function parseOptions(args) {
  const command = args[0];
  const commands = new Set(['discover', 'inspect', 'inspect-manage', 'plan', 'run', 'audit', 'status']);
  assert(commands.has(command), '명령은 discover, inspect, inspect-manage, plan, run, audit, status 중 하나여야 합니다.');
  const valueFlags = new Set(['--handle', '--campaign-file', '--state', '--profile-dir', '--timeout-ms', '--shop-id',
    '--category', '--min-level', '--limit']);
  const booleanFlags = new Set(['--replace', '--apply']);
  const raw = { command };
  for (let index = 1; index < args.length; index += 1) {
    const key = args[index];
    if (booleanFlags.has(key)) {
      raw[key] = true;
      continue;
    }
    const value = args[index + 1];
    assert(valueFlags.has(key) && value != null && !value.startsWith('--'), `잘못된 옵션: ${key}`);
    raw[key] = value;
    index += 1;
  }
  if (command === 'run') assert(raw['--apply'], '실제 추가·태깅에는 --apply가 필요합니다.');
  assert(!raw['--shop-id'] || /^\d+$/.test(raw['--shop-id']), '--shop-id는 숫자 Shop ID여야 합니다.');
  return {
    ...raw,
    command,
    handle: raw['--handle'] ? String(raw['--handle']).trim().replace(/^@/, '') : null,
    campaignFile: raw['--campaign-file'] ? path.resolve(raw['--campaign-file']) : null,
    stateFile: path.resolve(raw['--state'] || defaultState),
    profileDir: path.resolve(raw['--profile-dir'] || defaultProfile),
    shopId: raw['--shop-id'] || defaultShopId,
    shopRegion: 'US',
    timeoutMs: raw['--timeout-ms'] ? Number(raw['--timeout-ms']) : 30_000,
  };
}

async function exists(file) {
  try { await fs.access(file); return true; } catch { return false; }
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const pending = `${file}.${process.pid}.pending`;
  await fs.writeFile(pending, `${JSON.stringify(value, null, 2)}\n`);
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try { await fs.rename(pending, file); return; }
    catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) || attempt === 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}

function normalizeHandle(value) {
  return String(value || '').trim().replace(/^@/, '').toLowerCase();
}

export function discoveryCandidates(rows, minimumLevel) {
  const candidates = new Map();
  for (const row of rows) {
    const handle = normalizeHandle(row.handle);
    if (row.selectable && /^\w[\w.]{0,99}$/.test(handle) && row.level >= minimumLevel) {
      candidates.set(handle, { handle, level: row.level });
    }
  }
  return [...candidates.values()];
}

async function discover(options) {
  const minimumLevel = Number(options['--min-level'] || 3);
  const limit = Number(options['--limit'] || 50);
  const category = String(options['--category'] || 'Beauty & Personal Care').trim();
  assert(category, '--category에는 TikTok 화면의 카테고리 이름을 입력하세요.');
  assert(Number.isInteger(minimumLevel) && minimumLevel >= 1 && minimumLevel <= 7, '--min-level은 1~7입니다.');
  assert(Number.isInteger(limit) && limit >= 1 && limit <= 250, '--limit은 1~250입니다.');
  const context = await launchProfile(options.profileDir);
  try {
    const page = await openFindCreators(context.pages()[0] || await context.newPage(), options);
    const choose = async (label, values) => {
      await page.getByText(label, { exact: true }).filter({ visible: true }).last().click();
      for (const value of values) {
        const box = page.getByText(value, { exact: true }).filter({ visible: true }).last()
          .locator('xpath=..').locator('input[type="checkbox"]');
        await box.waitFor({ state: 'attached' });
        if (!await box.isChecked()) await box.evaluate(input => input.click());
        assert(await box.isChecked(), `${label} 필터를 확인하지 못했습니다.`);
      }
      await page.keyboard.press('Escape');
    };
    const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    await choose('Product category', [new RegExp(`^${escape(category)}(?: \\(\\d+\\))?$`, 'i')]);
    await choose('Creator level', Array.from({length:8-minimumLevel}, (_, i) => new RegExp(`^Lv\\.\\s*${minimumLevel+i}$`, 'i')));
    const candidates = new Map();
    let stagnant = 0;
    for (let scan = 0; scan < 30 && candidates.size < limit && stagnant < 3; scan += 1) {
      const before = candidates.size;
      const raw = await page.getByRole('row').evaluateAll(rows => rows.map(row => {
        const box = row.querySelector('input[type="checkbox"][value]');
        const cell = row.querySelector('td, [role="cell"]');
        const text = row.innerText || '';
        return {
          selectable: Boolean(box && !box.disabled && box.getAttribute('aria-disabled') !== 'true'),
          handle: (cell?.innerText || text).trim().split(/\s+/)[0] || text.trim().split(/\s+/)[0],
          level: Number(/\bLv\.?\s*(\d+)\b/i.exec(text)?.[1] || 0),
        };
      }));
      for (const candidate of discoveryCandidates(raw, minimumLevel)) {
        if (candidates.size >= limit) break;
        candidates.set(candidate.handle, candidate);
      }
      if (candidates.size >= limit) break;
      const more = page.getByText('View more', { exact: true }).filter({ visible: true }).last();
      if (await more.count()) await more.click();
      else {
        const lastRow = page.getByRole('row').last();
        if (!await lastRow.count()) break;
        await lastRow.scrollIntoViewIfNeeded();
      }
      await page.waitForTimeout(800);
      stagnant = candidates.size === before ? stagnant + 1 : 0;
    }
    return { status: 'READ_ONLY', category, minimum_level: minimumLevel, count: candidates.size, candidates: [...candidates.values()] };
  } finally { await context.close(); }
}

async function openFindCreators(page, options) {
  page.setDefaultTimeout(options.timeoutMs);
  await page.goto(creatorManagementUrl(options), { waitUntil: 'domcontentloaded' });
  await page.getByText('Creator name', { exact: false }).filter({ visible: true }).first()
    .waitFor({ state: 'visible', timeout: options.timeoutMs });
  const nav = page.getByText('Find creators', { exact: true }).filter({ visible: true }).first();
  await nav.waitFor({ state: 'visible', timeout: options.timeoutMs });
  await nav.evaluate(element => element.click());
  await page.locator('input[placeholder*="Search" i]').filter({ visible: true }).first()
    .waitFor({ state: 'visible', timeout: options.timeoutMs });
  return page;
}

async function exactFindCreatorRow(page, handle, options) {
  const search = page.locator('input[placeholder*="Search" i]').filter({ visible: true }).first();
  await search.fill(`@${handle}`);
  await search.press('Enter');
  await page.getByRole('button', { name: 'Invite', exact: true }).filter({ visible: true }).first()
    .waitFor({ state: 'visible', timeout: options.timeoutMs });
  const candidates = page.getByRole('row').filter({ has: page.getByText(handle, { exact: true }) }).filter({ visible: true });
  const expected = normalizeHandle(handle);
  for (let index = 0; index < await candidates.count(); index += 1) {
    const row = candidates.nth(index);
    if (!(await row.getByRole('checkbox').count())) continue;
    const text = (await row.innerText()).replace(/\s+/g, ' ').trim();
    if (normalizeHandle(text.split(/\s+/)[0]) !== expected) continue;
    const checkbox = row.getByRole('checkbox').first();
    return { row, checkbox, text, creatorId: await checkbox.getAttribute('value') };
  }
  throw new Error(`EXACT_CREATOR_NOT_FOUND: @${handle}`);
}

function validateCreator(result, item) {
  const levelPattern = new RegExp(`\\bLv\\.?\\s*${item.expected_level}\\b`, 'i');
  assert(levelPattern.test(result.text), `LEVEL_DRIFT: @${item.handle}가 현재 L${item.expected_level}가 아닙니다.`);
  if (item.required_category) {
    assert(result.text.toLowerCase().includes(String(item.required_category).toLowerCase()),
      `CATEGORY_DRIFT: @${item.handle}에 ${item.required_category}가 보이지 않습니다.`);
  }
  assert(result.creatorId, `CREATOR_ID_MISSING: @${item.handle}`);
}

async function selectedCount(page) {
  const label = page.getByText(/\d+\s*\/\s*50\s+creator(?:s)? selected/i).filter({ visible: true }).first();
  if (!(await label.count())) return null;
  const match = /(\d+)\s*\/\s*50/i.exec(await label.innerText());
  return match ? Number(match[1]) : null;
}

async function waitForSelectedCount(page, expected, timeoutMs) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (await selectedCount(page) === expected) return;
    await page.waitForTimeout(100);
  }
  throw new Error(`선택 인원이 ${expected}명으로 확인되지 않았습니다. 현재 값: ${await selectedCount(page)}`);
}

async function selectFindCreators(page, items, options) {
  let selected = await selectedCount(page);
  assert(selected === 0, `Find creators에 이전 선택 ${selected}명이 남아 있습니다.`);
  for (const item of items) {
    const result = await exactFindCreatorRow(page, item.handle, options);
    validateCreator(result, item);
    const checkboxControl = result.checkbox.locator('xpath=ancestor::label[1]');
    if (await checkboxControl.count()) await checkboxControl.click({ force: true });
    else await result.checkbox.click({ force: true });
    selected += 1;
    await waitForSelectedCount(page, selected, options.timeoutMs);
    process.stdout.write(`${JSON.stringify({ selected, handle: item.handle, level: item.expected_level })}\n`);
  }
  return selected;
}

async function visibleTexts(locator, limit = 80) {
  const values = await locator.filter({ visible: true }).allTextContents();
  return [...new Set(values.map(value => value.replace(/\s+/g, ' ').trim()).filter(Boolean))].slice(0, limit);
}

async function inspect(options) {
  const context = await launchProfile(options.profileDir);
  try {
    const page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(options.timeoutMs);
    await page.goto(creatorManagementUrl(options), { waitUntil: 'domcontentloaded' });
    await page.getByText('Creator name', { exact: false }).filter({ visible: true }).first()
      .waitFor({ state: 'visible', timeout: options.timeoutMs });

    const findCreators = page.getByText('Find creators', { exact: true }).filter({ visible: true }).first();
    if (options.command === 'inspect' && await findCreators.count()) {
      await findCreators.evaluate(element => element.click());
      await page.waitForLoadState('domcontentloaded');
      await page.waitForTimeout(2_000);
    }

    if (options.handle) {
      const search = page.locator('input[placeholder*="Search" i]').filter({ visible: true }).first();
      await search.waitFor({ state: 'visible', timeout: options.timeoutMs });
      await search.fill(`@${options.handle}`);
      await search.press('Enter');
      await page.getByText(options.handle, { exact: true }).filter({ visible: true }).first()
        .waitFor({ state: 'visible', timeout: options.timeoutMs });
      await page.getByRole('button', { name: 'Invite', exact: true }).filter({ visible: true }).first()
        .waitFor({ state: 'visible', timeout: options.timeoutMs });
    }

    const inputs = await page.locator('input:visible').evaluateAll(elements => elements.map(element => ({
      type: element.getAttribute('type'),
      placeholder: element.getAttribute('placeholder'),
      ariaLabel: element.getAttribute('aria-label'),
    })));
    const handleMatches = options.handle
      ? await page.getByText(options.handle, { exact: true }).filter({ visible: true }).evaluateAll(elements => elements.map(element => {
        const row = element.closest('[role="row"], tr, [class*="table-row"], [class*="list-item"]');
        return {
          tag: element.tagName,
          className: element.className,
          parentText: (element.parentElement?.innerText || '').replace(/\s+/g, ' ').slice(0, 1_000),
          rowText: (row?.innerText || '').replace(/\s+/g, ' ').slice(0, 2_000),
          rowHtml: (row?.outerHTML || '').slice(0, 3_000),
        };
      }))
      : [];
    const tables = page.getByRole('table').filter({ visible: true });
    const tableDetails = [];
    for (let index = 0; index < await tables.count(); index += 1) {
      const table = tables.nth(index);
      tableDetails.push({
        text: (await table.innerText()).replace(/\s+/g, ' ').slice(0, 2_000),
        row_count: await table.getByRole('row').count(),
        checkbox_count: await table.getByRole('checkbox').count(),
      });
    }
    const result = {
      url: page.url(),
      title: await page.title(),
      inputs,
      handle_matches: handleMatches,
      buttons: await visibleTexts(page.getByRole('button')),
      links: await visibleTexts(page.getByRole('link')),
      headings: await visibleTexts(page.getByRole('heading')),
      tables: tableDetails,
      body_excerpt: (await page.locator('body').innerText()).replace(/\s+/g, ' ').slice(0, 4_000),
    };
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    await context.close();
  }
}

function publicSummary(state) {
  return {
    status: state.status,
    tag_name: state.tag_name,
    expected_count: state.expected_count,
    validated_count: state.items.filter(item => item.status === 'VALIDATED' || item.status === 'TAGGED').length,
    level_distribution: state.level_distribution,
    confirmation: state.confirmation,
  };
}

async function plan(options) {
  assert(options.campaignFile, 'plan에는 --campaign-file이 필요합니다.');
  if (await exists(options.stateFile)) assert(options['--replace'], `계획 파일이 이미 있습니다. --replace가 필요합니다: ${options.stateFile}`);
  const campaign = await readJson(options.campaignFile);
  const handles = campaign.handles.map(normalizeHandle);
  assert(handles.length >= 1 && handles.length <= 50, 'handles는 1~50명이어야 합니다.');
  assert(new Set(handles).size === handles.length, 'handles에 중복이 있습니다.');
  const expectedLevel = Number(campaign.expected_level);
  assert(Number.isInteger(expectedLevel), 'expected_level이 필요합니다.');
  const tagName = String(campaign.tag_name || '').trim();
  assert(tagName && !/\s/.test(tagName), 'tag_name이 필요하며 공백을 포함할 수 없습니다.');
  const items = handles.map(handle => ({
    handle,
    expected_level: expectedLevel,
    required_category: campaign.required_category || null,
    status: 'PENDING',
  }));

  const context = await launchProfile(options.profileDir);
  try {
    const page = await openFindCreators(context.pages()[0] || await context.newPage(), options);
    const seenIds = new Set();
    for (const item of items) {
      const result = await exactFindCreatorRow(page, item.handle, options);
      validateCreator(result, item);
      assert(!seenIds.has(result.creatorId), `중복 creator ID가 발견됐습니다: @${item.handle}`);
      seenIds.add(result.creatorId);
      item.creator_id = result.creatorId;
      item.status = 'VALIDATED';
      process.stdout.write(`${JSON.stringify({ validated: item.handle, level: item.expected_level })}\n`);
    }
  } finally {
    await context.close();
  }

  const state = {
    schema_version: 1,
    workflow: 'TARGETED_FIND_CREATOR_ADD_AND_TAG',
    status: 'PLANNED',
    created_at: new Date().toISOString(),
    updated_at: new Date().toISOString(),
    shop_id: options.shopId,
    shop_region: options.shopRegion,
    tag_name: tagName,
    expected_count: items.length,
    level_distribution: { [expectedLevel]: items.length },
    confirmation: `APPLY TARGETED CREATOR TAG ${tagName} ${items.length}`,
    items,
  };
  await writeJsonAtomic(options.stateFile, state);
  process.stdout.write(`${JSON.stringify(publicSummary(state), null, 2)}\n`);
}

async function confirmExact(expected) {
  assert(process.stdin.isTTY, `${expected} 확인은 대화형 터미널에서 실행해야 합니다.`);
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await terminal.question(`실제 creator 추가·태깅 확인 문구를 입력하세요:\n${expected}\n> `);
    assert(answer.trim() === expected, '확인 문구가 일치하지 않아 변경하지 않았습니다.');
  } finally {
    terminal.close();
  }
}

async function clickBatchAdd(page, expectedCount, options) {
  const button = page.getByRole('button', { name: 'Batch add to Manage Creators', exact: true }).filter({ visible: true }).first();
  await button.waitFor({ state: 'visible', timeout: options.timeoutMs });
  assert(await button.isEnabled(), 'Batch add to Manage Creators 버튼이 비활성화되어 있습니다.');
  await button.click();
  const dialog = page.getByRole('dialog').filter({ visible: true }).last();
  try { await dialog.waitFor({ state: 'visible', timeout: 3_000 }); }
  catch { return { confirmation_dialog: false }; }
  const text = (await dialog.innerText()).replace(/\s+/g, ' ').trim();
  assert(new RegExp(`\\b${expectedCount}\\b`).test(text) || /manage creators/i.test(text),
    `추가 확인창을 검증하지 못했습니다: ${text}`);
  const confirm = dialog.getByRole('button', { name: /^(Add|Confirm|Add creators)$/i }).filter({ visible: true }).last();
  await confirm.waitFor({ state: 'visible', timeout: options.timeoutMs });
  assert(await confirm.isEnabled(), '추가 확인 버튼이 비활성화되어 있습니다.');
  await confirm.click();
  await dialog.waitFor({ state: 'hidden', timeout: options.timeoutMs });
  return { confirmation_dialog: true, dialog_text: text };
}

async function exactManagedRow(page, handle, options) {
  const search = page.getByPlaceholder('Search by creator name', { exact: true }).filter({ visible: true }).first();
  await search.fill('');
  await search.press('Enter');
  await page.waitForTimeout(250);
  await search.fill(handle);
  await search.press('Enter');
  const started = Date.now();
  while (Date.now() - started < options.timeoutMs) {
    try {
      const snapshot = await readCreatorRows(page, Math.min(options.timeoutMs, 5_000));
      const exact = snapshot.rows.find(row => normalizeHandle(row.handle) === normalizeHandle(handle));
      if (exact) return { snapshot, row: exact };
    } catch { /* table is updating */ }
    await page.waitForTimeout(200);
  }
  throw new Error(`MANAGED_CREATOR_NOT_FOUND: @${handle}`);
}

async function audit(options) {
  const state = await readJson(options.stateFile);
  assert(String(state.shop_id) === options.shopId, '계획과 감사의 Shop ID가 다릅니다.');
  const context = await launchProfile(options.profileDir);
  try {
    const page = context.pages()[0] || await context.newPage();
    page.setDefaultTimeout(options.timeoutMs);
    await page.goto(creatorManagementUrl(options), { waitUntil: 'domcontentloaded' });
    await page.getByPlaceholder('Search by creator name', { exact: true }).filter({ visible: true }).first()
      .waitFor({ state: 'visible', timeout: options.timeoutMs });
    let verified = 0;
    for (const item of state.items) {
      const { row } = await exactManagedRow(page, item.handle, options);
      const tagged = row.allTags.some(tag => tag.toUpperCase() === state.tag_name.toUpperCase());
      item.status = tagged ? 'TAGGED' : 'VALIDATED';
      if (tagged) verified += 1;
      process.stdout.write(`${JSON.stringify({ handle: item.handle, tagged })}\n`);
    }
    state.status = verified === state.expected_count ? 'COMPLETE' : 'NEEDS_REVIEW';
    state.audit = { verified, expected: state.expected_count, audited_at: new Date().toISOString() };
    if (state.status === 'COMPLETE') {
      state.completed_at = state.audit.audited_at;
      delete state.error;
    }
    state.updated_at = state.audit.audited_at;
    await writeJsonAtomic(options.stateFile, state);
    process.stdout.write(`${JSON.stringify(publicSummary(state), null, 2)}\n`);
  } finally {
    await context.close();
  }
}

async function selectManagedCreators(page, items, options) {
  let expectedSelected = 0;
  for (const item of items) {
    const { snapshot, row } = await exactManagedRow(page, item.handle, options);
    assert(row.level === item.expected_level, `LEVEL_DRIFT_IN_MANAGE: @${item.handle} L${row.level}`);
    assert(row.selectable, `UNSELECTABLE_IN_MANAGE: @${item.handle}`);
    const checkbox = snapshot.dataRows.nth(row.rowIndex).getByRole('checkbox').first();
    await checkbox.evaluate(element => element.click());
    expectedSelected += 1;
    const status = page.getByText(/\d+\s+creator(?:s)? selected/i).filter({ visible: true }).first();
    const started = Date.now();
    let selected = null;
    while (Date.now() - started < options.timeoutMs) {
      const match = /(\d+)\s+creator(?:s)? selected/i.exec(await status.innerText());
      selected = match ? Number(match[1]) : null;
      if (selected === expectedSelected) break;
      await page.waitForTimeout(100);
    }
    assert(selected === expectedSelected, `Manage creators 선택 인원이 ${expectedSelected}명이 아닙니다: ${selected}`);
  }
}

async function verifyManagedTag(page, items, tagName, options) {
  for (const item of items) {
    const { row } = await exactManagedRow(page, item.handle, options);
    const ok = await verifyTagOnCurrentPage(page, [row], tagName, Math.min(options.timeoutMs, 8_000));
    assert(ok, `TAG_UNVERIFIED: @${item.handle} ${tagName}`);
    item.status = 'TAGGED';
  }
}

async function run(options) {
  const state = await readJson(options.stateFile);
  assert(String(state.shop_id) === options.shopId, '계획과 실행의 Shop ID가 다릅니다.');
  const resumeManageOnly = state.status === 'NEEDS_REVIEW' && state.add_result != null;
  assert(['PLANNED', 'IN_PROGRESS'].includes(state.status) || resumeManageOnly, `실행할 수 없는 상태입니다: ${state.status}`);
  await confirmExact(state.confirmation);
  state.status = 'IN_PROGRESS';
  state.updated_at = new Date().toISOString();
  await writeJsonAtomic(options.stateFile, state);

  const context = await launchProfile(options.profileDir);
  try {
    if (!resumeManageOnly) {
      const page = await openFindCreators(context.pages()[0] || await context.newPage(), options);
      await selectFindCreators(page, state.items, options);
      state.status = 'ADD_CLICKED';
      state.updated_at = new Date().toISOString();
      await writeJsonAtomic(options.stateFile, state);
      state.add_result = await clickBatchAdd(page, state.expected_count, options);
      state.status = 'ADDED_TO_MANAGE';
      state.updated_at = new Date().toISOString();
      await writeJsonAtomic(options.stateFile, state);
    } else {
      state.status = 'ADDED_TO_MANAGE';
      state.updated_at = new Date().toISOString();
      delete state.error;
      await writeJsonAtomic(options.stateFile, state);
    }

    const managed = await openManagedPage(context, options);
    await selectManagedCreators(managed, state.items, options);
    state.status = 'TAG_APPLYING';
    state.updated_at = new Date().toISOString();
    await writeJsonAtomic(options.stateFile, state);
    await applyTag(managed, state.tag_name, options.timeoutMs, { create: true });
    await refreshBatchTagMode(managed, options.timeoutMs);
    await verifyManagedTag(managed, state.items, state.tag_name, options);

    state.status = 'COMPLETE';
    state.completed_at = new Date().toISOString();
    state.updated_at = state.completed_at;
    await writeJsonAtomic(options.stateFile, state);
    process.stdout.write(`${JSON.stringify(publicSummary(state), null, 2)}\n`);
  } catch (error) {
    state.status = state.status === 'ADD_CLICKED' ? 'ADD_UNCERTAIN' : 'NEEDS_REVIEW';
    state.error = error.message;
    state.updated_at = new Date().toISOString();
    await writeJsonAtomic(options.stateFile, state);
    throw error;
  } finally {
    await context.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptFile) {
  const options = parseOptions(process.argv.slice(2));
  if (options.command === 'discover') process.stdout.write(`${JSON.stringify(await discover(options), null, 2)}\n`);
  else if (options.command === 'inspect' || options.command === 'inspect-manage') await inspect(options);
  else if (options.command === 'plan') await plan(options);
  else if (options.command === 'run') await run(options);
  else if (options.command === 'audit') await audit(options);
  else process.stdout.write(`${JSON.stringify(publicSummary(await readJson(options.stateFile)), null, 2)}\n`);
}
