#!/usr/bin/env node
import fs from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import readline from 'node:readline/promises';
import { fileURLToPath } from 'node:url';
import { launchProfile, defaultProfile } from './browser-profile.mjs';
import { hashIdentity, identityForRow } from './campaign-gen-tagging-core.mjs';
import {
  applyTag,
  nextPage,
  openManagedPage,
  readCreatorRows,
  seekToPage,
  selectRows,
  verifyTagOnCurrentPage,
} from './campaign-gen-tagging.mjs';

const scriptFile = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(scriptFile), '..');
const defaultState = path.join(root, '.local', 'new-cohort-tagging', 'current.json');
const defaultShopId = '8651858975596646872';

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
  assert(['plan', 'run', 'status'].includes(command), '명령은 plan, run, status 중 하나여야 합니다.');
  const valueFlags = new Set(['--count', '--prefix', '--state', '--shop-id', '--shop-region', '--profile-dir', '--timeout-ms']);
  const booleanFlags = new Set(['--replace', '--apply']);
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
    raw[key] = value;
    index += 1;
  }
  if (command === 'run') assert(raw['--apply'], '실제 태깅에는 --apply가 필요합니다.');
  return {
    ...raw,
    count: parseInteger(raw['--count'] || 248, '--count', { max: 5_000 }),
    prefix: String(raw['--prefix'] || 'ADD1111-').trim(),
    state: path.resolve(raw['--state'] || defaultState),
    shopId: String(raw['--shop-id'] || defaultShopId),
    shopRegion: String(raw['--shop-region'] || 'US'),
    profileDir: path.resolve(raw['--profile-dir'] || defaultProfile),
    timeoutMs: parseInteger(raw['--timeout-ms'] || 30_000, '--timeout-ms', { min: 5_000, max: 120_000 }),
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
  await fs.writeFile(pending, JSON.stringify(value, null, 2) + '\n');
  for (let attempt = 0; attempt < 6; attempt += 1) {
    try {
      await fs.rename(pending, file);
      return;
    } catch (error) {
      if (!['EPERM', 'EACCES', 'EBUSY'].includes(error?.code) || attempt === 5) throw error;
      await new Promise(resolve => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
}

async function manageTotal(page) {
  const text = await page.locator('body').innerText();
  const match = /Total rows:\s*([\d,]+)/i.exec(text);
  assert(match, 'Manage creators total을 읽지 못했습니다.');
  return Number(match[1].replace(/,/g, ''));
}

function rowHash(row) {
  return hashIdentity(identityForRow(row));
}

function publicSummary(state) {
  return {
    status: state.status,
    manage_total: state.manage_total,
    creator_count: state.creator_count,
    tag_range: state.tag_range,
    groups: state.groups.map(group => ({ tag_name: group.tag_name, expected_count: group.expected_count, status: group.status })),
    confirmation: state.confirmation,
  };
}

async function plan(options) {
  if (await exists(options.state)) assert(options['--replace'], `계획 파일이 이미 있습니다. --replace가 필요합니다: ${options.state}`);
  assert(options.prefix && !/\s/.test(options.prefix), '--prefix에는 공백을 사용할 수 없습니다.');
  const context = await launchProfile(options.profileDir);
  try {
    const page = await openManagedPage(context, options);
    const total = await manageTotal(page);
    const groups = [];
    const levels = {};
    let remaining = options.count;
    let pageNumber = 1;
    let snapshot = await readCreatorRows(page, options.timeoutMs);
    while (remaining > 0) {
      const take = Math.min(50, remaining);
      const rows = snapshot.rows.slice(0, take);
      assert(rows.length === take, `${pageNumber}페이지에서 ${take}명을 읽지 못했습니다.`);
      assert(rows.every(row => row.selectable), `${pageNumber}페이지 신규 대상 중 선택 불가 creator가 있습니다.`);
      assert(rows.every(row => Number(row.level) >= 3), `${pageNumber}페이지 신규 대상에 L3 미만 creator가 있습니다.`);
      for (const row of rows) levels[row.level] = (levels[row.level] || 0) + 1;
      groups.push({
        tag_name: `${options.prefix}${groups.length + 1}`,
        expected_count: rows.length,
        source_page: pageNumber,
        status: 'PENDING',
        identity_hashes: rows.map(rowHash),
      });
      remaining -= rows.length;
      if (remaining <= 0) break;
      pageNumber += 1;
      assert(await nextPage(page, snapshot.rows, options.timeoutMs), `${pageNumber}페이지로 이동하지 못했습니다.`);
      snapshot = await readCreatorRows(page, options.timeoutMs);
    }
    const first = groups[0].tag_name;
    const last = groups.at(-1).tag_name;
    const confirmation = `APPLY NEW CREATOR TAGS ${first}-${last} ${options.count}`;
    const state = {
      schema_version: 1,
      workflow: 'LATEST_MANAGED_CREATOR_COHORT_TAGGING',
      status: 'PLANNED',
      created_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
      shop_id: options.shopId,
      shop_region: options.shopRegion,
      manage_total: total,
      creator_count: options.count,
      tag_range: `${first}-${last}`,
      level_distribution: levels,
      confirmation,
      groups,
    };
    await writeJsonAtomic(options.state, state);
    process.stdout.write(JSON.stringify(publicSummary(state), null, 2) + '\n');
  } finally {
    await context.close();
  }
}

async function askExact(expected) {
  assert(process.stdin.isTTY, `${expected} 확인은 대화형 터미널에서 실행해야 합니다.`);
  const terminal = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const answer = await terminal.question(`실제 태깅 확인 문구를 입력하세요:\n${expected}\n> `);
    assert(answer.trim() === expected, '확인 문구가 일치하지 않아 태깅하지 않았습니다.');
  } finally {
    terminal.close();
  }
}

async function coverageAcrossFirstPages(context, options, group, maxPages = 10) {
  const expected = new Set(group.identity_hashes);
  const found = new Set();
  const page = await openManagedPage(context, options);
  let snapshot = await readCreatorRows(page, options.timeoutMs);
  for (let pageNumber = 1; pageNumber <= maxPages; pageNumber += 1) {
    for (const row of snapshot.rows) {
      if (!expected.has(rowHash(row))) continue;
      if (row.allTags.some(tag => tag.toUpperCase() === group.tag_name.toUpperCase())) found.add(rowHash(row));
    }
    if (found.size === expected.size) return true;
    if (pageNumber === maxPages) break;
    try {
      if (!await nextPage(page, snapshot.rows, options.timeoutMs)) break;
      snapshot = await readCreatorRows(page, options.timeoutMs);
    }
    catch { break; }
  }
  return false;
}

async function run(options) {
  const state = await readJson(options.state);
  assert(['PLANNED', 'IN_PROGRESS'].includes(state.status), `실행할 수 없는 상태입니다: ${state.status}`);
  await askExact(state.confirmation);
  state.status = 'IN_PROGRESS';
  state.updated_at = new Date().toISOString();
  await writeJsonAtomic(options.state, state);
  const context = await launchProfile(options.profileDir);
  try {
    const order = [...state.groups].sort((left, right) => right.source_page - left.source_page);
    for (const group of order) {
      if (group.status === 'COMPLETE') continue;
      const page = await openManagedPage(context, options);
      const total = await manageTotal(page);
      assert(total === state.manage_total,
        `COHORT_DRIFT: Manage creators total이 계획 후 바뀌었습니다: ${total} != ${state.manage_total}`);
      const snapshot = await seekToPage(page, group.source_page, options.timeoutMs);
      const expected = new Set(group.identity_hashes);
      const matches = snapshot.rows.filter(row => expected.has(rowHash(row)));
      assert(matches.length === group.expected_count,
        `COHORT_DRIFT: ${group.tag_name} 대상이 현재 ${group.source_page}페이지와 일치하지 않습니다.`);
      const already = matches.filter(row => row.allTags.some(tag => tag.toUpperCase() === group.tag_name.toUpperCase()));
      if (already.length === matches.length) {
        group.status = 'COMPLETE';
        group.completed_at = new Date().toISOString();
        delete group.identity_hashes;
        await writeJsonAtomic(options.state, state);
        continue;
      }
      assert(already.length === 0, `COHORT_UNCERTAIN: ${group.tag_name}가 일부 대상에게만 보입니다.`);
      assert(matches.every(row => row.selectable), `${group.tag_name} 대상 중 선택 불가 creator가 있습니다.`);
      group.status = 'APPLYING';
      group.started_at = new Date().toISOString();
      await writeJsonAtomic(options.state, state);
      await selectRows(snapshot, matches);
      await applyTag(page, group.tag_name, options.timeoutMs, { create: true });
      let verified = await verifyTagOnCurrentPage(page, matches, group.tag_name, options.timeoutMs);
      if (!verified) verified = await coverageAcrossFirstPages(context, options, group);
      if (!verified) {
        group.status = 'UNCERTAIN';
        group.note = 'Add 후 대상 전체의 태그 표시를 확인하지 못했습니다. 자동 재적용하지 않습니다.';
        state.status = 'NEEDS_REVIEW';
        state.updated_at = new Date().toISOString();
        await writeJsonAtomic(options.state, state);
        throw new Error(`COHORT_UNCERTAIN: ${group.tag_name} 적용 결과를 확인하지 못했습니다.`);
      }
      group.status = 'COMPLETE';
      group.completed_at = new Date().toISOString();
      group.applied_count = group.expected_count;
      delete group.identity_hashes;
      state.updated_at = new Date().toISOString();
      await writeJsonAtomic(options.state, state);
    }
    state.status = 'COMPLETE';
    state.completed_at = new Date().toISOString();
    state.updated_at = state.completed_at;
    await writeJsonAtomic(options.state, state);
    process.stdout.write(JSON.stringify(publicSummary(state), null, 2) + '\n');
  } finally {
    await context.close();
  }
}

const options = parseOptions(process.argv.slice(2));
if (options.command === 'plan') await plan(options);
else if (options.command === 'run') await run(options);
else process.stdout.write(JSON.stringify(publicSummary(await readJson(options.state)), null, 2) + '\n');
