#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { launchProfile, defaultProfile } from './browser-profile.mjs';
import {
  applyTag,
  nextPage,
  openManagedPage,
  readCreatorRows,
  refreshBatchTagMode,
  selectRows,
  setFiftyPerPage,
  seekToPage,
  verifyTagOnCurrentPage,
} from './campaign-gen-tagging.mjs';
import { hashIdentity, identityForRow } from './campaign-gen-tagging-core.mjs';

const scriptFile = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptFile), '..');
const defaultState = path.join(root, '.local', 'level-tagging', 'l3-current.json');
const defaultShopId = '8651858975596646872';

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function parseInteger(value, name, { min = 1, max = Number.MAX_SAFE_INTEGER } = {}) {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name}은 ${min}~${max} 범위의 정수여야 합니다.`);
  }
  return parsed;
}

function parseOptions(args) {
  const command = args[0];
  if (!['plan', 'run', 'status'].includes(command)) throw new Error('명령은 plan, run, status 중 하나여야 합니다.');
  const values = new Set(['--profile-dir', '--state', '--shop-id', '--shop-region', '--level', '--min-level', '--tag-prefix', '--timeout-ms']);
  const booleans = new Set(['--replace', '--apply', '--untagged-only']);
  const options = { command };
  for (let index = 1; index < args.length; index += 1) {
    const key = args[index];
    if (booleans.has(key)) { options[key] = true; continue; }
    const value = args[index + 1];
    if (!values.has(key) || value == null || value.startsWith('--')) throw new Error(`잘못된 옵션: ${key}`);
    options[key] = value;
    index += 1;
  }
  options.profileDir = path.resolve(options['--profile-dir'] || defaultProfile);
  options.stateFile = path.resolve(options['--state'] || defaultState);
  options.shopId = String(options['--shop-id'] || defaultShopId);
  options.shopRegion = String(options['--shop-region'] || 'US').toUpperCase();
  assert(!(options['--level'] && options['--min-level']), '--level과 --min-level은 함께 사용할 수 없습니다.');
  options.minLevel = options['--min-level']
    ? parseInteger(options['--min-level'], '--min-level', { max: 99 })
    : null;
  options.level = parseInteger(options['--level'] || options.minLevel || 3, '--level', { max: 99 });
  options.levelMode = options.minLevel == null ? 'EXACT' : 'MINIMUM';
  options.untaggedOnly = Boolean(options['--untagged-only']);
  options.tagPrefix = String(options['--tag-prefix'] || (options.minLevel == null
    ? `L${options.level}-`
    : `L${options.minLevel}PLUS-`)).trim();
  assert(/^[A-Za-z0-9_-]+$/.test(options.tagPrefix), '--tag-prefix는 영문, 숫자, _, -만 사용할 수 있습니다.');
  options.timeoutMs = options['--timeout-ms']
    ? parseInteger(options['--timeout-ms'], '--timeout-ms', { min: 5_000, max: 120_000 })
    : 30_000;
  return options;
}

async function readJson(file) {
  return JSON.parse(await fs.readFile(file, 'utf8'));
}

async function writeJsonAtomic(file, value) {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const pending = `${file}.${process.pid}.pending`;
  await fs.writeFile(pending, JSON.stringify(value, null, 2) + '\n');
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await fs.rename(pending, file);
      return;
    } catch (error) {
      const retryable = ['EPERM', 'EACCES', 'EBUSY'].includes(error?.code);
      if (!retryable || attempt === 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}

async function pathExists(file) {
  try { await fs.access(file); return true; }
  catch { return false; }
}

function tagName(prefix, number) {
  return `${prefix}${number}`;
}

function tagPattern(prefix) {
  const escaped = prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`^${escaped}[1-9]\\d*$`, 'i');
}

export function classifyLevelRows(rows, {
  level = 3,
  minLevel = null,
  tagPrefix = 'L3-',
  seenHashes = new Set(),
  untaggedOnly = false,
} = {}) {
  const pattern = tagPattern(tagPrefix);
  const eligible = [];
  const alreadyTagged = [];
  const otherTagged = [];
  const unavailable = [];
  const otherLevel = [];
  const duplicate = [];
  for (const row of rows) {
    const levelMatches = minLevel == null ? row.level === level : Number(row.level) >= minLevel;
    if (!levelMatches) { otherLevel.push(row); continue; }
    if (untaggedOnly) assert(Array.isArray(row.allTags), '미태그 조건에 필요한 Tags 열을 확인하지 못했습니다.');
    const identityHash = hashIdentity(identityForRow(row));
    if (seenHashes.has(identityHash)) { duplicate.push({ ...row, identityHash }); continue; }
    if ((row.allTags || []).some(tag => pattern.test(String(tag).trim()))) {
      alreadyTagged.push({ ...row, identityHash });
      continue;
    }
    if (untaggedOnly && (row.allTags || []).length > 0) {
      otherTagged.push({ ...row, identityHash });
      continue;
    }
    if (row.selectable === false) { unavailable.push({ ...row, identityHash }); continue; }
    eligible.push({ ...row, identityHash });
  }
  return { eligible, alreadyTagged, otherTagged, unavailable, otherLevel, duplicate };
}

function targetTags(prefix, creatorCount) {
  return Array.from({ length: Math.ceil(creatorCount / 50) }, (_, index) => tagName(prefix, index + 1));
}

export function createLevelTaggingPlan({
  level,
  minLevel = null,
  levelMode = minLevel == null ? 'EXACT' : 'MINIMUM',
  untaggedOnly = false,
  tagPrefix,
  shopId,
  shopRegion,
  pagesScanned,
  creatorCount,
  unavailableCount,
  alreadyTaggedCount,
  otherTaggedCount = 0,
  levelDistribution = {},
  existingTags,
  now = new Date().toISOString(),
}) {
  const tags = targetTags(tagPrefix, creatorCount);
  return {
    schema_version: 1,
    workflow: 'CREATOR_LEVEL_TAGGING',
    status: existingTags.length ? 'CONFLICT' : (creatorCount ? 'READY' : 'EMPTY'),
    created_at: now,
    updated_at: now,
    shop_id: String(shopId),
    shop_region: String(shopRegion).toUpperCase(),
    level,
    min_level: minLevel,
    level_mode: levelMode,
    untagged_only: untaggedOnly,
    tag_prefix: tagPrefix,
    plan: {
      complete_scan: true,
      pages_scanned: pagesScanned,
      eligible_creators: creatorCount,
      unavailable_creators: unavailableCount,
      already_tagged_creators: alreadyTaggedCount,
      other_tagged_creators: otherTaggedCount,
      eligible_level_distribution: levelDistribution,
      existing_tags: [...existingTags].sort(),
      target_tags: tags,
    },
    next_tag_number: 1,
    seen_hashes: [],
    tags: [],
  };
}

function existingLevelTags(rows, prefix) {
  const pattern = tagPattern(prefix);
  return new Set(rows.flatMap(row => row.allTags || []).map(tag => String(tag).trim()).filter(tag => pattern.test(tag)));
}

async function applyCreatorLevelFilter(page, level, timeoutMs) {
  const exactLabel = page.getByText(/^Creator level$/i).filter({ visible: true }).last();
  if (!(await exactLabel.count())) return false;
  const label = exactLabel;
  await label.scrollIntoViewIfNeeded();
  await label.locator('xpath=..').evaluate(element => element.click());
  const levelPattern = new RegExp(`^(?:Lv\\.?|Level)\\s*${level}(?:\\b|\\s|·)`, 'i');
  const popup = page.locator(
    '.arco-trigger-popup:visible, .arco-select-popup:visible, .core-select-popup:visible, '
    + '[class*="select-popup"]:visible, [class*="dropdown"]:visible, [role="listbox"]:visible, [role="dialog"]:visible',
  ).filter({ hasText: levelPattern }).last();
  try { await popup.waitFor({ state: 'visible', timeout: Math.floor(timeoutMs / 2) }); }
  catch {
    const evidenceFile = path.join(root, '.local', 'level-tagging', 'level-filter-popup-missing.png');
    await fs.mkdir(path.dirname(evidenceFile), { recursive: true });
    await page.screenshot({ path: evidenceFile });
    const popupTexts = await page.locator('[class*="popup"]:visible, [class*="dropdown"]:visible, [role="listbox"]:visible')
      .allInnerTexts();
    throw new Error(`Lv.${level} 필터 옵션 팝업을 찾지 못했습니다: ${popupTexts.slice(0, 10).join(' | ')}`);
  }
  const scopedOption = popup.getByText(levelPattern).filter({ visible: true }).last();
  await scopedOption.waitFor({ state: 'visible', timeout: timeoutMs });
  await scopedOption.evaluate(element => element.click());
  const applyButton = popup.getByRole('button', { name: /^(Apply|Confirm|OK)$/i })
    .filter({ visible: true }).last();
  if (await applyButton.count()) await applyButton.evaluate(element => element.click());

  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await page.waitForTimeout(250);
    try {
      const snapshot = await readCreatorRows(page, Math.min(timeoutMs, 5_000));
      if (snapshot.rows.length && snapshot.rows.every(row => row.level === level)) return true;
    } catch { /* The table is replaced while the filter applies. */ }
  }
  const evidenceFile = path.join(root, '.local', 'level-tagging', 'level-filter-unverified.png');
  await fs.mkdir(path.dirname(evidenceFile), { recursive: true });
  await page.screenshot({ path: evidenceFile, fullPage: true });
  throw new Error(`Creator level 필터 적용 후 모든 행이 Lv.${level}인지 확인하지 못했습니다.`);
}

async function applyLevelFilterWithPageSize(page, level, timeoutMs) {
  const applied = await applyCreatorLevelFilter(page, level, timeoutMs);
  if (applied) await setFiftyPerPage(page);
  return applied;
}

function rowsFingerprint(rows) {
  return rows.map(row => hashIdentity(identityForRow(row))).join('|');
}

async function nextPageReadOnly(page, previousRows, timeoutMs) {
  const next = page.locator('.arco-pagination-item-next, [class*="pagination-item-next"]')
    .filter({ visible: true }).last();
  if (!(await next.count())) return false;
  const classes = await next.getAttribute('class') || '';
  if (/disabled/i.test(classes) || await next.getAttribute('aria-disabled') === 'true') return false;
  const before = rowsFingerprint(previousRows);
  await next.evaluate(element => element.click());
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    await page.waitForTimeout(100);
    try {
      const current = await readCreatorRows(page, Math.min(timeoutMs, 5_000));
      if (rowsFingerprint(current.rows) !== before) return true;
    } catch { /* The table is between pages. */ }
  }
  throw new Error('읽기 전용 다음 페이지 이동 후 creator 목록이 바뀌지 않았습니다.');
}

async function scanLevelCreators(page, options) {
  let pageNumber = 1;
  let pagesScanned = 0;
  let creatorCount = 0;
  let unavailableCount = 0;
  let alreadyTaggedCount = 0;
  let otherTaggedCount = 0;
  const levelDistribution = {};
  const seenHashes = new Set();
  const existingTags = new Set();
  let snapshot = await readCreatorRows(page, options.timeoutMs);
  while (true) {
    pagesScanned += 1;
    for (const value of existingLevelTags(snapshot.rows, options.tagPrefix)) existingTags.add(value);
    const classified = classifyLevelRows(snapshot.rows, {
      level: options.level,
      minLevel: options.minLevel,
      tagPrefix: options.tagPrefix,
      seenHashes,
      untaggedOnly: options.untaggedOnly,
    });
    for (const row of [...classified.eligible, ...classified.alreadyTagged, ...classified.otherTagged, ...classified.unavailable]) {
      seenHashes.add(row.identityHash);
    }
    for (const row of classified.eligible) {
      const key = String(row.level);
      levelDistribution[key] = Number(levelDistribution[key] || 0) + 1;
    }
    creatorCount += classified.eligible.length;
    unavailableCount += classified.unavailable.length;
    alreadyTaggedCount += classified.alreadyTagged.length;
    otherTaggedCount += classified.otherTagged.length;
    process.stdout.write(`${JSON.stringify({
      level_page: pageNumber,
      eligible: classified.eligible.length,
      unavailable: classified.unavailable.length,
      already_tagged: classified.alreadyTagged.length,
      other_tagged: classified.otherTagged.length,
    })}\n`);
    if (!(await nextPageReadOnly(page, snapshot.rows, options.timeoutMs))) break;
    pageNumber += 1;
    snapshot = await readCreatorRows(page, options.timeoutMs);
  }
  return {
    pagesScanned,
    creatorCount,
    unavailableCount,
    alreadyTaggedCount,
    otherTaggedCount,
    levelDistribution,
    existingTags: [...existingTags],
  };
}

async function recoverLevelTaggingProgress(page, state, options) {
  const pattern = tagPattern(state.tag_prefix);
  const memberships = new Map();
  const assigned = new Set();
  let pageNumber = 1;
  let snapshot = await readCreatorRows(page, options.timeoutMs);
  while (true) {
    for (const row of snapshot.rows) {
      const levelMatches = state.level_mode === 'MINIMUM'
        ? Number(row.level) >= Number(state.min_level)
        : row.level === state.level;
      if (!levelMatches) continue;
      const matches = (row.allTags || []).filter(tag => pattern.test(String(tag).trim()));
      assert(matches.length <= 1, `${row.handle} creator에 L3 태그가 여러 개 적용되어 있습니다.`);
      if (!matches.length) continue;
      const identityHash = hashIdentity(identityForRow(row));
      assert(!assigned.has(identityHash), `${row.handle} creator가 복구 중 중복 발견됐습니다.`);
      assigned.add(identityHash);
      const normalized = String(matches[0]).trim().toUpperCase();
      const item = memberships.get(normalized) || { hashes: [], pages: new Map() };
      item.hashes.push(identityHash);
      item.pages.set(pageNumber, Number(item.pages.get(pageNumber) || 0) + 1);
      memberships.set(normalized, item);
    }
    if (!(await nextPageReadOnly(page, snapshot.rows, options.timeoutMs))) break;
    pageNumber += 1;
    if (pageNumber % 25 === 0) process.stdout.write(`${JSON.stringify({ recovery_page: pageNumber })}\n`);
    snapshot = await readCreatorRows(page, options.timeoutMs);
  }

  const recovered = [...memberships.entries()]
    .map(([name, item]) => ({
      name,
      number: Number(name.slice(state.tag_prefix.length)),
      hashes: item.hashes,
      source_pages: [...item.pages.entries()].map(([pageValue, count]) => ({ page: pageValue, count })),
    }))
    .sort((left, right) => left.number - right.number);
  for (let index = 0; index < recovered.length; index += 1) {
    const item = recovered[index];
    assert(item.number === index + 1, `L3 태그 번호가 연속적이지 않습니다: ${item.name}`);
    assert(item.hashes.length > 0 && item.hashes.length <= 50, `${item.name} 인원이 1~50명 범위를 벗어났습니다.`);
    if (index < recovered.length - 1) assert(item.hashes.length === 50, `${item.name}이 50명 전에 다음 태그가 생성됐습니다.`);
  }
  state.tags = recovered.map((item, index) => ({
    tag_name: item.name,
    status: index === recovered.length - 1 && item.hashes.length < 50 ? 'OPEN' : 'COMPLETE',
    actual_count: item.hashes.length,
    source_pages: item.source_pages,
    identity_hashes: item.hashes,
    recovered_at: new Date().toISOString(),
  }));
  state.seen_hashes = recovered.flatMap(item => item.hashes);
  const last = recovered.at(-1);
  state.next_tag_number = !last ? 1 : (last.hashes.length < 50 ? last.number : last.number + 1);
  state.recovered_at = new Date().toISOString();
  state.updated_at = state.recovered_at;
  delete state.pending_application;
  await writeJsonAtomic(options.stateFile, state);
  return { tags: recovered.length, tagged: state.seen_hashes.length, next_tag: tagName(state.tag_prefix, state.next_tag_number) };
}

async function recoverPendingApplication(page, state, options) {
  const pending = state.pending_application;
  if (!pending?.identity_hashes?.length) return { confirmed: false, reason: 'NO_PENDING_IDENTITIES' };
  const expected = new Set(pending.identity_hashes);
  const confirmed = new Map();
  const unapplied = new Map();
  let pageNumber = 1;
  let snapshot = await readCreatorRows(page, options.timeoutMs);
  while (true) {
    for (const row of snapshot.rows) {
      const identityHash = hashIdentity(identityForRow(row));
      if (!expected.has(identityHash)) continue;
      const hasTag = (row.allTags || []).some(tag => String(tag).trim().toUpperCase() === pending.tag_name.toUpperCase());
      if (hasTag) confirmed.set(identityHash, { ...row, identityHash });
      else unapplied.set(identityHash, { ...row, identityHash });
    }
    if (confirmed.size + unapplied.size === expected.size) {
      if (confirmed.size) recordPart(state, pending.tag_name, pending.page, [...confirmed.values()]);
      delete state.pending_application;
      state.recovered_at = new Date().toISOString();
      state.updated_at = state.recovered_at;
      await writeJsonAtomic(options.stateFile, state);
      return {
        confirmed: true,
        tag_name: pending.tag_name,
        applied_count: confirmed.size,
        unapplied_count: unapplied.size,
        found_by_page: pageNumber,
      };
    }
    if (!(await nextPageReadOnly(page, snapshot.rows, options.timeoutMs))) break;
    pageNumber += 1;
    if (pageNumber % 25 === 0) process.stdout.write(`${JSON.stringify({ pending_recovery_page: pageNumber })}\n`);
    snapshot = await readCreatorRows(page, options.timeoutMs);
  }
  return { confirmed: false, reason: 'IDENTITIES_NOT_FOUND', confirmed_count: confirmed.size, expected: expected.size };
}

function openTag(state) {
  return state.tags.find(item => item.status === 'OPEN') || null;
}

function reserveApplication(state, application) {
  if (!application?.identity_hashes?.length) return 0;
  let item = state.tags.find(candidate => candidate.tag_name.toUpperCase() === application.tag_name.toUpperCase());
  if (!item) {
    item = { tag_name: application.tag_name, status: 'OPEN', actual_count: 0, source_pages: [], identity_hashes: [] };
    state.tags.push(item);
    state.tags.sort((left, right) => Number(left.tag_name.slice(state.tag_prefix.length)) - Number(right.tag_name.slice(state.tag_prefix.length)));
  }
  if (item.status === 'COMPLETE') return 0;
  item.reserved_hashes ||= [];
  const occupied = new Set([...state.seen_hashes, ...state.tags.flatMap(candidate => candidate.reserved_hashes || [])]);
  const additions = application.identity_hashes.filter(hash => !occupied.has(hash));
  item.reserved_hashes.push(...additions);
  item.reserved_count = item.reserved_hashes.length;
  assert(item.actual_count + item.reserved_count <= 50, `${item.tag_name} 확정·예약 인원이 50명을 초과합니다.`);
  return additions.length;
}

function releaseVisibleReservations(state, rows, pageNumber) {
  let applied = 0;
  let unapplied = 0;
  for (const row of rows) {
    const identityHash = hashIdentity(identityForRow(row));
    const item = state.tags.find(candidate => (candidate.reserved_hashes || []).includes(identityHash));
    if (!item) continue;
    item.reserved_hashes = item.reserved_hashes.filter(hash => hash !== identityHash);
    item.reserved_count = item.reserved_hashes.length;
    const hasTag = (row.allTags || []).some(tag => String(tag).trim().toUpperCase() === item.tag_name.toUpperCase());
    if (!hasTag) { unapplied += 1; continue; }
    item.source_pages ||= [];
    item.identity_hashes ||= [];
    item.actual_count += 1;
    item.source_pages.push({ page: pageNumber, count: 1 });
    item.identity_hashes.push(identityHash);
    state.seen_hashes.push(identityHash);
    applied += 1;
  }
  for (const item of state.tags) {
    if (item.status === 'OPEN' && item.actual_count === 50 && Number(item.reserved_count || 0) === 0) {
      item.status = 'COMPLETE';
      item.completed_at ||= new Date().toISOString();
      const number = Number(item.tag_name.slice(state.tag_prefix.length));
      if (number === state.next_tag_number) state.next_tag_number += 1;
    }
  }
  if (applied || unapplied) state.updated_at = new Date().toISOString();
  return { applied, unapplied };
}

export function recordPart(state, tag, pageNumber, rows) {
  let item = openTag(state);
  if (!item) {
    item = {
      tag_name: tag,
      status: 'OPEN',
      actual_count: 0,
      source_pages: [],
      identity_hashes: [],
    };
    state.tags.push(item);
  }
  item.source_pages ||= [];
  item.identity_hashes ||= [];
  state.seen_hashes ||= [];
  assert(item.actual_count + Number(item.reserved_count || 0) + rows.length <= 50, `${item.tag_name} 확정·예약 인원이 50명을 초과합니다.`);
  item.actual_count += rows.length;
  item.source_pages.push({ page: pageNumber, count: rows.length });
  item.identity_hashes.push(...rows.map(row => row.identityHash));
  state.seen_hashes.push(...rows.map(row => row.identityHash));
  if (item.actual_count === 50 && Number(item.reserved_count || 0) === 0) {
    item.status = 'COMPLETE';
    item.completed_at = new Date().toISOString();
    state.next_tag_number += 1;
  }
  state.updated_at = new Date().toISOString();
}

function recordVisibleLevelTags(state, rows, pageNumber) {
  const pattern = tagPattern(state.tag_prefix);
  let recorded = 0;
  for (const row of rows) {
    if (state.seen_hashes.includes(row.identityHash)) continue;
    const matches = (row.allTags || []).map(tag => String(tag).trim()).filter(tag => pattern.test(tag));
    assert(matches.length === 1, `${row.handle} creator의 L3 태그를 하나로 확정하지 못했습니다.`);
    const normalized = matches[0].toUpperCase();
    const number = Number(normalized.slice(state.tag_prefix.length));
    assert(number <= state.next_tag_number, `예상보다 앞선 ${normalized} 태그가 발견됐습니다.`);
    let item = state.tags.find(candidate => candidate.tag_name.toUpperCase() === normalized);
    if (!item) {
      item = { tag_name: matches[0], status: 'OPEN', actual_count: 0, source_pages: [], identity_hashes: [] };
      state.tags.push(item);
      state.tags.sort((left, right) => Number(left.tag_name.slice(state.tag_prefix.length)) - Number(right.tag_name.slice(state.tag_prefix.length)));
    }
    item.source_pages ||= [];
    item.identity_hashes ||= [];
    item.actual_count += 1;
    assert(item.actual_count <= 50, `${item.tag_name} 인원이 50명을 초과합니다.`);
    item.source_pages.push({ page: pageNumber, count: 1 });
    item.identity_hashes.push(row.identityHash);
    state.seen_hashes.push(row.identityHash);
    if (item.actual_count === 50) {
      item.status = 'COMPLETE';
      item.completed_at ||= new Date().toISOString();
      if (number === state.next_tag_number) state.next_tag_number += 1;
    }
    recorded += 1;
  }
  if (recorded) state.updated_at = new Date().toISOString();
  return recorded;
}

function deferPendingApplication(state, reason) {
  if (!state.pending_application) return;
  state.unverified_applications ||= [];
  state.unverified_applications.push({ ...state.pending_application, reason, deferred_at: new Date().toISOString() });
  reserveApplication(state, state.pending_application);
  delete state.pending_application;
  state.updated_at = new Date().toISOString();
}

function hydrateDeferredReservations(state) {
  let added = 0;
  for (const application of state.unverified_applications || []) added += reserveApplication(state, application);
  return added;
}

function finalizeState(state) {
  const tagged = state.tags.reduce((sum, item) => sum + Number(item.actual_count || 0), 0);
  const reserved = state.tags.reduce((sum, item) => sum + Number(item.reserved_count || 0), 0);
  assert(reserved === 0, `미확정 예약 인원 ${reserved}명이 남아 있습니다.`);
  assert(
    tagged === Number(state.plan.eligible_creators),
    `완료 검증 실패: 계획 ${state.plan.eligible_creators}명 중 ${tagged}명만 태깅되었습니다.`,
  );
  const current = openTag(state);
  if (current) {
    current.status = 'COMPLETE';
    current.completed_at = new Date().toISOString();
    state.next_tag_number += 1;
  }
  state.tags = state.tags.map(item => ({
    ...item,
    membership_hash: crypto.createHash('sha256').update([...item.identity_hashes].sort().join('|')).digest('hex'),
    identity_hashes: undefined,
  }));
  state.seen_hashes = [];
  delete state.unverified_applications;
  state.status = 'COMPLETE';
  state.completed_at = new Date().toISOString();
  state.updated_at = state.completed_at;
}

function confirmation(state) {
  const tags = state.plan.target_tags;
  assert(tags.length, '적용할 L3 태그가 없습니다.');
  const levelText = state.level_mode === 'MINIMUM' ? `${state.min_level}+` : String(state.level);
  const scopeText = state.untagged_only ? ' UNTAGGED' : '';
  return `APPLY LEVEL ${levelText}${scopeText} TAGS ${tags[0]}-${tags.at(-1)} ${state.plan.eligible_creators}`;
}

async function withDeadline(promise, timeoutMs, message) {
  let timer;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(message)), timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function confirmExact(expected) {
  if (!process.stdin.isTTY) throw new Error(`실행에는 대화형 확인이 필요합니다: ${expected}`);
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  let answer;
  try { answer = await terminal.question(`실제 TikTok 레벨 태그를 변경하려면 정확히 "${expected}"를 입력하세요: `); }
  finally { terminal.close(); }
  if (answer !== expected) throw new Error('확인 문구가 일치하지 않아 태깅하지 않았습니다.');
}

export function reservationResumePage(state, cushionPages = 2) {
  const reserved = new Set(state.tags.flatMap(item => item.reserved_hashes || []));
  if (!reserved.size) return 1;
  const matchingPages = (state.unverified_applications || [])
    .filter(application => (application.identity_hashes || []).some(hash => reserved.has(hash)))
    .map(application => Number(application.page))
    .filter(page => Number.isInteger(page) && page > 0);
  if (!matchingPages.length) return 1;
  return Math.max(1, Math.min(...matchingPages) - Math.max(0, cushionPages));
}

export function remainingPlanCapacity(state) {
  const approved = Number(state?.plan?.eligible_creators || 0);
  const tagged = Array.isArray(state?.seen_hashes) ? state.seen_hashes.length : 0;
  const reserved = (state?.tags || []).reduce(
    (sum, item) => sum + Number(item?.reserved_count || 0),
    0,
  );
  return Math.max(0, approved - tagged - reserved);
}

async function applyLevelTags(page, state, options) {
  let passNumber = 1;
  passes: while (true) {
    let pageNumber = reservationResumePage(state);
    if (pageNumber === 1 && passNumber > 1) {
      page = await openManagedPage(page.context(), options);
      process.stdout.write(`${JSON.stringify({ final_full_audit_from_page: 1 })}\n`);
    }
    let refreshOnNextPage = false;
    const passStart = state.tags.reduce((sum, item) => sum + Number(item.actual_count || 0), 0);
    const initialReadTimeout = pageNumber > 1 ? 900_000 : 60_000;
    const readResumePage = () => withDeadline(
      pageNumber > 1
        ? seekToPage(page, pageNumber, options.timeoutMs)
        : readCreatorRows(page, options.timeoutMs),
      initialReadTimeout,
      `Lv.3 태깅 재개 페이지 ${pageNumber} 읽기가 ${initialReadTimeout / 1000}초 안에 끝나지 않았습니다.`,
    );
    let snapshot;
    try {
      snapshot = await readResumePage();
    } catch (error) {
      if (pageNumber <= 1) throw error;
      process.stdout.write(`${JSON.stringify({
        resume_page_retry_from_fresh: pageNumber,
        reason: String(error?.message || error),
      })}\n`);
      page = await openManagedPage(page.context(), options);
      snapshot = await readResumePage();
    }
    process.stdout.write(`${JSON.stringify({ tagging_pass: passNumber, tagged_at_start: passStart, resume_page: pageNumber })}\n`);
    while (true) {
      state.current_page = pageNumber;
      state.updated_at = new Date().toISOString();
      await writeJsonAtomic(options.stateFile, state);
      if (pageNumber % 10 === 0) process.stdout.write(`${JSON.stringify({ tagging_page: pageNumber })}\n`);
      while (true) {
        const released = releaseVisibleReservations(state, snapshot.rows, pageNumber);
        if (released.applied || released.unapplied) {
          await writeJsonAtomic(options.stateFile, state);
          process.stdout.write(`${JSON.stringify({ released_reservations: released, page: pageNumber })}\n`);
        }
        const classified = classifyLevelRows(snapshot.rows, {
          level: state.level,
          minLevel: state.level_mode === 'MINIMUM' ? state.min_level : null,
          tagPrefix: state.tag_prefix,
          seenHashes: new Set(state.seen_hashes),
          untaggedOnly: Boolean(state.untagged_only),
        });
        const reconciled = recordVisibleLevelTags(state, classified.alreadyTagged, pageNumber);
        if (reconciled) {
          await writeJsonAtomic(options.stateFile, state);
          process.stdout.write(`${JSON.stringify({ reconciled_visible_tags: reconciled, page: pageNumber })}\n`);
        }
        if (!classified.eligible.length) break;
        const current = openTag(state);
        const tag = current?.tag_name || tagName(state.tag_prefix, state.next_tag_number);
        const capacity = Math.min(
          50 - Number(current?.actual_count || 0) - Number(current?.reserved_count || 0),
          remainingPlanCapacity(state),
        );
        if (capacity <= 0) break;
        const selected = classified.eligible.slice(0, capacity);
        state.pending_application = {
          tag_name: tag,
          page: pageNumber,
          count: selected.length,
          identity_hashes: selected.map(row => row.identityHash),
          started_at: new Date().toISOString(),
        };
        await writeJsonAtomic(options.stateFile, state);
        process.stdout.write(`${tag}: page ${pageNumber} ${selected.length}명 선택 시작\n`);
        await selectRows(snapshot, selected);
        process.stdout.write(`${tag}: page ${pageNumber} 선택 완료, Add 시작\n`);
        await applyTag(page, tag, options.timeoutMs, { create: !current });
        process.stdout.write(`${tag}: page ${pageNumber} Add 완료, 화면 검증 시작\n`);
        let verified = await verifyTagOnCurrentPage(page, selected, tag, options.timeoutMs);
        if (!verified) {
          await refreshBatchTagMode(page, options.timeoutMs);
          verified = await verifyTagOnCurrentPage(page, selected, tag, options.timeoutMs);
        }
        if (!verified) {
          const refreshed = await readCreatorRows(page, options.timeoutMs);
          const expected = new Set(selected.map(row => row.identityHash));
          const matching = refreshed.rows.filter(row => expected.has(hashIdentity(identityForRow(row))));
          if (matching.length === selected.length) {
            const missing = matching.filter(row => !(row.allTags || [])
              .some(value => String(value).trim().toUpperCase() === tag.toUpperCase()));
            if (missing.length && missing.every(row => row.selectable)) {
              process.stdout.write(`${JSON.stringify({ retry_existing_tag: tag, count: missing.length, page: pageNumber })}\n`);
              await selectRows(refreshed, missing);
              await applyTag(page, tag, options.timeoutMs, { create: false });
              verified = await verifyTagOnCurrentPage(page, selected, tag, options.timeoutMs);
            }
          }
        }
        if (!verified) {
          deferPendingApplication(state, 'CURRENT_PAGE_REORDERED_BEFORE_VERIFY');
          await writeJsonAtomic(options.stateFile, state);
          process.stdout.write(`${JSON.stringify({ deferred_verification: tag, count: selected.length })}\n`);
          snapshot = await readCreatorRows(page, options.timeoutMs);
          continue;
        }
        recordPart(state, tag, pageNumber, selected);
        delete state.pending_application;
        await writeJsonAtomic(options.stateFile, state);
        process.stdout.write(`${tag}: ${selected.length}명 적용, 누적 ${state.tags.at(-1).actual_count}명 검증 완료\n`);
        refreshOnNextPage = true;
        snapshot = await withDeadline(
          readCreatorRows(page, options.timeoutMs),
          60_000,
          `${tag} 적용 후 페이지 ${pageNumber} 읽기가 60초 안에 끝나지 않았습니다.`,
        );
      }
      let moved;
      try {
        moved = await withDeadline(
          refreshOnNextPage
            ? nextPage(page, snapshot.rows, options.timeoutMs)
            : nextPageReadOnly(page, snapshot.rows, options.timeoutMs),
          60_000,
          `페이지 ${pageNumber}에서 다음 페이지 이동이 60초 안에 끝나지 않았습니다.`,
        );
      } catch (error) {
        process.stdout.write(`${JSON.stringify({ page_navigation_retry: pageNumber, reason: error.message })}\n`);
        moved = await withDeadline(
          nextPage(page, snapshot.rows, options.timeoutMs),
          60_000,
          `페이지 ${pageNumber}에서 배치 모드 갱신 후 다음 페이지 이동도 실패했습니다.`,
        );
      }
      if (!moved) break;
      refreshOnNextPage = false;
      pageNumber += 1;
      snapshot = await withDeadline(
        readCreatorRows(page, options.timeoutMs),
        60_000,
        `페이지 ${pageNumber} 읽기가 60초 안에 끝나지 않았습니다.`,
      );
    }
    const tagged = state.tags.reduce((sum, item) => sum + Number(item.actual_count || 0), 0);
    assert(tagged <= Number(state.plan.eligible_creators), `계획 인원보다 많은 ${tagged}명이 태깅되었습니다.`);
    if (tagged === Number(state.plan.eligible_creators)) break;
    assert(tagged > passStart, `전체 순회에서 새 Lv.${state.level} creator를 찾지 못했습니다: ${tagged}/${state.plan.eligible_creators}`);
    process.stdout.write(`${JSON.stringify({ tagging_pass_complete: passNumber, tagged, remaining: state.plan.eligible_creators - tagged })}\n`);
    process.stdout.write(`${JSON.stringify({ reuse_current_creator_page: true })}\n`);
    passNumber += 1;
  }
  delete state.current_page;
  finalizeState(state);
  await writeJsonAtomic(options.stateFile, state);
  return state;
}

function summarize(state) {
  return {
    status: state.status,
    level: state.level,
    min_level: state.min_level,
    level_mode: state.level_mode || 'EXACT',
    untagged_only: Boolean(state.untagged_only),
    tag_prefix: state.tag_prefix,
    plan: state.plan,
    tags: state.tags.map(item => ({ tag_name: item.tag_name, count: item.actual_count, status: item.status })),
    tagged: state.tags.reduce((sum, item) => sum + Number(item.actual_count || 0), 0),
  };
}

export async function runLevelTagging(args) {
  const options = parseOptions(args);
  if (options.command === 'status') return summarize(await readJson(options.stateFile));
  if (options.command === 'plan' && await pathExists(options.stateFile) && !options['--replace']) {
    throw new Error(`체크포인트가 이미 있습니다. 새 계획은 --replace가 필요합니다: ${options.stateFile}`);
  }
  const context = await launchProfile(options.profileDir);
  try {
    let page = await openManagedPage(context, options);
    const levelFilterApplied = options.levelMode === 'EXACT'
      ? await applyLevelFilterWithPageSize(page, options.level, options.timeoutMs)
      : (await setFiftyPerPage(page), false);
    if (options.command === 'plan') {
      const scan = await scanLevelCreators(page, options);
      const state = createLevelTaggingPlan({
        level: options.level,
        minLevel: options.minLevel,
        levelMode: options.levelMode,
        untaggedOnly: options.untaggedOnly,
        tagPrefix: options.tagPrefix,
        shopId: options.shopId,
        shopRegion: options.shopRegion,
        ...scan,
      });
      await writeJsonAtomic(options.stateFile, state);
      return { mode: 'READ_ONLY', level_filter_applied: levelFilterApplied, checkpoint: options.stateFile, ...summarize(state) };
    }
    assert(options['--apply'], '실제 레벨 태깅에는 --apply가 필요합니다. 먼저 level:tags:plan을 실행하세요.');
    const state = await readJson(options.stateFile);
    assert(state.workflow === 'CREATOR_LEVEL_TAGGING', '레벨 태깅 체크포인트가 아닙니다.');
    assert(['READY', 'RUNNING'].includes(state.status), `READY 또는 RUNNING 상태에서만 실행할 수 있습니다: ${state.status}`);
    assert(state.plan.complete_scan, '전체 페이지 읽기 계획만 실행할 수 있습니다.');
    const expected = confirmation(state);
    await confirmExact(expected);
    const hydratedReservations = hydrateDeferredReservations(state);
    if (hydratedReservations) {
      await writeJsonAtomic(options.stateFile, state);
      process.stdout.write(`${JSON.stringify({ hydrated_reservations: hydratedReservations })}\n`);
    }
    if (state.status === 'RUNNING') {
      if (state.pending_application) {
        deferPendingApplication(state, 'PROCESS_INTERRUPTED_AFTER_ADD');
        await writeJsonAtomic(options.stateFile, state);
        process.stdout.write(`${JSON.stringify({ deferred_interrupted_application: true })}\n`);
      } else if (!state.tags.length || !state.recovered_at) {
        const recovered = await recoverLevelTaggingProgress(page, state, options);
        process.stdout.write(`${JSON.stringify({ recovery: recovered })}\n`);
        page = await openManagedPage(context, options);
        const recoveryLevelFilterApplied = state.level_mode === 'MINIMUM'
          ? (await setFiftyPerPage(page), false)
          : await applyLevelFilterWithPageSize(page, state.level, options.timeoutMs);
        if (!recoveryLevelFilterApplied) {
          process.stdout.write(`${JSON.stringify({
            level_filter_fallback: true,
            level: state.level,
            reason: 'FILTER_CONTROL_NOT_VISIBLE_AFTER_RECOVERY',
          })}\n`);
        }
      } else {
        process.stdout.write(`${JSON.stringify({
          clean_resume: true,
          tagged: state.seen_hashes.length,
          next_tag: tagName(state.tag_prefix, state.next_tag_number),
        })}\n`);
      }
    }
    state.status = 'RUNNING';
    state.started_at ||= new Date().toISOString();
    state.confirmation = expected;
    await writeJsonAtomic(options.stateFile, state);
    await applyLevelTags(page, state, options);
    return { checkpoint: options.stateFile, ...summarize(state) };
  } finally {
    await context.close();
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === scriptFile) {
  try { process.stdout.write(JSON.stringify(await runLevelTagging(process.argv.slice(2)), null, 2) + '\n'); }
  catch (error) { process.stderr.write(`ERROR: ${error.message}\n`); process.exitCode = 1; }
}
