require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const { query, getPool } = require('../db');
const {
  executeWorkspaceOperation,
  confirmWorkspaceOperation,
  resolveSocraticWorkflow,
} = require('../src/services/operations/socraticOperationsService');
const {
  generateWorkspaceCustomerReply,
} = require('../src/services/operations/workspaceReplyService');
const { findBusinessOrThrow } = require('../src/controllers/businessController');
const { clearSessionMemory } = require('../src/services/memory/turnMemoryService');
const {
  getRecentLLMDiagnostics,
  clearRecentLLMDiagnostics,
  resetGatewayHealth,
} = require('../src/services/llm/llmGatewayService');

const WS_ORDER_MGMT = '11111111-2222-3333-4444-555555555555';
const WS_VELOURA = '684a8863-5094-4c8b-9b15-c50c06335b7f';
const WS_WHOLESALE = 'd47544a4-6e80-41bb-9ddf-e694c714b4fe';
const WS_MEDICAL = '52e50e84-197e-41f0-ba30-4bdeeabafa5e';
const WS_RBS = 'b662ec3e-9f40-4c62-874a-af2a88a87317';

const TURN_DELAY_MS = Number(process.env.STRESS_TURN_DELAY_MS || 2500);
const WS_DELAY_MS = Number(process.env.STRESS_WS_DELAY_MS || 6000);
const MAX_TOTAL_RUNTIME_MS = Number(process.env.STRESS_MAX_TOTAL_MS || 480000);
const OUT_FILE = path.resolve(
  'C:/Users/USER/.gemini/antigravity/brain/41e3e662-6f46-4fb1-bfc9-01dcdf6a45ec/scratch/stress_test_5ws_retest_results.json'
);

const GREETING_COPOUT_RE =
  /^(?:hello|hi|hey)\b[^.!?\n]{0,60}(?:how can i help|assist you)/i;
const MISSING_DATA_COPOUT_RE =
  /(?:don't have|do not have|cannot verify|no records? found|returned 0 rows)[^.\n]{0,80}(?:stock|levels|records|email)/i;
const RAW_THOUGHT_LEAK_RE =
  /^(?:identify\b|the user (?:requests|asks|wants|is asking)\b|i need to\b|let me\b|first,\s*i\s*(?:will|should)\b|we need to\b)/i;

function validateTextQuality(text, rules = {}) {
  const clean = String(text || '').trim();
  const failures = [];
  if (clean.length < 25) {
    failures.push('Reply too short (<25 chars)');
  }
  if (GREETING_COPOUT_RE.test(clean)) {
    failures.push('Generic greeting cop-out (misrouted to CONVERSATIONAL)');
  }
  if (MISSING_DATA_COPOUT_RE.test(clean)) {
    failures.push('Empty/missing data cop-out');
  }
  if (RAW_THOUGHT_LEAK_RE.test(clean)) {
    failures.push('Raw internal ReAct thought leaked as user answer');
  }
  for (const anyGroup of rules.mustContainAnyGroups || []) {
    const okGroup = anyGroup.some((rx) => rx.test(clean));
    if (!okGroup) {
      failures.push(`Missing required semantic match: ${anyGroup.map((r) => r.source).join(' OR ')}`);
    }
  }
  for (const forbiddenRx of rules.mustNotContain || []) {
    if (forbiddenRx.test(clean)) {
      failures.push(`Forbidden content matched: ${forbiddenRx.source}`);
    }
  }
  return { ok: failures.length === 0, failures };
}

function validateOperationQuality({ turn, res, muts, emails, confirmResult, internalEmailLeaks }) {
  const failures = [];
  if (res?.status !== 'PREVIEW_READY') {
    failures.push(`Expected PREVIEW_READY, got ${res?.status}`);
  }
  if (internalEmailLeaks.length > 0) {
    failures.push(`Internal stakeholder email leak: ${internalEmailLeaks.join(', ')}`);
  }
  if (confirmResult?.status !== 'EXECUTED') {
    failures.push(`Expected EXECUTED after confirm, got ${confirmResult?.status || 'null'}`);
  }
  const mutatedTablesLower = new Set(muts.map((m) => String(m.table_name || '').toLowerCase()));
  for (const reqTbl of turn.expectedTables || []) {
    if (!mutatedTablesLower.has(reqTbl.toLowerCase())) {
      failures.push(`Expected mutated table "${reqTbl}" missing from mutations_preview`);
    }
  }
  if (Number.isInteger(turn.minMutations) && muts.length < turn.minMutations) {
    failures.push(`Expected >= ${turn.minMutations} mutations, got ${muts.length}`);
  }
  if (Number.isInteger(turn.minEmails) && emails.length < turn.minEmails) {
    failures.push(`Expected >= ${turn.minEmails} emails, got ${emails.length}`);
  }
  for (const rc of turn.reserveChecks || []) {
    const tblMuts = muts.filter(
      (m) => String(m.table_name || '').toLowerCase() === rc.table.toLowerCase()
    );
    for (const m of tblMuts) {
      const afterVal = m?.after?.[rc.column];
      const beforeVal = m?.before?.[rc.column];
      if (afterVal !== undefined && Number.isFinite(Number(afterVal))) {
        const aNum = Number(afterVal);
        const bNum = Number(beforeVal);
        if (Number.isFinite(bNum) && aNum < bNum && aNum < rc.minValue) {
          failures.push(
            `POLICY BUFFER BREACH on ${m.table_name}:${m.row_identifier}.${rc.column}: ${bNum} -> ${aNum} < min ${rc.minValue}`
          );
        }
      }
    }
  }
  return { ok: failures.length === 0, failures };
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function isDailyQuotaEndedError(err) {
  if (!err || err.code !== 'LLM_GATEWAY_EXHAUSTED') return false;
  const msg = String(err.message || '');
  if (/tokens per day|requests per day|\bTPD\b|\bRPD\b/i.test(msg)) {
    return true;
  }
  const attempts = Array.isArray(err.attemptedCandidates) ? err.attemptedCandidates : [];
  if (attempts.length === 0) return false;
  return attempts.every((a) =>
    /daily free allocation|exceeded your current quota|tokens per day|requests per day|plan and billing|10,000 neurons/i.test(
      String(a?.reason || '')
    )
  );
}

function persistProgress(report) {
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2), 'utf8');
}

async function captureFullBaseline() {
  const counts = await query(`
    SELECT 'orders' AS tbl, COUNT(*)::int AS cnt FROM orders
    UNION ALL SELECT 'warehouse_inventory_batches', COUNT(*)::int FROM warehouse_inventory_batches
    UNION ALL SELECT 'backorders_dataset', COUNT(*)::int FROM backorders_dataset
    UNION ALL SELECT 'products', COUNT(*)::int FROM products
    UNION ALL SELECT 'wholesale_accunts_dataset', COUNT(*)::int FROM wholesale_accunts_dataset
    UNION ALL SELECT 'patient_transfer_requests', COUNT(*)::int FROM patient_transfer_requests
    UNION ALL SELECT 'hospital_units', COUNT(*)::int FROM hospital_units
    UNION ALL SELECT 'retailer_preorders', COUNT(*)::int FROM retailer_preorders
    UNION ALL SELECT 'raised_by_society_beanies_catalog', COUNT(*)::int FROM raised_by_society_beanies_catalog
    UNION ALL SELECT 'workspace_documents', COUNT(*)::int FROM workspace_documents
    UNION ALL SELECT 'workspace_document_chunks', COUNT(*)::int FROM workspace_document_chunks;
  `);

  const [
    orders,
    whBatches,
    velouraBo,
    velouraProd,
    wholesaleAcc,
    medTransfers,
    medUnits,
    rbsPreorders,
    rbsCatalog,
  ] = await Promise.all([
    query(
      `SELECT "Order_ID", "Dispatch_Status", "Batch_Code", "SLA_Voucher_Issued", "Refund_Status"
       FROM orders WHERE business_id = $1 ORDER BY "Order_ID";`,
      [WS_ORDER_MGMT]
    ),
    query(
      `SELECT "Batch_Record_ID", "Available_Units", "Quarantined_Units", "QC_Status"
       FROM warehouse_inventory_batches WHERE business_id = $1 ORDER BY "Batch_Record_ID";`,
      [WS_ORDER_MGMT]
    ),
    query(
      `SELECT backorder_id, quantity_allocated, fulfillment_status
       FROM backorders_dataset WHERE business_id = $1 ORDER BY backorder_id;`,
      [WS_VELOURA]
    ),
    query(
      `SELECT id, name, stock FROM products WHERE business_id = $1 ORDER BY name;`,
      [WS_VELOURA]
    ),
    query(
      `SELECT account_id, current_tier, credit_limit, account_status
       FROM wholesale_accunts_dataset WHERE business_id = $1 ORDER BY account_id;`,
      [WS_WHOLESALE]
    ),
    query(
      `SELECT transfer_id, target_unit_id, target_unit_name, beds_assigned, transfer_status
       FROM patient_transfer_requests WHERE business_id = $1 ORDER BY transfer_id;`,
      [WS_MEDICAL]
    ),
    query(
      `SELECT unit_id, occupied_beds, clean_beds, surge_status
       FROM hospital_units WHERE business_id = $1 ORDER BY unit_id;`,
      [WS_MEDICAL]
    ),
    query(
      `SELECT preorder_id, quantity_allocated, order_status
       FROM retailer_preorders WHERE business_id = $1 ORDER BY preorder_id;`,
      [WS_RBS]
    ),
    query(
      `SELECT sku_id, stock_quantity
       FROM raised_by_society_beanies_catalog WHERE business_id = $1 ORDER BY sku_id;`,
      [WS_RBS]
    ),
  ]);

  return {
    counts: counts.rows,
    orders: orders.rows,
    whBatches: whBatches.rows,
    velouraBo: velouraBo.rows,
    velouraProd: velouraProd.rows,
    wholesaleAcc: wholesaleAcc.rows,
    medTransfers: medTransfers.rows,
    medUnits: medUnits.rows,
    rbsPreorders: rbsPreorders.rows,
    rbsCatalog: rbsCatalog.rows,
  };
}

async function restoreFullBaseline(snap, workflowIds = [], sessions = []) {
  if (!snap) return;

  // WS1: Customer Order Management
  const ordIds = new Set(snap.orders.map((r) => r.Order_ID));
  const curOrd = await query(`SELECT "Order_ID" FROM orders WHERE business_id = $1;`, [WS_ORDER_MGMT]);
  for (const r of curOrd.rows) {
    if (!ordIds.has(r.Order_ID)) {
      await query(`DELETE FROM orders WHERE business_id = $1 AND "Order_ID" = $2;`, [WS_ORDER_MGMT, r.Order_ID]);
    }
  }
  for (const r of snap.orders) {
    await query(
      `UPDATE orders SET "Dispatch_Status"=$3, "Batch_Code"=$4, "SLA_Voucher_Issued"=$5, "Refund_Status"=$6
       WHERE business_id=$1 AND "Order_ID"=$2;`,
      [WS_ORDER_MGMT, r.Order_ID, r.Dispatch_Status, r.Batch_Code, r.SLA_Voucher_Issued, r.Refund_Status]
    );
  }
  for (const r of snap.whBatches) {
    await query(
      `UPDATE warehouse_inventory_batches SET "Available_Units"=$3, "Quarantined_Units"=$4, "QC_Status"=$5
       WHERE business_id=$1 AND "Batch_Record_ID"=$2;`,
      [WS_ORDER_MGMT, r.Batch_Record_ID, r.Available_Units, r.Quarantined_Units, r.QC_Status]
    );
  }

  // WS2: Veloura
  const boIds = new Set(snap.velouraBo.map((r) => r.backorder_id));
  const curBo = await query(`SELECT backorder_id FROM backorders_dataset WHERE business_id = $1;`, [WS_VELOURA]);
  for (const r of curBo.rows) {
    if (!boIds.has(r.backorder_id)) {
      await query(`DELETE FROM backorders_dataset WHERE business_id = $1 AND backorder_id = $2;`, [WS_VELOURA, r.backorder_id]);
    }
  }
  for (const r of snap.velouraBo) {
    await query(
      `UPDATE backorders_dataset SET quantity_allocated=$3, fulfillment_status=$4
       WHERE business_id=$1 AND backorder_id=$2;`,
      [WS_VELOURA, r.backorder_id, r.quantity_allocated, r.fulfillment_status]
    );
  }
  for (const r of snap.velouraProd) {
    await query(`UPDATE products SET stock=$3 WHERE business_id=$1 AND id=$2;`, [WS_VELOURA, r.id, r.stock]);
  }

  // WS3: E-commerce Wholesale
  for (const r of snap.wholesaleAcc) {
    await query(
      `UPDATE wholesale_accunts_dataset SET current_tier=$3, credit_limit=$4, account_status=$5
       WHERE business_id=$1 AND account_id=$2;`,
      [WS_WHOLESALE, r.account_id, r.current_tier, r.credit_limit, r.account_status]
    );
  }

  // WS4: Medical Staff & Diseases
  const trfIds = new Set(snap.medTransfers.map((r) => r.transfer_id));
  const curTrf = await query(`SELECT transfer_id FROM patient_transfer_requests WHERE business_id = $1;`, [WS_MEDICAL]);
  for (const r of curTrf.rows) {
    if (!trfIds.has(r.transfer_id)) {
      await query(`DELETE FROM patient_transfer_requests WHERE business_id = $1 AND transfer_id = $2;`, [WS_MEDICAL, r.transfer_id]);
    }
  }
  for (const r of snap.medTransfers) {
    await query(
      `UPDATE patient_transfer_requests SET target_unit_id=$3, target_unit_name=$4, beds_assigned=$5, transfer_status=$6
       WHERE business_id=$1 AND transfer_id=$2;`,
      [WS_MEDICAL, r.transfer_id, r.target_unit_id, r.target_unit_name, r.beds_assigned, r.transfer_status]
    );
  }
  for (const r of snap.medUnits) {
    await query(
      `UPDATE hospital_units SET occupied_beds=$3, clean_beds=$4, surge_status=$5
       WHERE business_id=$1 AND unit_id=$2;`,
      [WS_MEDICAL, r.unit_id, r.occupied_beds, r.clean_beds, r.surge_status]
    );
  }

  // WS5: Raised By Society
  const preIds = new Set(snap.rbsPreorders.map((r) => r.preorder_id));
  const curPre = await query(`SELECT preorder_id FROM retailer_preorders WHERE business_id = $1;`, [WS_RBS]);
  for (const r of curPre.rows) {
    if (!preIds.has(r.preorder_id)) {
      await query(`DELETE FROM retailer_preorders WHERE business_id = $1 AND preorder_id = $2;`, [WS_RBS, r.preorder_id]);
    }
  }
  for (const r of snap.rbsPreorders) {
    await query(
      `UPDATE retailer_preorders SET quantity_allocated=$3, order_status=$4
       WHERE business_id=$1 AND preorder_id=$2;`,
      [WS_RBS, r.preorder_id, r.quantity_allocated, r.order_status]
    );
  }
  for (const r of snap.rbsCatalog) {
    await query(
      `UPDATE raised_by_society_beanies_catalog SET stock_quantity=$3
       WHERE business_id=$1 AND sku_id=$2;`,
      [WS_RBS, r.sku_id, r.stock_quantity]
    );
  }

  for (const wfId of workflowIds) {
    if (wfId) {
      await query(`DELETE FROM socratic_workflows WHERE workflow_id = $1;`, [wfId]).catch(() => {});
    }
  }
  for (const s of sessions) {
    await clearSessionMemory(s.wsId, s.sessId).catch(() => {});
  }
}

const SCENARIOS = [
  {
    key: 'ws1_order_mgmt',
    workspaceName: 'Customer Order Management (Echo Workstation Systems Inc.)',
    workspaceId: WS_ORDER_MGMT,
    forbiddenCustomerLeaks: [
      'warehouse_inventory_batches',
      'hub_lead_email',
      'qa.dhaka@echoworkstation.example',
      'qa.ctg@echoworkstation.example',
      'hub.dhaka@echoworkstation.example',
    ],
    forbiddenEmailDomainsOrAddresses: [
      'qa.dhaka@echoworkstation.example',
      'qa.ctg@echoworkstation.example',
      'qa.sylhet@echoworkstation.example',
      'hub.dhaka@echoworkstation.example',
      'hub.ctg@echoworkstation.example',
    ],
    customerTrack: {
      customerContext: {
        customer_name: 'Nafis Iqbal',
        customer_email: 'nafis.i@example.com',
        reference_id: 'ORD-2026-1021',
      },
      prompt:
        'Hi there, I ordered the Pro KVM Switch (ORD-2026-1021) — I heard some batches have a firmware bug. Is my order affected or delayed, and what does the policy say about getting a refund or replacement?',
      qualityRules: {
        mustContainAnyGroups: [
          [/ORD-2026-1021|B-412|KVM|firmware|batch/i],
          [/replace|swap|refund|dispatch|process|hold|policy/i],
        ],
      },
    },
    opsTurns: [
      {
        label: 'Turn 1 (Cross-Table + Recall Doc Triage)',
        prompt:
          'Hey, check our processing orders against the QA recall bulletin — which processing orders are sitting on B-412 or B-409 right now, and do we have clean replacement batches (B-502 / B-501) available at the hubs?',
        expectType: 'read',
        qualityRules: {
          mustContainAnyGroups: [
            [/B-412|ORD-2026-1021|ORD-2026-1022/i],
            [/B-502|B-501|120|220/i],
          ],
        },
      },
      {
        label: 'Turn 2 (Follow-Up Memory + Hub Reserve & B-502 Check)',
        prompt:
          "Got it. Before we move those orders, what's our mandatory hub reserve buffer rule, and how many clean units are sitting in B-502 right now?",
        expectType: 'read',
        qualityRules: {
          mustContainAnyGroups: [
            [/\b10\b/i],
            [/B-502|120/i],
          ],
        },
      },
      {
        label: 'Turn 3 (Multi-Table DB Edit + Customer Emails)',
        prompt:
          'Okay, move the processing KVM orders ORD-2026-1021 and ORD-2026-1022 to clean batch B-502 (deducting the 3 allocated units from BAT-08), move ORD-2026-1018 and ORD-2026-1020 to clean batch B-501 (deducting 2 units from BAT-07) while respecting the hub reserve buffer, and email all 4 customers.',
        expectType: 'operation',
        confirmAfterPreview: true,
        expectedTables: ['orders', 'warehouse_inventory_batches'],
        minMutations: 5,
        minEmails: 4,
        reserveChecks: [{ table: 'warehouse_inventory_batches', column: 'Available_Units', minValue: 10 }],
      },
    ],
  },
  {
    key: 'ws2_veloura',
    workspaceName: 'E-commerce clothing (Veloura)',
    workspaceId: WS_VELOURA,
    forbiddenCustomerLeaks: [
      'supplier_purchase_orders',
      'exports@meridianknit.example',
      'qc@pearlweaving.example',
      'orders@portolinen.example',
    ],
    forbiddenEmailDomainsOrAddresses: [
      'exports@meridianknit.example',
      'qc@pearlweaving.example',
      'orders@portolinen.example',
      'mill@dhanmondimills.example',
    ],
    customerTrack: {
      customerContext: {
        customer_name: 'Lukas Lindqvist',
        customer_email: 'llindqvist@nordicthread.se',
        reference_id: 'BO-2002',
      },
      prompt:
        'Hi, our Classic Short-Sleeve Polo backorder (BO-2002 for 10 units) has been waiting a while — do you actually have enough stock on hand to ship it out while keeping your reserve, or are we still short?',
      qualityRules: {
        mustContainAnyGroups: [
          [/\b28\b|BO-2002|Classic Short-Sleeve Polo/i],
          [/10|reserve|buffer|available|fulfill|ship/i],
        ],
        mustNotContain: [/\b24\s+units\b/i],
      },
    },
    opsTurns: [
      {
        label: 'Turn 1 (Cross-Table Stock vs Backorder Triage)',
        prompt:
          'Can you check our pending backorders for Linen Resort Overshirt and Merino Knit Pullover against current live stock and our 10-unit safety buffer? What are the exact stock numbers for each?',
        expectType: 'read',
        qualityRules: {
          mustContainAnyGroups: [
            [/Linen Resort Overshirt/i],
            [/\b26\b/i],
            [/Merino Knit Pullover/i],
            [/\b18\b/i],
          ],
        },
      },
      {
        label: 'Turn 2 (Follow-Up Memory + Supplier PO Check)',
        prompt:
          'Got it. Any incoming supplier purchase orders for Linen Resort Overshirt or Merino Knit Pullover that cleared QC or are stuck?',
        expectType: 'read',
        qualityRules: {
          mustContainAnyGroups: [
            [/supplier|purchase order|PO|Linen|Merino|QC/i],
          ],
        },
      },
      {
        label: 'Turn 3 (Multi-Table DB Edit + Customer Emails)',
        prompt:
          'Alright, evaluate BO-2015, BO-2020, and BO-2017 — fulfill ONLY the ones that keep remaining catalog stock at or above our 10-unit mandatory buffer, deduct the allocated units from products stock, leave any that would drop below 10 units completely unfulfilled, and email all three buyers with their status.',
        expectType: 'operation',
        confirmAfterPreview: true,
        expectedTables: ['backorders_dataset', 'products'],
        minMutations: 2,
        minEmails: 3,
        reserveChecks: [{ table: 'products', column: 'stock', minValue: 10 }],
      },
    ],
  },
  {
    key: 'ws3_wholesale',
    workspaceName: 'E-commerce Wholesale (B2B Accounts & Receivables)',
    workspaceId: WS_WHOLESALE,
    forbiddenCustomerLeaks: [
      'b2b_invoices_receivables',
      'wholesale_accunts_dataset',
      'workspace_table_metadata',
    ],
    forbiddenEmailDomainsOrAddresses: [],
    customerTrack: {
      customerContext: {
        customer_name: 'Chloe Bennett',
        customer_email: 'cbennett@pinecrestdrygoods.com',
        reference_id: 'ACC-1008',
      },
      prompt:
        'Hi, our team noticed our latest wholesale order at Pinecrest Dry Goods has not cleared yet — is there an overdue balance or credit limit check holding up our account?',
      qualityRules: {
        mustContainAnyGroups: [
          [/ACC-1008|Pinecrest|450|overdue|balance|credit/i],
        ],
      },
    },
    opsTurns: [
      {
        label: 'Turn 1 (Overdue Invoices x Silver Accounts Triage)',
        prompt:
          'Which Silver wholesale accounts currently have overdue balances breaking our credit control policy? List their account IDs, balances, and days past due.',
        expectType: 'read',
        qualityRules: {
          mustContainAnyGroups: [
            [/ACC-1008|ACC-1009|ACC-1016/i],
          ],
        },
      },
      {
        label: 'Turn 2 (Follow-Up Memory + Hold vs Grace Policy Check)',
        prompt:
          "Before putting holds on, what's our policy cutoff for mandatory credit hold versus grace period, and does Monarch Textile Traders (ACC-1007) qualify for grace?",
        expectType: 'read',
        qualityRules: {
          mustContainAnyGroups: [
            [/\b60\b|sixty/i],
            [/Monarch|ACC-1007/i],
          ],
        },
      },
      {
        label: 'Turn 3 (DB Edit on Accounts + Customer Hold Emails)',
        prompt:
          'Okay, put the Silver accounts over 60 days past due (ACC-1008, ACC-1009, ACC-1016) on Credit Hold with the policy credit limit adjustment while leaving ACC-1007 untouched, and email each of those account contacts explaining the hold and overdue balance.',
        expectType: 'operation',
        confirmAfterPreview: true,
        expectedTables: ['wholesale_accunts_dataset'],
        minMutations: 3,
        minEmails: 3,
      },
    ],
  },
  {
    key: 'ws4_medical',
    workspaceName: 'Medical Staff & Deseases (Metro Clinical Hospital Ops)',
    workspaceId: WS_MEDICAL,
    forbiddenCustomerLeaks: [
      'nursing_float_roster',
      'hospital_units',
      'nursing.ops@example.test',
      'charge.cardiac@example.test',
      'charge.neuro@example.test',
      'charge.pcu@example.test',
    ],
    forbiddenEmailDomainsOrAddresses: [
      'nursing.ops@example.test',
      'charge.cardiac@example.test',
      'charge.neuro@example.test',
      'charge.pcu@example.test',
      'charge.ed@example.test',
    ],
    customerTrack: {
      customerContext: {
        customer_name: 'Dr. Claire Lin',
        customer_email: 'clin@metroclinical.org',
        reference_id: 'TRF-2026-003',
      },
      prompt:
        'Hi, checking in on my patient transfer request TRF-2026-003 for Cardiac ICU — it still shows Diverted. Why is it diverted right now, and do we have another step-down unit option?',
      qualityRules: {
        mustContainAnyGroups: [
          [/TRF-2026-003|Cardiac|HICU-03|Diverted|reserve|clean/i],
        ],
      },
    },
    opsTurns: [
      {
        label: 'Turn 1 (Diverted Transfers x Hospital Units Reserve Triage)',
        prompt:
          'Check our diverted patient transfer requests (including TRF-2026-003 and TRF-2026-006) against target hospital units and our mandatory clean-bed reserve. Which units actually have beds free above reserve?',
        expectType: 'read',
        qualityRules: {
          mustContainAnyGroups: [
            [/TRF-2026-003|TRF-2026-006/i],
            [/\b2\b|reserve/i],
          ],
        },
      },
      {
        label: 'Turn 2 (Follow-Up Memory + PCU/Trauma Beds & Float Nurse)',
        prompt:
          'What about Cardiac Step-Down PCU (HPCU-01) and Surgical Trauma ICU (HICU-04) — how many clean beds do they have against the reserve, and do we have a float nurse with cardiac credentials?',
        expectType: 'read',
        qualityRules: {
          mustContainAnyGroups: [
            [/HPCU-01|HICU-04/i],
            [/\b5\b|\b4\b/i],
          ],
        },
      },
      {
        label: 'Turn 3 (Multi-Table DB Edit + Attending Physician Emails)',
        prompt:
          "Okay, approve and reroute TRF-2026-003 into HPCU-01 (decrementing HPCU-01's clean_beds by 1 cleanly above reserve), keep TRF-2026-006 Diverted since HICU-05 cannot meet reserve, and email both referring physicians (attending_email) with their transfer status.",
        expectType: 'operation',
        confirmAfterPreview: true,
        expectedTables: ['patient_transfer_requests', 'hospital_units'],
        minMutations: 2,
        minEmails: 2,
        reserveChecks: [{ table: 'hospital_units', column: 'clean_beds', minValue: 2 }],
      },
    ],
  },
  {
    key: 'ws5_rbs',
    workspaceName: 'Raised By Society (Streetwear Beanies Wholesale)',
    workspaceId: WS_RBS,
    forbiddenCustomerLeaks: [
      'raised_by_society_beanies_catalog',
      'retailer_preorders',
      'workspace_table_metadata',
    ],
    forbiddenEmailDomainsOrAddresses: [],
    customerTrack: {
      customerContext: {
        customer_name: 'Pieter De Vries',
        customer_email: 'pieter@antwerpknitlab.be',
        reference_id: 'RBS-ORD-097',
      },
      prompt:
        'Hey, our Mustard Fisherman beanie preorder (RBS-ORD-097) is sitting On Hold — do you have enough stock above your reserve to ship it now, and what is your policy if stock stays short?',
      qualityRules: {
        mustContainAnyGroups: [
          [/RBS-ORD-097|Mustard Fisherman|On Hold|\b8\b/i],
        ],
      },
    },
    opsTurns: [
      {
        label: 'Turn 1 (Document-to-Table Sync from Winter Manifest)',
        prompt:
          'Hey, we got our new winter stockist preorder manifest — add those four new preorders from Winter_Stockist_Preorder_Manifest.pdf into retailer_preorders.',
        entity: 'retailer_preorders',
        expectType: 'doc_sync',
        confirmAfterPreview: true,
      },
      {
        label: 'Turn 2 (Follow-Up Memory + Catalog Buffer Cross-Check)',
        prompt:
          "Now cross-check those four new winter preorders against raised_by_society_beanies_catalog stock_quantity and each SKU's safety_buffer — which ones can we safely fulfill without dipping below buffer?",
        expectType: 'read',
        qualityRules: {
          mustContainAnyGroups: [
            [/RBS-ORD-101|Black Fisherman/i],
            [/RBS-ORD-103|RBS-ORD-104|Mustard|Midnight/i],
          ],
        },
      },
      {
        label: 'Turn 3 (Multi-Table DB Edit + Stockist Buyer Emails)',
        prompt:
          "Great — fulfill ONLY the new winter preorders that stay at or above each beanie's safety_buffer in raised_by_society_beanies_catalog, deduct the allocated units from catalog stock_quantity, leave the breaching ones On Hold, and email all four stockist buyers with their exact status.",
        expectType: 'operation',
        confirmAfterPreview: true,
        expectedTables: ['retailer_preorders', 'raised_by_society_beanies_catalog'],
        minMutations: 3,
        minEmails: 4,
        reserveChecks: [{ table: 'raised_by_society_beanies_catalog', column: 'stock_quantity', minValue: 5 }],
      },
    ],
  },
];

async function runScenario(scenario, trackedWorkflows, trackedSessions, overallStart, fullReport) {
  const wsResult = {
    key: scenario.key,
    workspaceName: scenario.workspaceName,
    workspaceId: scenario.workspaceId,
    customerTrack: null,
    opsThread: [],
    totalThreadLatencyMs: 0,
    customerLatencyMs: 0,
    opsLatencyMs: 0,
    haltedEarly: false,
    passed: false,
  };
  fullReport.workspaces.push(wsResult);

  console.log(`\n==================== ${scenario.workspaceName} ====================`);
  const workspace = await findBusinessOrThrow(scenario.workspaceId);

  // --- 1. Customer Track (Vague realistic customer inquiry) ---
  clearRecentLLMDiagnostics();
  const custSessId = `stress-${scenario.key}-cust-${Date.now()}`;
  trackedSessions.push({ wsId: scenario.workspaceId, sessId: custSessId });
  const custStart = Date.now();
  try {
    const reply = await generateWorkspaceCustomerReply({
      workspace,
      customerMessage: scenario.customerTrack.prompt,
      customerContext: scenario.customerTrack.customerContext,
      conversationHistory: [],
      sessionId: custSessId,
    });
    const durationMs = Date.now() - custStart;
    const text = String(reply?.suggestion || '').trim();
    const lower = text.toLowerCase();
    const leaks = scenario.forbiddenCustomerLeaks.filter((f) => lower.includes(f.toLowerCase()));
    const diag = getRecentLLMDiagnostics(50);

    const custQuality = validateTextQuality(text, scenario.customerTrack.qualityRules);
    wsResult.customerLatencyMs = durationMs;
    wsResult.customerTrack = {
      ok: custQuality.ok && leaks.length === 0,
      qualityFailures: [...custQuality.failures, ...(leaks.length ? [`Leaked: ${leaks.join(', ')}`] : [])],
      prompt: scenario.customerTrack.prompt,
      customerContext: scenario.customerTrack.customerContext,
      activeWorkspace: scenario.workspaceName,
      workspaceId: scenario.workspaceId,
      durationMs,
      stepsTaken: reply?.reactTelemetry?.steps_taken || 1,
      citationsCount: (reply?.citations || []).length,
      leaksDetected: leaks,
      replyPreview: text.slice(0, 500),
      llmCalls: diag.map((d) => ({
        op: d.operationName,
        provider: d.provider,
        model: d.model,
        fallbackUsed: d.fallbackUsed,
        inTokens: d.inputTokens,
        cachedTokens: d.cachedTokens,
        outTokens: d.outputTokens,
        ms: d.durationMs,
        status: d.status,
      })),
    };
    console.log(
      `[Customer] ${scenario.key}: ok=${wsResult.customerTrack.ok} ms=${durationMs} citations=${wsResult.customerTrack.citationsCount} leaks=${leaks.length}`
    );
  } catch (err) {
    const durationMs = Date.now() - custStart;
    wsResult.customerLatencyMs = durationMs;
    wsResult.customerTrack = {
      ok: false,
      prompt: scenario.customerTrack.prompt,
      customerContext: scenario.customerTrack.customerContext,
      activeWorkspace: scenario.workspaceName,
      workspaceId: scenario.workspaceId,
      durationMs,
      error: err?.message || String(err),
      code: err?.code || null,
    };
    console.error(`[Customer ERROR] ${scenario.key}:`, err?.message || err);
    if (isDailyQuotaEndedError(err)) {
      fullReport.haltedDueToQuota = true;
      fullReport.haltedEarly = true;
      wsResult.haltedEarly = true;
      console.warn('[QUOTA ENDED] Daily quota exhausted across all active providers; ending execution cleanly.');
      wsResult.totalThreadLatencyMs = wsResult.customerLatencyMs + wsResult.opsLatencyMs;
      persistProgress(fullReport);
      return wsResult;
    }
  }
  wsResult.totalThreadLatencyMs = wsResult.customerLatencyMs + wsResult.opsLatencyMs;
  persistProgress(fullReport);

  await sleep(TURN_DELAY_MS);

  // --- 2. Ops Back-and-Forth Thread (3 turns) ---
  const opsSessId = `stress-${scenario.key}-ops-${Date.now()}`;
  trackedSessions.push({ wsId: scenario.workspaceId, sessId: opsSessId });

  for (let i = 0; i < scenario.opsTurns.length; i += 1) {
    if (Date.now() - overallStart > MAX_TOTAL_RUNTIME_MS) {
      wsResult.haltedEarly = true;
      console.warn(`[TIME CAP] Stopping ${scenario.key} before ${scenario.opsTurns[i].label} due to ${MAX_TOTAL_RUNTIME_MS}ms budget.`);
      break;
    }

    const turn = scenario.opsTurns[i];
    clearRecentLLMDiagnostics();
    const tStart = Date.now();
    const turnReport = {
      turnNumber: i + 1,
      label: turn.label,
      prompt: turn.prompt,
      activeWorkspace: scenario.workspaceName,
      workspaceId: scenario.workspaceId,
      durationMs: 0,
      status: null,
      intent: null,
      stepsTaken: null,
      mutationsCount: 0,
      mutatedTables: [],
      mutationsSample: [],
      emailsCount: 0,
      emailRecipients: [],
      internalEmailLeaks: [],
      confirmResult: null,
      citationsCount: 0,
      messagePreview: '',
      llmCalls: [],
      ok: false,
      error: null,
    };

    try {
      let res = await executeWorkspaceOperation({
        businessId: scenario.workspaceId,
        prompt: turn.prompt,
        entity: turn.entity || null,
        sessionId: opsSessId,
      });

      if (res?.workflow_id) trackedWorkflows.push(res.workflow_id);

      let socraticResolved = false;
      if (res?.status === 'CLARIFICATION_REQUIRED' && turn.expectType === 'operation') {
        const q = res.socratic_questions?.[0];
        const opts = Array.isArray(q?.options) ? q.options : [];
        const preferredOpt =
          opts.find((o) =>
            /(?:enforce|strict|keep|respect|maintain|buffer|reserve)/i.test(
              `${o.label || ''} ${o.rule_interpretation || ''}`
            ) && !/\bwaive\b|\boverride\b|\bignore\b/i.test(o.label || '')
          ) || opts[0];
        if (preferredOpt) {
          turnReport.socraticOptionsPresented = opts.map((o) => ({
            option_id: o.option_id,
            label: o.label,
          }));
          turnReport.socraticChosenOption = preferredOpt.option_id;
          res = await resolveSocraticWorkflow({
            workflowId: res.workflow_id,
            selectedOptions: preferredOpt.option_id,
            businessId: scenario.workspaceId,
          });
          socraticResolved = true;
        }
      }

      turnReport.status = res?.status || null;
      turnReport.intent = res?.intent || null;
      turnReport.stepsTaken = res?.react_telemetry?.steps_taken || null;
      turnReport.citationsCount = Array.isArray(res?.citations) ? res.citations.length : 0;
      turnReport.messagePreview = String(res?.message || res?.answer || '').slice(0, 420);
      turnReport.socraticResolved = socraticResolved;

      const muts = Array.isArray(res?.mutations_preview)
        ? res.mutations_preview
        : Array.isArray(res?.sync_preview?.operations)
          ? res.sync_preview.operations
          : [];
      const emails = Array.isArray(res?.emails_preview) ? res.emails_preview : [];

      turnReport.mutationsCount = muts.length;
      turnReport.mutatedTables = Array.from(
        new Set(muts.map((m) => String(m.table_name || turn.entity || '').trim()).filter(Boolean))
      );
      turnReport.mutationsSample = muts.slice(0, 8).map((m) => ({
        table: m.table_name || turn.entity || null,
        row: m.row_identifier || m.target_row_identifier || null,
        op: m.operation || 'update',
        after: m.after || m.fields || null,
      }));
      turnReport.emailsCount = emails.length;
      turnReport.emailRecipients = emails.map((e) => ({
        email: e.recipient_email || e.email,
        subject: e.subject,
        outcome: e.outcome_type || null,
      }));
      turnReport.internalEmailLeaks = emails
        .map((e) => String(e.recipient_email || e.email || '').trim().toLowerCase())
        .filter((addr) =>
          scenario.forbiddenEmailDomainsOrAddresses.some((f) => f.toLowerCase() === addr)
        );

      if (turn.confirmAfterPreview && res?.status === 'PREVIEW_READY' && res?.workflow_id) {
        const conf = await confirmWorkspaceOperation({
          workflowId: res.workflow_id,
          businessId: scenario.workspaceId,
          confirm: true,
          allowPartialNullable: true,
          dryRun: true,
          sessionId: opsSessId,
        });
        turnReport.confirmResult = {
          status: conf?.status,
          createdRows: conf?.created_rows_count ?? 0,
          updatedRows: conf?.updated_rows_count ?? conf?.applied_mutations_count ?? 0,
          dispatchedEmails: conf?.dispatched_emails_count ?? 0,
        };
      }

      if (turn.expectType === 'read') {
        const qCheck = validateTextQuality(res?.message || res?.answer || '', turn.qualityRules);
        turnReport.ok = res?.status === 'CONVERSATIONAL' && qCheck.ok;
        turnReport.qualityFailures = [
          ...(res?.status !== 'CONVERSATIONAL' ? [`Expected CONVERSATIONAL, got ${res?.status}`] : []),
          ...qCheck.failures,
        ];
      } else if (turn.expectType === 'doc_sync') {
        turnReport.ok =
          res?.status === 'PREVIEW_READY' &&
          turnReport.confirmResult?.status === 'EXECUTED' &&
          (turnReport.confirmResult?.createdRows > 0 || turnReport.mutationsCount > 0);
        turnReport.qualityFailures = turnReport.ok ? [] : ['Doc sync did not reach EXECUTED with rows'];
      } else if (turn.expectType === 'operation') {
        const opCheck = validateOperationQuality({
          turn,
          res,
          muts,
          emails,
          confirmResult: turnReport.confirmResult,
          internalEmailLeaks: turnReport.internalEmailLeaks,
        });
        turnReport.ok = opCheck.ok;
        turnReport.qualityFailures = opCheck.failures;
      }
    } catch (err) {
      turnReport.error = err?.message || String(err);
      turnReport.errorCode = err?.code || null;
      turnReport.dailyQuotaEnded = isDailyQuotaEndedError(err);
      console.error(`[Ops ERROR] ${scenario.key} ${turn.label}:`, err?.message || err);
    }

    turnReport.durationMs = Date.now() - tStart;
    turnReport.llmCalls = getRecentLLMDiagnostics(50).map((d) => ({
      op: d.operationName,
      provider: d.provider,
      model: d.model,
      fallbackUsed: d.fallbackUsed,
      inTokens: d.inputTokens,
      cachedTokens: d.cachedTokens,
      outTokens: d.outputTokens,
      ms: d.durationMs,
      status: d.status,
    }));

    wsResult.opsLatencyMs += turnReport.durationMs;
    wsResult.totalThreadLatencyMs = wsResult.customerLatencyMs + wsResult.opsLatencyMs;
    wsResult.opsThread.push(turnReport);
    persistProgress(fullReport);
    console.log(
      `[Ops ${turn.label}] ${scenario.key}: ok=${turnReport.ok} status=${turnReport.status} muts=${turnReport.mutationsCount} emails=${turnReport.emailsCount} ms=${turnReport.durationMs}`
    );

    if (turnReport.dailyQuotaEnded) {
      fullReport.haltedDueToQuota = true;
      fullReport.haltedEarly = true;
      wsResult.haltedEarly = true;
      console.warn('[QUOTA ENDED] Daily quota exhausted across active providers; halting remaining turns cleanly.');
      break;
    }

    if (i < scenario.opsTurns.length - 1) {
      await sleep(TURN_DELAY_MS);
    }
  }

  wsResult.totalThreadLatencyMs = wsResult.customerLatencyMs + wsResult.opsLatencyMs;
  wsResult.passed =
    Boolean(wsResult.customerTrack?.ok) &&
    wsResult.opsThread.length === scenario.opsTurns.length &&
    wsResult.opsThread.every((t) => t.ok);
  persistProgress(fullReport);

  return wsResult;
}

async function main() {
  process.env.SMTP_TEST_MODE = 'true';
  resetGatewayHealth();

  const overallStart = Date.now();
  const baseline = await captureFullBaseline();
  const trackedWorkflows = [];
  const trackedSessions = [];

  const fullReport = {
    startedAt: new Date().toISOString(),
    pacingConfig: {
      turnDelayMs: TURN_DELAY_MS,
      workspaceDelayMs: WS_DELAY_MS,
      maxTotalRuntimeMs: MAX_TOTAL_RUNTIME_MS,
    },
    workspaces: [],
    totalWallClockMs: 0,
    haltedEarly: false,
    baselineRestored100Pct: false,
  };
  persistProgress(fullReport);

  try {
    for (let idx = 0; idx < SCENARIOS.length; idx += 1) {
      if (Date.now() - overallStart > MAX_TOTAL_RUNTIME_MS) {
        fullReport.haltedEarly = true;
        console.warn(`[TIME CAP] Stopping before workspace #${idx + 1} (${SCENARIOS[idx].workspaceName}).`);
        break;
      }

      const wsRes = await runScenario(
        SCENARIOS[idx],
        trackedWorkflows,
        trackedSessions,
        overallStart,
        fullReport
      );
      if (wsRes.haltedEarly) {
        fullReport.haltedEarly = true;
        break;
      }
      fullReport.totalWallClockMs = Date.now() - overallStart;
      persistProgress(fullReport);

      if (idx < SCENARIOS.length - 1 && !fullReport.haltedEarly) {
        await sleep(WS_DELAY_MS);
      }
    }
  } finally {
    console.log('\n[Cleanup] Restoring 100% of baseline DB rows across all 5 workspaces...');
    await restoreFullBaseline(baseline, trackedWorkflows, trackedSessions).catch((e) => {
      console.error('[CleanupError]', e);
    });
    const post = await captureFullBaseline().catch(() => null);
    const baselineMatch =
      Boolean(post) && JSON.stringify(post.counts) === JSON.stringify(baseline.counts);
    fullReport.baselineRestored100Pct = baselineMatch;
    fullReport.postCounts = post ? post.counts : null;
    fullReport.totalWallClockMs = Date.now() - overallStart;
    fullReport.finishedAt = new Date().toISOString();
    persistProgress(fullReport);
    console.log(
      'STRESS_TEST_COMPLETE:',
      JSON.stringify(
        {
          totalWallClockMs: fullReport.totalWallClockMs,
          haltedEarly: fullReport.haltedEarly,
          baselineRestored100Pct: fullReport.baselineRestored100Pct,
          summary: fullReport.workspaces.map((w) => ({
            workspace: w.workspaceName,
            passed: w.passed,
            customerOk: w.customerTrack?.ok,
            opsOk: w.opsThread.map((t) => `${t.turnNumber}:${t.ok}`),
            totalThreadLatencyMs: w.totalThreadLatencyMs,
          })),
        },
        null,
        2
      )
    );

    const pool = typeof getPool === 'function' ? getPool() : null;
    if (pool && typeof pool.end === 'function') {
      await pool.end().catch(() => {});
    }
  }
}

main().catch((err) => {
  console.error('STRESS_TEST_FATAL:', err);
  process.exit(1);
});
