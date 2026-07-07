#!/usr/bin/env node
// Proactive agent runner. See Notion "Proactive Operations Protocol" (AI OS)
// and "July Revenue Sprint — Claude Code Handoff" section 5 for the spec.

const NOTION_VERSION = '2022-06-28';
const NOTION_TOKEN = process.env.NOTION_TOKEN;
const ANTHROPIC_API_KEY = process.env.ANTHROPIC_API_KEY;
const RESEND_API_KEY = process.env.RESEND_API_KEY;
const DIGEST_TO = process.env.DIGEST_TO_EMAIL || 'ctsiripidou@gmail.com';
const DIGEST_FROM = process.env.DIGEST_FROM_EMAIL || 'agents@livewellbychristina.com';
const CLAUDE_MODEL = process.env.CLAUDE_MODEL || 'claude-sonnet-5';

const IDS = {
  weeklyActionBoard: '14ec75e5-c253-499b-8c9b-4c985e2539ef',
  julyTargets: '390c0a08-05bd-8116-9bb9-cdf2001b293b',
  revenueLog: '38bc0a08-05bd-81a6-9fe8-c934b382c7ce',
  proactiveProtocol: '396c0a08-05bd-8174-891d-c98ef299da97',
  marketingManagerRoleCard: '361c0a08-05bd-80b9-b879-df64a8024a96',
  revenueManagerRoleCard: '38bc0a08-05bd-8147-90cc-cf73747a438f',
};

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i].startsWith('--')) {
      out[argv[i].slice(2)] = argv[i + 1];
      i += 1;
    }
  }
  return out;
}

async function notionRequest(path, options = {}) {
  const res = await fetch(`https://api.notion.com/v1/${path}`, {
    ...options,
    headers: {
      Authorization: `Bearer ${NOTION_TOKEN}`,
      'Notion-Version': NOTION_VERSION,
      'Content-Type': 'application/json',
      ...(options.headers || {}),
    },
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Notion API ${path} failed: ${res.status} ${body}`);
  }
  return res.json();
}

function richTextToPlain(richTextArray = []) {
  return richTextArray.map((t) => t.plain_text ?? t.text?.content ?? '').join('');
}

function blockToPlain(block) {
  const data = block[block.type];
  if (!data) return '';
  if (data.rich_text) return richTextToPlain(data.rich_text);
  if (block.type === 'table_row') return data.cells.map(richTextToPlain).join(' | ');
  return '';
}

async function getPageText(pageId, { includeTables = false } = {}) {
  let cursor;
  const lines = [];
  do {
    const q = cursor ? `?start_cursor=${cursor}` : '';
    const page = await notionRequest(`blocks/${pageId}/children${q}`);
    for (const block of page.results) {
      const text = blockToPlain(block);
      if (text) lines.push(text);
      if (block.has_children && (includeTables || block.type !== 'table')) {
        const nested = await getPageText(block.id, { includeTables });
        if (nested) lines.push(nested);
      }
    }
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);
  return lines.join('\n');
}

async function queryBoard() {
  const results = [];
  let cursor;
  do {
    const body = cursor ? { start_cursor: cursor } : {};
    const page = await notionRequest(`databases/${IDS.weeklyActionBoard}/query`, {
      method: 'POST',
      body: JSON.stringify(body),
    });
    results.push(...page.results);
    cursor = page.has_more ? page.next_cursor : undefined;
  } while (cursor);
  return results;
}

function summarizeBoard(rows) {
  return rows.map((row) => {
    const p = row.properties;
    return {
      task: richTextToPlain(p.Task?.title),
      priority: p.Priority?.select?.name,
      category: p.Category?.select?.name,
      progress: p.Progress?.select?.name,
      approval: p.Approval?.select?.name,
      assignedTo: p['Assigned To']?.select?.name,
      notes: richTextToPlain(p.Notes?.rich_text),
      createdTime: row.created_time,
    };
  });
}

async function createBoardTask({ task, priority, category, notes, assignedTo }) {
  return notionRequest('pages', {
    method: 'POST',
    body: JSON.stringify({
      parent: { database_id: IDS.weeklyActionBoard },
      properties: {
        Task: { title: [{ text: { content: task } }] },
        Priority: { select: { name: priority || 'P3 — Medium' } },
        Category: { select: { name: category || 'Operations' } },
        Notes: { rich_text: [{ text: { content: notes || '' } }] },
        Progress: { select: { name: 'Pending' } },
        Approval: { select: { name: 'Needs Approval' } },
        'Assigned To': { select: { name: assignedTo || 'Marketing Manager' } },
      },
    }),
  });
}

async function findRevenueTrackerRow(weekLabel) {
  const children = await notionRequest(`blocks/${IDS.revenueLog}/children?page_size=100`);
  const tables = children.results.filter((b) => b.type === 'table');
  for (const table of tables) {
    const rows = await notionRequest(`blocks/${table.id}/children`);
    for (const row of rows.results) {
      const firstCell = richTextToPlain(row.table_row.cells[0]);
      if (firstCell.trim() === weekLabel.trim()) {
        return { table, row };
      }
    }
  }
  return null;
}

async function updateRevenueTrackerRow(weekLabel, values) {
  // values: { ebook1, ebook2, amazon, iin, total, whatDroveIt }
  const found = await findRevenueTrackerRow(weekLabel);
  if (!found) {
    console.warn(`Revenue tracker: no row found for week "${weekLabel}", skipping`);
    return false;
  }
  const cellText = (s) => (s === undefined || s === null || s === '' ? [] : [{ type: 'text', text: { content: String(s) } }]);
  const cells = [
    found.row.table_row.cells[0],
    cellText(values.ebook1),
    cellText(values.ebook2),
    cellText(values.amazon),
    cellText(values.iin),
    cellText(values.total),
    cellText(values.whatDroveIt),
  ];
  await notionRequest(`blocks/${found.row.id}`, {
    method: 'PATCH',
    body: JSON.stringify({ table_row: { cells } }),
  });
  return true;
}

async function callClaude(system, userPrompt) {
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'x-api-key': ANTHROPIC_API_KEY,
      'anthropic-version': '2023-06-01',
      'content-type': 'application/json',
    },
    body: JSON.stringify({
      model: CLAUDE_MODEL,
      max_tokens: 3000,
      system,
      messages: [{ role: 'user', content: userPrompt }],
    }),
  });
  if (!res.ok) {
    const body = await res.text();
    throw new Error(`Anthropic API failed: ${res.status} ${body}`);
  }
  const data = await res.json();
  return data.content.map((block) => block.text || '').join('\n');
}

function extractJson(text) {
  const fenced = text.match(/```json\s*([\s\S]*?)```/i) || text.match(/```\s*([\s\S]*?)```/);
  const raw = fenced ? fenced[1] : text;
  return JSON.parse(raw);
}

function modeInstructions(mode) {
  switch (mode) {
    case 'monday':
      return `Mode: Monday Marketing Manager run.
1. Sweep the board: any task older than 14 days with no progress goes in "flags" with a recommendation (re-date, reassign, or dismiss).
2. Write this week's plan: which reel, which carousels, which Substack issue, which revenue actions.
3. List any missing board tasks that should be created.
4. Draft the digest email: this week's plan, overdue items, decisions needed (max 5 bullets each).`;
    case 'midweek':
      return `Mode: Wednesday mid-week check.
1. Has the Tuesday reel gone out? Are this week's carousels and Substack issue in progress on the board?
2. Check outgoing content against the monetisation checklist (affiliate link, ebook mention, newsletter CTA).
3. If everything is on track, the digest body must be exactly one line: "On track, nothing needed from you." Only include more detail if something is off track.`;
    case 'friday':
      return `Mode: Friday Revenue Manager run.
1. Propose this week's revenue tracker row values for the current week (use €0 for anything with no data, never leave blank). Include which week label (from the "weekLabels" list provided) this row is for.
2. Check the next 4 weeks of the affiliate calendar for upcoming commercial moments.
3. Produce ONE specific, actionable revenue idea in the standard format (Opportunity / Source / Recommended action / Effort required from Christina / Estimated revenue potential / Deadline) as a new board task.
4. Draft the digest email: revenue this week vs the €500 July stretch target, the new idea, one action for Christina.`;
    default:
      throw new Error(`Unknown mode: ${mode}`);
  }
}

function responseFormatInstructions() {
  return `Respond with ONLY a JSON object (inside a \`\`\`json code fence), no other prose, matching this shape:
{
  "tasks": [ { "task": string, "priority": "P1 — Critical"|"P2 — High"|"P3 — Medium"|"P4 — Low", "category": "Revenue"|"Growth"|"SEO"|"Content"|"Platform"|"Operations", "notes": string, "assignedTo": string } ],
  "revenueRow": { "week": string, "ebook1": string, "ebook2": string, "amazon": string, "iin": string, "total": string, "whatDroveIt": string } | null,
  "digest": { "subject": string, "html": string }
}
Every draft, task, and email must follow the brand rules: no dashes, no guilt, no medical claims. Nothing here gets published externally — tasks are created as "Needs Approval" and the email is an internal digest to Christina only.`;
}

async function main() {
  const { agent, mode } = parseArgs(process.argv.slice(2));
  if (!agent || !mode) throw new Error('Usage: run-agent.js --agent <marketing-manager|revenue-manager> --mode <monday|midweek|friday>');
  if (!NOTION_TOKEN) throw new Error('NOTION_TOKEN is not set');
  if (!ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set');

  const roleCardId = agent === 'revenue-manager' ? IDS.revenueManagerRoleCard : IDS.marketingManagerRoleCard;

  const [protocol, roleCard, targets, boardRows] = await Promise.all([
    getPageText(IDS.proactiveProtocol),
    getPageText(roleCardId),
    getPageText(IDS.julyTargets),
    queryBoard(),
  ]);

  const board = summarizeBoard(boardRows);
  const weekLabels = ['29 Jun – 5 Jul', '6 – 12 Jul', '13 – 19 Jul', '20 – 26 Jul', '27 Jul – 2 Aug'];

  const system = [
    `You are the ${agent === 'revenue-manager' ? 'Revenue Manager' : 'Marketing Manager'} agent for Live Well by Christina, running an automated scheduled session.`,
    'Role card:',
    roleCard,
    'Proactive Operations Protocol (binding rules for this run):',
    protocol,
  ].join('\n\n---\n\n');

  const userPrompt = [
    `Today: ${new Date().toISOString().slice(0, 10)}`,
    modeInstructions(mode),
    `Available revenue tracker week labels: ${JSON.stringify(weekLabels)}`,
    'Current month targets page:',
    targets,
    'Weekly Action Board (current state):',
    JSON.stringify(board, null, 2),
    responseFormatInstructions(),
  ].join('\n\n');

  const raw = await callClaude(system, userPrompt);
  const parsed = extractJson(raw);

  for (const task of parsed.tasks || []) {
    await createBoardTask(task);
  }

  if (mode === 'friday' && parsed.revenueRow) {
    await updateRevenueTrackerRow(parsed.revenueRow.week, parsed.revenueRow);
  }

  let emailSent = false;
  if (parsed.digest) {
    if (!RESEND_API_KEY) {
      console.warn('RESEND_API_KEY not set; skipping digest email, Notion writes are already done');
    } else {
      try {
        const res = await fetch('https://api.resend.com/emails', {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${RESEND_API_KEY}`,
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            from: DIGEST_FROM,
            to: [DIGEST_TO],
            subject: parsed.digest.subject,
            html: parsed.digest.html,
          }),
        });
        if (!res.ok) {
          console.warn(`Resend failed: ${res.status} ${await res.text()}`);
        } else {
          emailSent = true;
        }
      } catch (err) {
        console.warn(`Resend error: ${err.message}`);
      }
    }
  }

  console.log(JSON.stringify({
    agent,
    mode,
    tasksCreated: (parsed.tasks || []).length,
    revenueRowUpdated: mode === 'friday' && !!parsed.revenueRow,
    emailSent,
  }, null, 2));
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
