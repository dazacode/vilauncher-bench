#!/usr/bin/env node
// The ingest Action's entry point. Two commands:
//
//   node scripts/ingest.mjs process <outcomes.json> <commit-message.txt>
//       Collects the work (the triggering event plus a sweep of anything a cancelled run left),
//       validates, stores, rebuilds data/aggregate.json and writes the outcomes. Changes only
//       files under data/. Posts nothing.
//   node scripts/ingest.mjs notify <outcomes.json>
//       After the data commit is pushed: comments, labels, closes and locks each issue.
//
// Input comes only from the environment (set by the workflow from the event):
//   GITHUB_TOKEN, GITHUB_REPOSITORY, EVENT_NAME, EVENT_ACTION, ISSUE_NUMBER, ISSUE_BODY,
//   ISSUE_USER_ID, LABEL_NAME. Nothing from it reaches a shell. A run never fails silently: an
//   issue left open (API error, failed push) is picked up by the next run's sweep.

import { readFileSync, writeFileSync } from 'node:fs';
import { client } from '../lib/github.mjs';
import { commentFor, processTasks } from '../lib/ingest.mjs';
import { loadExclusions, readAll } from '../lib/store.mjs';

const DATA = 'data';
const env = process.env;
const repo = env.GITHUB_REPOSITORY;
const gh = client(env.GITHUB_TOKEN);
const DONE = new Set(['accepted', 'refused']);

const labelNames = (issue) => issue.labels.map((l) => (typeof l === 'string' ? l : l.name));

async function issueState(number) {
  const data = await gh.graphql(
    'query($owner:String!,$name:String!,$number:Int!){repository(owner:$owner,name:$name){issue(number:$number){lastEditedAt}}}',
    { owner: repo.split('/')[0], name: repo.split('/')[1], number },
  );
  return data.repository.issue;
}

async function collect() {
  const tasks = [];
  const seen = new Set();
  const number = Number(env.ISSUE_NUMBER);

  if (env.EVENT_NAME === 'issues' && Number.isInteger(number) && number > 0) {
    const current = await gh.request('GET', `/repos/${repo}/issues/${number}`);
    const labels = labelNames(current);
    // Only submissions from the bench form; other issues (deletion requests) are for people.
    if (env.EVENT_ACTION === 'opened' && labels.includes('bench') && !labels.some((l) => DONE.has(l))) {
      // The event's body is the body as opened.
      tasks.push({ kind: 'submit', issue: number, body: env.ISSUE_BODY ?? '', userId: Number(env.ISSUE_USER_ID) });
      seen.add(number);
    }
    if (env.EVENT_ACTION === 'labeled' && env.LABEL_NAME === 'exclude') {
      tasks.push({ kind: 'exclude', issue: number });
    }
  }

  // Sweep: open submissions a cancelled run never processed. GitHub keeps at most one pending
  // run per concurrency group, so a burst of issues can drop runs.
  const open = await gh.list(`/repos/${repo}/issues?state=open&labels=bench&sort=created&direction=asc`);
  for (const issue of open) {
    if (issue.pull_request || seen.has(issue.number) || labelNames(issue).some((l) => DONE.has(l))) continue;
    const { lastEditedAt } = await issueState(issue.number);
    tasks.push({ kind: 'submit', issue: issue.number, body: issue.body ?? '', userId: issue.user.id, edited: lastEditedAt !== null });
    seen.add(issue.number);
  }

  // Sweep: exclude labels whose contribution is still stored.
  const stored = new Set(readAll(DATA).map((r) => r.issue));
  const excludedIssues = new Set([...loadExclusions(DATA).keys.values()]);
  const labelled = await gh.list(`/repos/${repo}/issues?state=all&labels=exclude`);
  for (const issue of labelled) {
    if (stored.has(issue.number) && !excludedIssues.has(issue.number) && !tasks.some((t) => t.kind === 'exclude' && t.issue === issue.number)) {
      tasks.push({ kind: 'exclude', issue: issue.number });
    }
  }
  return tasks;
}

async function processCommand(outcomesPath, messagePath) {
  const tasks = await collect();
  const outcomes = await processTasks(tasks, { dataDir: DATA, gh });
  writeFileSync(outcomesPath, JSON.stringify(outcomes, null, 2));
  const summary = outcomes.map((o) => `#${o.issue} ${o.result}${o.code ? ` (${o.code})` : ''}`);
  writeFileSync(messagePath, `Benchmark data: ${summary.join(', ') || 'rebuild'}\n`);
  for (const line of summary) console.log(line);
}

async function notifyCommand(outcomesPath) {
  const outcomes = JSON.parse(readFileSync(outcomesPath, 'utf8'));
  for (const outcome of outcomes) {
    const path = `/repos/${repo}/issues/${outcome.issue}`;
    await gh.request('POST', `${path}/comments`, { body: commentFor(outcome) });
    if (outcome.result !== 'excluded') {
      await gh.request('POST', `${path}/labels`, { labels: [outcome.result] });
    }
    const issue = await gh.request('GET', path);
    if (issue.state !== 'closed') {
      await gh.request('PATCH', path, {
        state: 'closed',
        state_reason: outcome.result === 'accepted' ? 'completed' : 'not_planned',
      });
    }
    // After a log refusal the issue stays unlocked, so its author can still edit the file out.
    if (!issue.locked && outcome.code !== 'log-private') {
      await gh.request('PUT', `${path}/lock`, { lock_reason: 'resolved' });
    }
    console.log(`#${outcome.issue} ${outcome.result}: notified`);
  }
}

const [command, a, b] = process.argv.slice(2);
try {
  if (command === 'process' && a && b) await processCommand(a, b);
  else if (command === 'notify' && a) await notifyCommand(a);
  else {
    console.error('usage: ingest.mjs process <outcomes.json> <message.txt> | notify <outcomes.json>');
    process.exit(2);
  }
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
