import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateSmartPilot, exportSmartPilotReport } from '../smart-pilot.ts';

const eligible = [
  { id: 'opaque-a', bytes: 2 },
  { id: 'opaque-b', bytes: 3 },
  { id: 'opaque-c', bytes: 4 },
  { id: 'opaque-d', bytes: 5 },
];
const snapshot = (testerId, atMs, options = {}) => ({
  testerId, atMs, byteBudget: 6, eligible,
  selected: ['opaque-a', 'opaque-b'], recency: ['opaque-a', 'opaque-c'],
  ...options,
});
const need = (needId, testerId, atMs, candidateId, cohort = 'natural') => ({
  needId, testerId, atMs, candidateId, cohort, status: 'eligible',
});

test('scores all paired outcomes against the latest snapshot at or before each need', () => {
  const report = evaluateSmartPilot({
    repeatWindowMs: 0,
    snapshots: [
      snapshot('tester-a', 20, { selected: ['opaque-d'], recency: [] }),
      snapshot('tester-a', 10),
    ],
    observations: [
      need('nd', 'tester-a', 15, 'opaque-d'),
      need('na', 'tester-a', 10, 'opaque-a'),
      need('nb', 'tester-a', 11, 'opaque-b'),
      need('nc', 'tester-a', 12, 'opaque-c'),
      need('ne', 'tester-a', 20, 'opaque-d'),
      need('early', 'tester-a', 9, 'opaque-a'),
      need('other', 'tester-b', 20, 'opaque-d'),
      need('absent', 'tester-a', 21, 'opaque-e'),
    ],
  });
  assert.equal(report.natural.observed, 8);
  assert.equal(report.natural.scored, 5);
  assert.equal(report.natural.missingSnapshot, 2);
  assert.equal(report.natural.absentFromSnapshot, 1);
  assert.deepEqual(report.natural.paired, { both: 1, selectedOnly: 2, recencyOnly: 1, neither: 1 });
  assert.deepEqual(report.natural.scoredSnapshotBytes, { budget: 30, selected: 25, recency: 24 });
});

test('deduplicates needs per tester and cohort with an explicit non-sliding repeat window', () => {
  const observations = [
    need('a-late', 'tester-a', 110, 'opaque-a'),
    need('a-first', 'tester-a', 100, 'opaque-a'),
    need('a-repeat', 'tester-a', 109, 'opaque-a'),
    need('b-same', 'tester-b', 100, 'opaque-a'),
    need('script-same', 'tester-a', 100, 'opaque-a', 'scripted'),
    need('script-repeat', 'tester-a', 101, 'opaque-a', 'scripted'),
  ];
  const input = {
    repeatWindowMs: 10,
    snapshots: [snapshot('tester-a', 0), snapshot('tester-b', 0)],
    observations,
  };
  const report = evaluateSmartPilot(input);
  assert.equal(report.natural.scored, 3);
  assert.equal(report.natural.repeat, 1);
  assert.equal(report.scripted.scored, 1);
  assert.equal(report.scripted.repeat, 1);
  assert.deepEqual(report, evaluateSmartPilot({ ...input, observations: [...observations].reverse() }));
});

test('exports aggregates explicitly without raw observations, names, query text or identifiers', () => {
  const input = {
    repeatWindowMs: 0,
    snapshots: [snapshot('private-tester', 0)],
    observations: [
      { ...need('private-need', 'private-tester', 1, 'opaque-a'), path: 'hidden/path' },
      { needId: 'private-unconfirmed', testerId: 'private-tester', atMs: 2, cohort: 'natural', status: 'unconfirmed', query: 'private-search' },
      { needId: 'private-ineligible', testerId: 'private-tester', atMs: 3, cohort: 'natural', status: 'ineligible' },
      { needId: 'private-network', testerId: 'private-tester', atMs: 4, cohort: 'scripted', status: 'network' },
    ],
  };
  const json = exportSmartPilotReport(input);
  assert.doesNotMatch(json, /private-|opaque-|hidden\/path/);
  const report = JSON.parse(json);
  assert.deepEqual(Object.keys(report), ['repeatWindowMs', 'natural', 'scripted']);
  assert.equal(report.natural.observed, 3);
  assert.equal(report.natural.scored, 1);
  assert.equal(report.natural.ineligible, 1);
  assert.equal(report.natural.unconfirmed, 1);
  assert.equal(report.scripted.network, 1);
  assert.equal(report.scripted.scored, 0);
});

test('rejects invalid snapshots and ambiguous duplicate inputs instead of changing the denominator', () => {
  const input = { repeatWindowMs: 10, snapshots: [snapshot('t', 0)], observations: [] };
  assert.throws(() => evaluateSmartPilot({ ...input, repeatWindowMs: -1 }), /Repeat window/);
  assert.throws(() => evaluateSmartPilot({ ...input, snapshots: [snapshot('t', 0, { byteBudget: 5 })] }), /shared byte budget/);
  assert.throws(() => evaluateSmartPilot({ ...input, snapshots: [snapshot('t', 0, { selected: ['opaque-e'] })] }), /unique eligible/);
  assert.throws(() => evaluateSmartPilot({ ...input, snapshots: [snapshot('t', 0, { recency: ['opaque-a', 'opaque-a'] })] }), /unique eligible/);
  assert.throws(() => evaluateSmartPilot({ ...input, snapshots: [snapshot('t', 0, { eligible: [eligible[0], eligible[0]] })] }), /duplicate candidate/);
  assert.throws(() => evaluateSmartPilot({ ...input, snapshots: [snapshot('t', 0), snapshot('t', 0)] }), /same time/);
  const repeated = need('same-id', 't', 0, 'opaque-a');
  assert.throws(() => evaluateSmartPilot({ ...input, observations: [repeated, repeated] }), /IDs must be unique/);
});
