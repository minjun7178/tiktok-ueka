import assert from 'node:assert/strict';
import test from 'node:test';
import { parseDisplayedTags } from '../scripts/campaign-gen-tagging.mjs';
import { discoveryCandidates } from '../scripts/targeted-creator-cohort.mjs';
import {
  auditGenTaggingState,
  classifyCreatorRows,
  closeIncrementalTag,
  createGenTaggingState,
  createIncrementalGenTaggingState,
  deleteConfirmation,
  deleteAllConfirmation,
  hashIdentity,
  normalizeHandle,
  parseMoney,
  recordCompletedTag,
  recordIncrementalTagPart,
  selectGenTagsForDeletion,
  selectAllOperatingTags,
} from '../scripts/campaign-gen-tagging-core.mjs';
import {
  classifyLevelRows,
  createLevelTaggingPlan,
  recordPart,
  remainingPlanCapacity,
  reservationResumePage,
} from '../scripts/level-tagging.mjs';

test('normalizes creator values', () => {
  assert.equal(normalizeHandle(' @Creator.Name '), 'creator.name');
  assert.equal(parseMoney('$1,234.50'), 1234.5);
  assert.equal(parseMoney('$0.00'), 0);
});

test('selects only available untagged level-three creators for L3 batches', () => {
  const result = classifyLevelRows([
    { creatorId: '1', handle: 'l3-ready', level: 3, allTags: [], selectable: true },
    { creatorId: '2', handle: 'l3-existing', level: 3, allTags: ['L3-1'], selectable: true },
    { creatorId: '3', handle: 'l3-unavailable', level: 3, allTags: [], selectable: false },
    { creatorId: '4', handle: 'l2', level: 2, allTags: [], selectable: true },
  ]);
  assert.deepEqual(result.eligible.map(row => row.handle), ['l3-ready']);
  assert.deepEqual(result.alreadyTagged.map(row => row.handle), ['l3-existing']);
  assert.deepEqual(result.unavailable.map(row => row.handle), ['l3-unavailable']);
  assert.deepEqual(result.otherLevel.map(row => row.handle), ['l2']);
});

test('selects only completely untagged creators at or above the minimum level', () => {
  const result = classifyLevelRows([
    { creatorId: '1', handle: 'l3-ready', level: 3, allTags: [], selectable: true },
    { creatorId: '2', handle: 'l4-ready', level: 4, allTags: [], selectable: true },
    { creatorId: '3', handle: 'tagged-other', level: 5, allTags: ['GEN1'], selectable: true },
    { creatorId: '4', handle: 'tagged-this-run', level: 4, allTags: ['L3PLUS1118-1'], selectable: true },
    { creatorId: '5', handle: 'l2', level: 2, allTags: [], selectable: true },
    { creatorId: '6', handle: 'unavailable', level: 3, allTags: [], selectable: false },
  ], {
    minLevel: 3,
    tagPrefix: 'L3PLUS1118-',
    untaggedOnly: true,
  });
  assert.deepEqual(result.eligible.map(row => row.handle), ['l3-ready', 'l4-ready']);
  assert.deepEqual(result.otherTagged.map(row => row.handle), ['tagged-other']);
  assert.deepEqual(result.alreadyTagged.map(row => row.handle), ['tagged-this-run']);
  assert.deepEqual(result.unavailable.map(row => row.handle), ['unavailable']);
  assert.deepEqual(result.otherLevel.map(row => row.handle), ['l2']);
});

test('empty Tags placeholders count as untagged and a missing Tags column stops selection', () => {
  assert.deepEqual(parseDisplayedTags('-\n—'), []);
  assert.deepEqual(parseDisplayedTags('GEN7\n-'), ['GEN7']);
  const row = { creatorId: '1', handle: 'example', level: 3, allTags: null, selectable: true };
  assert.throws(() => classifyLevelRows([row], { minLevel: 3, untaggedOnly: true }), /Tags 열/);
});

test('discovery returns unique selectable handles at the approved minimum level', () => {
  const rows = [
    { handle: '@Example.A', level: 3, selectable: true },
    { handle: 'example.a', level: 3, selectable: true },
    { handle: 'example_b', level: 4, selectable: true },
    { handle: 'lower', level: 2, selectable: true },
    { handle: 'unavailable', level: 5, selectable: false },
  ];
  assert.deepEqual(discoveryCandidates(rows, 3), [
    { handle: 'example.a', level: 3 }, { handle: 'example_b', level: 4 },
  ]);
});

test('builds contiguous fifty-person L3 tag plans and blocks existing-tag conflicts', () => {
  const ready = createLevelTaggingPlan({
    level: 3,
    tagPrefix: 'L3-',
    shopId: '8651858975596646872',
    shopRegion: 'US',
    pagesScanned: 42,
    creatorCount: 121,
    unavailableCount: 2,
    alreadyTaggedCount: 0,
    existingTags: [],
  });
  assert.equal(ready.status, 'READY');
  assert.deepEqual(ready.plan.target_tags, ['L3-1', 'L3-2', 'L3-3']);

  const conflict = createLevelTaggingPlan({
    level: 3,
    tagPrefix: 'L3-',
    shopId: '8651858975596646872',
    shopRegion: 'US',
    pagesScanned: 42,
    creatorCount: 71,
    unavailableCount: 0,
    alreadyTaggedCount: 50,
    existingTags: ['L3-1'],
  });
  assert.equal(conflict.status, 'CONFLICT');
  assert.deepEqual(conflict.plan.existing_tags, ['L3-1']);
});

test('records minimum-level untagged scope in the creator-level plan', () => {
  const plan = createLevelTaggingPlan({
    level: 3,
    minLevel: 3,
    levelMode: 'MINIMUM',
    untaggedOnly: true,
    tagPrefix: 'L3PLUS1118-',
    shopId: '8651858975596646872',
    shopRegion: 'US',
    pagesScanned: 366,
    creatorCount: 74,
    unavailableCount: 3,
    alreadyTaggedCount: 0,
    otherTaggedCount: 1800,
    levelDistribution: { 3: 55, 4: 19 },
    existingTags: [],
  });
  assert.equal(plan.level_mode, 'MINIMUM');
  assert.equal(plan.min_level, 3);
  assert.equal(plan.untagged_only, true);
  assert.equal(plan.plan.other_tagged_creators, 1800);
  assert.deepEqual(plan.plan.target_tags, ['L3PLUS1118-1', 'L3PLUS1118-2']);
});

test('resumes an existing L3 tag checkpoint that predates identity hashes', () => {
  const state = {
    next_tag_number: 1,
    seen_hashes: [],
    tags: [{ tag_name: 'L3-1', status: 'OPEN', actual_count: 17, source_pages: [] }],
  };
  recordPart(state, 'L3-1', 47, [{ identityHash: 'new-hash' }]);
  assert.equal(state.tags[0].actual_count, 18);
  assert.deepEqual(state.tags[0].identity_hashes, ['new-hash']);
  assert.deepEqual(state.seen_hashes, ['new-hash']);
});

test('caps L3 selection at the remaining approved plan count', () => {
  const state = {
    plan: { eligible_creators: 2195 },
    seen_hashes: Array.from({ length: 2192 }, (_, index) => `seen-${index}`),
    tags: [{ tag_name: 'L3-44', actual_count: 42, reserved_count: 0 }],
  };
  assert.equal(remainingPlanCapacity(state), 3);
  state.tags[0].reserved_count = 2;
  assert.equal(remainingPlanCapacity(state), 1);
});

test('resumes creator-level reconciliation near the active reservation page', () => {
  const state = {
    tags: [{ tag_name: 'L3-24', reserved_hashes: ['active-hash'] }],
    unverified_applications: [
      { tag_name: 'L3-15', page: 130, identity_hashes: ['released-hash'] },
      { tag_name: 'L3-24', page: 236, identity_hashes: ['active-hash'] },
    ],
  };
  assert.equal(reservationResumePage(state), 234);
  assert.equal(reservationResumePage({ tags: [], unverified_applications: [] }), 1);
});

test('selects only new, zero-GMV, non-VIP, selectable rows', () => {
  const seen = new Set([hashIdentity('id:1')]);
  const result = classifyCreatorRows([
    { creatorId: '1', handle: 'seen', gmv: '$0.00', tags: [], selectable: true },
    { creatorId: '2', handle: 'vip', gmv: '$0.00', tags: ['VIP2'], selectable: true },
    { creatorId: '3', handle: 'seller', gmv: '$1.00', tags: [], selectable: true },
    { creatorId: '4', handle: 'off', gmv: '$0.00', tags: [], selectable: false },
    { creatorId: '5', handle: 'good', gmv: '$0.00', tags: ['OLD'], selectable: true },
  ], { seenHashes: seen });
  assert.deepEqual(result.selected.map(row => row.handle), ['good']);
  assert.equal(result.skipped.duplicate.length, 1);
  assert.equal(result.skipped.vip.length, 1);
  assert.equal(result.skipped.positive_gmv.length, 1);
  assert.equal(result.skipped.unavailable.length, 1);
});

test('incremental candidate mode includes VIP and positive-GMV creators but skips unavailable and existing GEN', () => {
  const result = classifyCreatorRows([
    { creatorId: '1', handle: 'vip', gmv: '$50.00', tags: ['VIP1'], selectable: true },
    { creatorId: '2', handle: 'seller', gmv: '$1.00', tags: [], selectable: true },
    { creatorId: '3', handle: 'tagged', gmv: '$0.00', tags: ['GEN9'], selectable: true },
    { creatorId: '4', handle: 'off', gmv: '$0.00', tags: [], selectable: false },
  ], { includeManagedCreators: true });
  assert.deepEqual(result.selected.map(row => row.handle), ['vip', 'seller']);
  assert.equal(result.skipped.existing_gen.length, 1);
  assert.equal(result.skipped.unavailable.length, 1);
  assert.equal(result.skipped.vip.length, 0);
  assert.equal(result.skipped.positive_gmv.length, 0);
});

test('rebuild trusts visible GEN coverage but not a stale local identity checkpoint', () => {
  const staleSeen = new Set([hashIdentity('id:2')]);
  const result = classifyCreatorRows([
    { creatorId: '1', handle: 'already', gmv: '$0.00', tags: ['GEN1'], selectable: true },
    { creatorId: '2', handle: 'plain', gmv: '$0.00', tags: [], selectable: true },
  ], { seenHashes: new Set(), includeManagedCreators: true });
  assert.deepEqual(result.selected.map(row => row.handle), ['plain']);
  assert.equal(result.skipped.existing_gen.length, 1);
  assert.equal(staleSeen.size, 1);
});

test('full rebuild records and audits intentional cross-tag overlap', () => {
  const state = createGenTaggingState({ shopId: '123' });
  recordCompletedTag(state, {
    tagName: 'GEN1', sourcePage: 1,
    identityHashes: [hashIdentity('id:1'), hashIdentity('id:2')],
    skipped: { duplicate: 1 },
  });
  assert.equal(state.next_tag_number, 2);
  assert.equal(state.totals.tagged, 2);
  assert.equal(state.totals.duplicate_skips, 1);
  assert.equal(auditGenTaggingState(state).ok, true);
  recordCompletedTag(state, {
    tagName: 'GEN2', sourcePage: 2, identityHashes: [hashIdentity('id:2')],
  });
  const audit = auditGenTaggingState(state);
  assert.equal(audit.ok, true);
  assert.equal(audit.membership_assignments, 3);
  assert.equal(audit.unique_creators, 2);
  assert.equal(audit.overlapping_memberships, 1);
});

test('audits a finalized checkpoint without retaining creator identity hashes', () => {
  const state = createGenTaggingState({ shopId: '123' });
  recordCompletedTag(state, {
    tagName: 'GEN1', sourcePage: 1,
    identityHashes: [hashIdentity('id:1'), hashIdentity('id:2')],
  });
  state.tags = state.tags.map(tag => ({
    ...tag,
    membership_hash: hashIdentity([...tag.identity_hashes].sort().join('|')),
    identity_hashes: undefined,
  }));
  state.seen_hashes = [];
  state.status = 'FINALIZED';
  const audit = auditGenTaggingState(state);
  assert.equal(audit.ok, true);
  assert.equal(audit.finalized, true);
  assert.equal(audit.membership_assignments, 2);
  assert.equal(audit.unique_creators, null);
});

test('packs incremental creators from multiple source pages into one GEN tag', () => {
  const state = createIncrementalGenTaggingState({
    shopId: '123',
    nextTagNumber: 8,
    plan: { complete_scan: true, pages_scanned: 3, untagged_creators: 50, max_existing_gen: 7 },
  });
  recordIncrementalTagPart(state, {
    tagName: 'GEN8', sourcePage: 2,
    identityHashes: [hashIdentity('id:1'), hashIdentity('id:2')],
  });
  recordIncrementalTagPart(state, {
    tagName: 'GEN8', sourcePage: 3,
    identityHashes: [hashIdentity('id:3')],
  });
  assert.equal(state.tags[0].actual_count, 3);
  assert.deepEqual(state.tags[0].source_pages, [2, 3]);
  assert.equal(state.next_tag_number, 8);
  assert.throws(() => recordIncrementalTagPart(state, {
    tagName: 'GEN8', sourcePage: 3,
    identityHashes: [hashIdentity('id:3')],
  }), /이미 기록된/);
  closeIncrementalTag(state);
  assert.equal(state.tags[0].status, 'COMPLETE');
  assert.equal(state.next_tag_number, 9);
  assert.equal(auditGenTaggingState(state).ok, true);
});

test('builds a strict descending GEN deletion plan', () => {
  const selected = selectGenTagsForDeletion(['VIP1', 'gen2', 'GEN1', 'GEN4', 'GEN2'], { from: 1, to: 3 });
  assert.deepEqual(selected, ['GEN2', 'GEN1']);
  assert.equal(deleteConfirmation(selected), 'DELETE GEN TAGS GEN1-GEN2 2');
});

test('builds an all operating-tag deletion plan', () => {
  const selected = selectAllOperatingTags(['VIP1', 'GEN2', 'other', 'GEN1', 'VIP3']);
  assert.deepEqual(selected, ['GEN2', 'GEN1', 'VIP3', 'VIP1']);
  assert.equal(deleteAllConfirmation(selected), 'DELETE ALL TAGS 4');
});
