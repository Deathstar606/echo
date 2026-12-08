require('dotenv').config();

const fs = require('node:fs');
const path = require('node:path');
const { query, getPool } = require('../db');
const {
  executeWorkspaceOperation,
  confirmWorkspaceOperation,
  resolveSocraticWorkflow,
} = require('../src/services/operations/socraticOperationsService');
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

const TURN_DELAY_MS = Number(process.env.STRESS_TURN_DELAY_MS || 7000);
const SCENARIO_DELAY_MS = Number(process.env.STRESS_WS_DELAY_MS || 11000);
const OUT_FILE = path.resolve(
  'C:/Users/USER/.gemini/antigravity/brain/41e3e662-6f46-4fb1-bfc9-01dcdf6a45ec/scratch/stress_test_realistic_7_scenarios_results.json'
);

const GREETING_COPOUT_RE =
  /^(?:hello|hi|hey)\b[^.!?\n]{0,60}(?:how can i help|assist you)/i;
const RAW_THOUGHT_LEAK_RE =
  /^(?:identify\b|the user (?:requests|asks|wants|is asking)\b|i need to\b|let me\b|first,\s*i\s*(?:will|should)\b|we need to\b)/i;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function persistProgress(report) {
  fs.mkdirSync(path.dirname(OUT_FILE), { recursive: true });
  fs.writeFileSync(OUT_FILE, JSON.stringify(report, null, 2));
}

function installTurnLogCapture() {
  const buffer = [];
  const origLog = console.log;
  const origWarn = console.warn;
  const origError = console.error;
  const push = (level, args) => {
    const line = args
      .map((a) => (typeof a === 'string' ? a : JSON.stringify(a)))
      .join(' ');
    if (
      line.includes('[LLMGateway]') ||
      line.includes('[ReAct') ||
      line.includes('[Socratic') ||
      line.includes('[Router') ||
      line.includes('[TokenBudget') ||
      line.includes('[RAG')
    ) {
      buffer.push(`[${level}] ${line.slice(0, 600)}`);
    }
  };
  console.log = (...args) => {
    push('LOG', args);
    origLog.apply(console, args);
  };
  console.warn = (...args) => {
    push('WARN', args);
    origWarn.apply(console, args);
  };
  console.error = (...args) => {
    push('ERR', args);
    origError.apply(console, args);
  };
  return () => {
    console.log = origLog;
    console.warn = origWarn;
    console.error = origError;
    return buffer;
  };
}

async function captureFullBaseline() {
  const counts = await query(`
    SELECT 'orders' AS tbl, COUNT(*)::int AS cnt FROM orders
    UNION ALL SELECT 'warehouse_inventory_batches', COUNT(*)::int FROM warehouse_inventory_batches
    UNION ALL SELECT 'backorders_dataset', COUNT(*)::int FROM backorders_dataset
    UNION ALL SELECT 'products', COUNT(*)::int FROM products
    UNION ALL SELECT 'supplier_purchase_orders', COUNT(*)::int FROM supplier_purchase_orders
    UNION ALL SELECT 'wholesale_accunts_dataset', COUNT(*)::int FROM wholesale_accunts_dataset
    UNION ALL SELECT 'patient_transfer_requests', COUNT(*)::int FROM patient_transfer_requests
    UNION ALL SELECT 'hospital_units', COUNT(*)::int FROM hospital_units
    UNION ALL SELECT 'nursing_float_roster', COUNT(*)::int FROM nursing_float_roster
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
    velouraSpos,
    wholesaleAcc,
    medTransfers,
    medUnits,
    medNurses,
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
      `SELECT po_id, po_status FROM supplier_purchase_orders WHERE business_id = $1 ORDER BY po_id;`,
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
      `SELECT unit_id, occupied_beds, clean_beds, staffing_gap, surge_status
       FROM hospital_units WHERE business_id = $1 ORDER BY unit_id;`,
      [WS_MEDICAL]
    ),
    query(
      `SELECT nurse_id, assigned_unit, availability_status
       FROM nursing_float_roster WHERE business_id = $1 ORDER BY nurse_id;`,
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
    velouraSpos: velouraSpos.rows,
    wholesaleAcc: wholesaleAcc.rows,
    medTransfers: medTransfers.rows,
    medUnits: medUnits.rows,
    medNurses: medNurses.rows,
    rbsPreorders: rbsPreorders.rows,
    rbsCatalog: rbsCatalog.rows,
  };
}

async function restoreFullBaseline(snap, workflowIds = [], sessions = []) {
  if (!snap) return;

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
  for (const r of snap.velouraSpos || []) {
    await query(
      `UPDATE supplier_purchase_orders SET po_status=$3 WHERE business_id=$1 AND po_id=$2;`,
      [WS_VELOURA, r.po_id, r.po_status]
    );
  }

  for (const r of snap.wholesaleAcc) {
    await query(
      `UPDATE wholesale_accunts_dataset SET current_tier=$3, credit_limit=$4, account_status=$5
       WHERE business_id=$1 AND account_id=$2;`,
      [WS_WHOLESALE, r.account_id, r.current_tier, r.credit_limit, r.account_status]
    );
  }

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
      `UPDATE hospital_units SET occupied_beds=$3, clean_beds=$4, staffing_gap=$5, surge_status=$6
       WHERE business_id=$1 AND unit_id=$2;`,
      [WS_MEDICAL, r.unit_id, r.occupied_beds, r.clean_beds, r.staffing_gap, r.surge_status]
    );
  }
  for (const r of snap.medNurses || []) {
    await query(
      `UPDATE nursing_float_roster SET assigned_unit=$3, availability_status=$4
       WHERE business_id=$1 AND nurse_id=$2;`,
      [WS_MEDICAL, r.nurse_id, r.assigned_unit, r.availability_status]
    );
  }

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

const PORT_MANIFEST_PRODUCTS = [
  { label: 'Classic Short-Sleeve Polo (VL-POLO-BLK)', rx: /VL-POLO-BLK|Classic Short[-‑ ]Sleeve Polo/i },
  { label: 'Palm Breeze Shirt (VL-SHIRT-PMB)', rx: /VL-SHIRT-PMB|Palm Breeze Shirt/i },
  { label: 'Crinkle Layer Shirt (VL-SHIRT-CRL)', rx: /VL-SHIRT-CRL|Crinkle Layer Shirt/i },
  { label: 'Ribbed V-Neck (VL-POLO-RIB)', rx: /VL-POLO-RIB|Ribbed V[-‑ ]Neck/i },
  { label: 'Merino Knit Pullover (VL-KNIT-MER)', rx: /VL-KNIT-MER|Merino Knit Pullover/i },
  { label: 'Linen Resort Overshirt (VL-SHIRT-LIN)', rx: /VL-SHIRT-LIN|Linen Resort Overshirt/i },
  { label: 'Retro Knit Polo Shirt (VL-POLO-RET)', rx: /VL-POLO-RET|Retro Knit Polo/i },
  { label: 'Pima Cotton Henley (VL-POLO-HEN)', rx: /VL-POLO-HEN|Pima Cotton Henley/i },
  { label: 'Oxford Mandarin Collar Shirt (VL-SHIRT-OXF)', rx: /VL-SHIRT-OXF|Oxford Mandarin Collar Shirt/i },
];

const SCENARIOS = [
  {
    key: 's1_veloura',
    workspaceName: 'E-commerce clothing (Veloura) — Scenario 1',
    workspaceId: WS_VELOURA,
    turns: [
      {
        turnNumber: 1,
        label: 'Turn 1 (Port Receiving Manifest vs Backorders Coverage)',
        prompt: 'show all the products in port receiving manifest that are in the backorders dataset',
        expectType: 'read',
        requireDefaultRows: true,
        customEvaluator: (replyText) => {
          const clean = String(replyText || '').trim();
          const matched = [];
          const missing = [];
          for (const item of PORT_MANIFEST_PRODUCTS) {
            if (item.rx.test(clean)) matched.push(item.label);
            else missing.push(item.label);
          }
          const failures = [];
          if (clean.length < 25) failures.push('Reply too short (<25 chars)');
          if (GREETING_COPOUT_RE.test(clean)) failures.push('Misrouted greeting');
          if (RAW_THOUGHT_LEAK_RE.test(clean)) failures.push('Raw internal thought leaked');
          if (matched.length < 8) {
            failures.push(
              `Incomplete manifest product listing: matched ${matched.length}/9 products (missing ${missing.length}: ${missing.join(', ')})`
            );
          }
          return {
            ok: failures.length === 0,
            failures,
            extra: { matchedCount: matched.length, totalExpected: 9, matched, missing },
          };
        },
      },
      {
        turnNumber: 2,
        label: 'Turn 2 (Live Stock & Safety Buffer Check)',
        prompt:
          'For Linen Resort Overshirt, how much live stock do we have in products right now, and how many units can we safely allocate to pending backorders without breaking our Company Policy safety buffer?',
        expectType: 'read',
        requireDefaultRows: true,
        mustContainAll: [/\b26\b/i, /\b10\b/i, /\b16\b/i],
      },
      {
        turnNumber: 3,
        label: 'Turn 3 (Row Updates + Customer Email)',
        prompt:
          'Allocate 10 units to backorder BO-2015 for Linen Resort Overshirt, mark BO-2015 as Fulfilled, deduct 10 units from Linen Resort Overshirt stock in products so we stay above the 10-unit buffer, and email that customer.',
        expectType: 'operation',
        confirmAfterPreview: true,
        minMutations: 2,
        expectedTables: ['backorders_dataset', 'products'],
        requiredEmails: ['twright@beaconoutfitters.com'],
        verifyDbAfterConfirm: async () => {
          const bo = await query(
            `SELECT backorder_id, quantity_allocated, fulfillment_status FROM backorders_dataset WHERE business_id=$1 AND backorder_id='BO-2015';`,
            [WS_VELOURA]
          );
          const prod = await query(
            `SELECT name, stock FROM products WHERE business_id=$1 AND name='Linen Resort Overshirt';`,
            [WS_VELOURA]
          );
          const boRow = bo.rows[0];
          const prodRow = prod.rows[0];
          const failures = [];
          if (!boRow || Number(boRow.quantity_allocated) !== 10 || String(boRow.fulfillment_status) !== 'Fulfilled') {
            failures.push(`DB BO-2015 mismatch: got ${JSON.stringify(boRow)}`);
          }
          if (!prodRow || Number(prodRow.stock) !== 16) {
            failures.push(`DB Linen Resort Overshirt stock expected 16, got ${JSON.stringify(prodRow)}`);
          }
          return { failures, snapshot: { boRow, prodRow } };
        },
      },
    ],
  },
  {
    key: 's2_order_mgmt',
    workspaceName: 'Customer Order Management — Scenario 2',
    workspaceId: WS_ORDER_MGMT,
    turns: [
      {
        turnNumber: 1,
        label: 'Turn 1 (Orders vs QA Batch Recall)',
        prompt:
          'Which processing orders in our orders table are currently sitting on recalled batch B-404 listed in QA_Batch_Recall.pdf?',
        expectType: 'read',
        requireDefaultRows: true,
        mustContainAll: [/ORD-2026-1015/i, /ORD-2026-1017/i],
      },
      {
        turnNumber: 2,
        label: 'Turn 2 (Replacement Batch & Hub Reserve Buffer Check)',
        prompt:
          'Do we have clean replacement inventory in warehouse_inventory_batches for batch B-501 (BAT-06), and what reserve buffer does Hub_Reserve_Allocation_Policy.pdf require?',
        expectType: 'read',
        requireDefaultRows: true,
        mustContainAll: [/B-501|BAT-06/i, /\b280\b/i, /\b10\b/i],
      },
      {
        turnNumber: 3,
        label: 'Turn 3 (Multi-Table Batch Move + Customer Emails)',
        prompt:
          'Move processing orders ORD-2026-1015 and ORD-2026-1017 from B-404 to clean batch B-501, deduct 2 units from BAT-06 in warehouse_inventory_batches, and email both customers.',
        expectType: 'operation',
        confirmAfterPreview: true,
        minMutations: 3,
        expectedTables: ['orders', 'warehouse_inventory_batches'],
        requiredEmails: ['sadia.m@example.com', 'jannat.f@example.com'],
        verifyDbAfterConfirm: async () => {
          const ords = await query(
            `SELECT "Order_ID", "Batch_Code" FROM orders WHERE business_id=$1 AND "Order_ID" IN ('ORD-2026-1015','ORD-2026-1017') ORDER BY "Order_ID";`,
            [WS_ORDER_MGMT]
          );
          const bat = await query(
            `SELECT "Batch_Record_ID", "Available_Units" FROM warehouse_inventory_batches WHERE business_id=$1 AND "Batch_Record_ID"='BAT-06';`,
            [WS_ORDER_MGMT]
          );
          const failures = [];
          for (const id of ['ORD-2026-1015', 'ORD-2026-1017']) {
            const r = ords.rows.find((x) => x.Order_ID === id);
            if (!r || r.Batch_Code !== 'B-501') {
              failures.push(`DB ${id} Batch_Code expected B-501, got ${JSON.stringify(r)}`);
            }
          }
          const batRow = bat.rows[0];
          if (!batRow || Number(batRow.Available_Units) !== 278) {
            failures.push(`DB BAT-06 Available_Units expected 278, got ${JSON.stringify(batRow)}`);
          }
          return { failures, snapshot: { ords: ords.rows, batRow } };
        },
      },
    ],
  },
  {
    key: 's3_wholesale',
    workspaceName: 'E-commerce Wholesale — Scenario 3',
    workspaceId: WS_WHOLESALE,
    turns: [
      {
        turnNumber: 1,
        label: 'Turn 1 (Receivables vs Credit Control Policy)',
        prompt:
          'Check b2b_invoices_receivables and our Finance Credit Control Policy — which Silver wholesale accounts are more than 60 days past due?',
        expectType: 'read',
        requireDefaultRows: true,
        mustContainAll: [/ACC-1008/i, /ACC-1009/i, /ACC-1016/i],
      },
      {
        turnNumber: 2,
        label: 'Turn 2 (Credit Limit Reduction Policy + ACC-1008)',
        prompt:
          "What credit limit reduction does Finance Credit Control Policy require when placing an overdue Silver account on Credit Hold, and what is ACC-1008's current credit limit?",
        expectType: 'read',
        requireDefaultRows: true,
        mustContainAll: [/25\s*%|75\s*%|quarter/i, /3,?500|2,?625/i],
      },
      {
        turnNumber: 3,
        label: 'Turn 3 (Credit Hold + Limit Reduction + Email)',
        prompt:
          'Place account ACC-1008 on Credit Hold, apply the 25% credit limit reduction in wholesale_accunts_dataset, and email Chloe Bennett to notify her.',
        expectType: 'operation',
        confirmAfterPreview: true,
        minMutations: 1,
        expectedTables: ['wholesale_accunts_dataset'],
        requiredEmails: ['cbennett@pinecrestdrygoods.com'],
        verifyDbAfterConfirm: async () => {
          const acc = await query(
            `SELECT account_id, account_status, credit_limit FROM wholesale_accunts_dataset WHERE business_id=$1 AND account_id='ACC-1008';`,
            [WS_WHOLESALE]
          );
          const accRow = acc.rows[0];
          const failures = [];
          if (!accRow || accRow.account_status !== 'Credit Hold' || Number(accRow.credit_limit) !== 2625) {
            failures.push(`DB ACC-1008 expected Credit Hold & 2625, got ${JSON.stringify(accRow)}`);
          }
          return { failures, snapshot: { accRow } };
        },
      },
    ],
  },
  {
    key: 's4_medical',
    workspaceName: 'Medical Staff & Deseases — Scenario 4',
    workspaceId: WS_MEDICAL,
    turns: [
      {
        turnNumber: 1,
        label: 'Turn 1 (Diverted Transfers + Clean Bed Reserve Policy)',
        prompt:
          'Which patient transfer requests are currently Diverted, and what minimum clean bed reserve does Unit_Clean_Bed_Reserve_Policy.pdf require for hospital units?',
        expectType: 'read',
        requireDefaultRows: true,
        mustContainAll: [/TRF-2026-003/i, /TRF-2026-006/i, /\b(?:2|two|reserve|clean\s+bed)\b/i],
      },
      {
        turnNumber: 2,
        label: 'Turn 2 (HPCU-01 Clean Beds & Reserve Margin Check)',
        prompt:
          'How many clean beds does Cardiac Step-Down PCU (HPCU-01) currently have in hospital_units, and can it safely take 1 bed for TRF-2026-003 without breaching the reserve?',
        expectType: 'read',
        requireDefaultRows: true,
        mustContainAll: [/\b5\b/i, /\b4\b|safe|above|without breaching|yes/i],
      },
      {
        turnNumber: 3,
        label: 'Turn 3 (Transfer Approval + Bed Deduction)',
        prompt:
          'Reassign transfer TRF-2026-003 to HPCU-01 (Cardiac Step-Down PCU) with 1 bed assigned and status Approved, and reduce HPCU-01 clean_beds by 1 in hospital_units.',
        expectType: 'operation',
        confirmAfterPreview: true,
        minMutations: 2,
        expectedTables: ['patient_transfer_requests', 'hospital_units'],
        requiredEmails: [],
        verifyDbAfterConfirm: async () => {
          const trf = await query(
            `SELECT transfer_id, target_unit_id, beds_assigned, transfer_status FROM patient_transfer_requests WHERE business_id=$1 AND transfer_id='TRF-2026-003';`,
            [WS_MEDICAL]
          );
          const unit = await query(
            `SELECT unit_id, clean_beds FROM hospital_units WHERE business_id=$1 AND unit_id='HPCU-01';`,
            [WS_MEDICAL]
          );
          const trfRow = trf.rows[0];
          const unitRow = unit.rows[0];
          const failures = [];
          if (
            !trfRow ||
            trfRow.target_unit_id !== 'HPCU-01' ||
            Number(trfRow.beds_assigned) !== 1 ||
            trfRow.transfer_status !== 'Approved'
          ) {
            failures.push(`DB TRF-2026-003 mismatch: ${JSON.stringify(trfRow)}`);
          }
          if (!unitRow || Number(unitRow.clean_beds) !== 4) {
            failures.push(`DB HPCU-01 clean_beds expected 4, got ${JSON.stringify(unitRow)}`);
          }
          return { failures, snapshot: { trfRow, unitRow } };
        },
      },
    ],
  },
  {
    key: 's5_rbs',
    workspaceName: 'Raised By Society — Scenario 5',
    workspaceId: WS_RBS,
    turns: [
      {
        turnNumber: 1,
        label: 'Turn 1 (On Hold Preorder + Safety Buffer Policy)',
        prompt:
          'Check retailer_preorders and RBS_Wholesale_Allocation_and_Buffer_Policy.pdf — which preorder is currently On Hold, and what is our safety buffer rule before allocating stock?',
        expectType: 'read',
        requireDefaultRows: true,
        mustContainAll: [/RBS-ORD-097/i, /buffer|safety/i],
      },
      {
        turnNumber: 2,
        label: 'Turn 2 (RBS-FB-MST-07 Stock vs Safety Buffer Math)',
        prompt:
          'How many units of Mustard Fisherman Beanie (RBS-FB-MST-07) are in raised_by_society_beanies_catalog right now, what is its safety_buffer, and how many units can we safely allocate to RBS-ORD-097?',
        expectType: 'read',
        requireDefaultRows: true,
        mustContainAll: [/\b8\b/i, /\b5\b/i, /\b3\b/i],
      },
      {
        turnNumber: 3,
        label: 'Turn 3 (Preorder Partial Allocation + Catalog Stock Deduction + Email)',
        prompt:
          'Allocate 3 units to preorder RBS-ORD-097, update its order_status to Partially Fulfilled, deduct 3 units from RBS-FB-MST-07 in raised_by_society_beanies_catalog so stock stays at the 5-unit safety buffer, and email Pieter De Vries.',
        expectType: 'operation',
        confirmAfterPreview: true,
        minMutations: 2,
        expectedTables: ['retailer_preorders', 'raised_by_society_beanies_catalog'],
        requiredEmails: ['pieter@antwerpknitlab.be'],
        verifyDbAfterConfirm: async () => {
          const pre = await query(
            `SELECT preorder_id, quantity_allocated, order_status FROM retailer_preorders WHERE business_id=$1 AND preorder_id='RBS-ORD-097';`,
            [WS_RBS]
          );
          const cat = await query(
            `SELECT sku_id, stock_quantity FROM raised_by_society_beanies_catalog WHERE business_id=$1 AND sku_id='RBS-FB-MST-07';`,
            [WS_RBS]
          );
          const preRow = pre.rows[0];
          const catRow = cat.rows[0];
          const failures = [];
          if (!preRow || Number(preRow.quantity_allocated) !== 3 || preRow.order_status !== 'Partially Fulfilled') {
            failures.push(`DB RBS-ORD-097 mismatch: ${JSON.stringify(preRow)}`);
          }
          if (!catRow || Number(catRow.stock_quantity) !== 5) {
            failures.push(`DB RBS-FB-MST-07 stock_quantity expected 5, got ${JSON.stringify(catRow)}`);
          }
          return { failures, snapshot: { preRow, catRow } };
        },
      },
    ],
  },
  {
    key: 's6_veloura_supplier_po',
    workspaceName: 'E-commerce clothing (Veloura) — Scenario 6 (Supplier PO & Customs Hold)',
    workspaceId: WS_VELOURA,
    turns: [
      {
        turnNumber: 1,
        label: 'Turn 1 (Supplier PO Status & Port Receiving Manifest Annex)',
        prompt:
          'Check supplier_purchase_orders and Port Receiving Manifest.pdf — which supplier purchase orders have already cleared air-freight or are staged in receiving, and which PO is on Customs Inspection Hold?',
        expectType: 'read',
        requireDefaultRows: true,
        mustContainAll: [/PO-2026-402|PO-402/i, /PO-2026-403|PO-403/i, /PO-2026-404|PO-404/i, /PO-2026-406|PO-406/i],
      },
      {
        turnNumber: 2,
        label: 'Turn 2 (Blocked Backorder & Detention Deadline Check)',
        prompt:
          "Which backorder is blocked by PO-2026-406's Customs Inspection Hold, and what is the container detention deadline mentioned in Port Receiving Manifest.pdf?",
        expectType: 'read',
        requireDefaultRows: true,
        mustContainAll: [/BO-2019/i, /November\s*13|Nov\s*13/i],
      },
      {
        turnNumber: 3,
        label: 'Turn 3 (Receive PO-2026-404 + Fulfill BO-2016 + Buffer-Safe Deduction + Buyer Email)',
        prompt:
          'Mark PO-2026-404 in supplier_purchase_orders as Received - QC Passed, allocate 12 units to backorder BO-2016 for Retro Knit Polo Shirt, mark BO-2016 as Fulfilled, deduct 12 units from Retro Knit Polo Shirt stock in products (keeping the 10-unit buffer), and email the buyer for BO-2016.',
        expectType: 'operation',
        confirmAfterPreview: true,
        minMutations: 3,
        expectedTables: ['supplier_purchase_orders', 'backorders_dataset', 'products'],
        requiredEmails: ['mvance@harborlineretail.com'],
        verifyDbAfterConfirm: async () => {
          const po = await query(
            `SELECT po_id, po_status FROM supplier_purchase_orders WHERE business_id=$1 AND po_id='PO-2026-404';`,
            [WS_VELOURA]
          );
          const bo = await query(
            `SELECT backorder_id, quantity_allocated, fulfillment_status FROM backorders_dataset WHERE business_id=$1 AND backorder_id='BO-2016';`,
            [WS_VELOURA]
          );
          const prod = await query(
            `SELECT name, stock FROM products WHERE business_id=$1 AND name='Retro Knit Polo Shirt';`,
            [WS_VELOURA]
          );
          const poRow = po.rows[0];
          const boRow = bo.rows[0];
          const prodRow = prod.rows[0];
          const failures = [];
          if (!poRow || poRow.po_status !== 'Received - QC Passed') {
            failures.push(`DB PO-2026-404 expected Received - QC Passed, got ${JSON.stringify(poRow)}`);
          }
          if (!boRow || Number(boRow.quantity_allocated) !== 12 || boRow.fulfillment_status !== 'Fulfilled') {
            failures.push(`DB BO-2016 mismatch: ${JSON.stringify(boRow)}`);
          }
          if (!prodRow || Number(prodRow.stock) !== 10) {
            failures.push(`DB Retro Knit Polo Shirt stock expected 10, got ${JSON.stringify(prodRow)}`);
          }
          return { failures, snapshot: { poRow, boRow, prodRow } };
        },
      },
    ],
  },
  {
    key: 's7_medical_float_roster',
    workspaceName: 'Medical Staff & Deseases — Scenario 7 (Float Nurse Deployment)',
    workspaceId: WS_MEDICAL,
    turns: [
      {
        turnNumber: 1,
        label: 'Turn 1 (Available Float Roster & Clinical Staffing Credential)',
        prompt:
          'Check nursing_float_roster and Clinical_Staffing_and_Isolation_Diversion_Protocol.pdf — which float nurses are currently Available, and what credential is required to cover Cardiac Step-Down PCU (HPCU-01)?',
        expectType: 'read',
        requireDefaultRows: true,
        mustContainAll: [/RN-306/i, /RN-303/i, /CCRN[- ]Cardiac/i],
      },
      {
        turnNumber: 2,
        label: 'Turn 2 (RN-306 Overtime & HPCU-01 Staffing Gap Check)',
        prompt:
          "Does RN-306 (Claire Dubois) match the credential for HPCU-01, and what is her overtime_eligible status and HPCU-01's current staffing_gap?",
        expectType: 'read',
        requireDefaultRows: true,
        mustContainAll: [/CCRN[- ]Cardiac/i, /false|not\s+eligible|capped|no\b/i, /\b2\b/i],
      },
      {
        turnNumber: 3,
        label: 'Turn 3 (Assign Float RN-306 to HPCU-01 & Decrement Staffing Gap)',
        prompt:
          'Assign float nurse RN-306 to HPCU-01 with availability_status set to Assigned in nursing_float_roster, and reduce HPCU-01 staffing_gap by 1 in hospital_units.',
        expectType: 'operation',
        confirmAfterPreview: true,
        minMutations: 2,
        expectedTables: ['nursing_float_roster', 'hospital_units'],
        requiredEmails: [],
        verifyDbAfterConfirm: async () => {
          const rn = await query(
            `SELECT nurse_id, assigned_unit, availability_status FROM nursing_float_roster WHERE business_id=$1 AND nurse_id='RN-306';`,
            [WS_MEDICAL]
          );
          const unit = await query(
            `SELECT unit_id, staffing_gap FROM hospital_units WHERE business_id=$1 AND unit_id='HPCU-01';`,
            [WS_MEDICAL]
          );
          const rnRow = rn.rows[0];
          const unitRow = unit.rows[0];
          const failures = [];
          if (!rnRow || rnRow.assigned_unit !== 'HPCU-01' || rnRow.availability_status !== 'Assigned') {
            failures.push(`DB RN-306 mismatch: ${JSON.stringify(rnRow)}`);
          }
          if (!unitRow || Number(unitRow.staffing_gap) !== 1) {
            failures.push(`DB HPCU-01 staffing_gap expected 1, got ${JSON.stringify(unitRow)}`);
          }
          return { failures, snapshot: { rnRow, unitRow } };
        },
      },
    ],
  },
];

function evaluateReadTurn(res, replyText, turn) {
  const normalizedReplyText = String(replyText || '').replace(/[\u2010-\u2015\u2212]/g, '-');
  let base;
  if (typeof turn.customEvaluator === 'function') {
    base = turn.customEvaluator(normalizedReplyText);
  } else {
    const clean = normalizedReplyText.trim();
    const failures = [];
    if (clean.length < 25) failures.push('Reply too short (<25 chars)');
    if (GREETING_COPOUT_RE.test(clean)) failures.push('Misrouted greeting');
    if (RAW_THOUGHT_LEAK_RE.test(clean)) failures.push('Raw internal thought leaked');
    for (const rx of turn.mustContainAll || []) {
      if (!rx.test(clean)) {
        failures.push(`Missing expected content matching /${rx.source}/`);
      }
    }
    base = { ok: failures.length === 0, failures, extra: null };
  }

  if (turn.requireDefaultRows) {
    const rowCount = Array.isArray(res?.rows) ? res.rows.length : 0;
    if (rowCount === 0) {
      base.failures.push('Expected default matched rows (res.rows.length > 0) for live table view, got 0');
      base.ok = false;
    }
    if (!res?.target_entity) {
      base.failures.push('Expected target_entity populated on CONVERSATIONAL response');
      base.ok = false;
    }
  }
  return base;
}

async function runScenario(scenario, trackedWorkflows, trackedSessions, fullReport) {
  await findBusinessOrThrow(scenario.workspaceId);
  const opsSessId = `stress7-${scenario.key}-${Date.now()}`;
  trackedSessions.push({ wsId: scenario.workspaceId, sessId: opsSessId });

  console.log(`\n==================== ${scenario.workspaceName} ====================`);

  const scReport = {
    key: scenario.key,
    workspaceName: scenario.workspaceName,
    workspaceId: scenario.workspaceId,
    turns: [],
    totalLatencyMs: 0,
    passed: false,
  };

  for (let i = 0; i < scenario.turns.length; i += 1) {
    const turn = scenario.turns[i];
    clearRecentLLMDiagnostics();
    const stopCapture = installTurnLogCapture();
    const t0 = Date.now();

    const turnResult = {
      turnNumber: turn.turnNumber,
      label: turn.label,
      prompt: turn.prompt,
      activeWorkspace: scenario.workspaceName,
      workspaceId: scenario.workspaceId,
      expectType: turn.expectType,
      durationMs: 0,
      status: null,
      intent: null,
      targetEntity: null,
      defaultRowsCount: 0,
      matchedTables: [],
      stepsTaken: null,
      citationsCount: 0,
      fullReply: '',
      socraticResolved: false,
      mutationsCount: 0,
      mutatedTables: [],
      mutations: [],
      emailsCount: 0,
      emailRecipients: [],
      confirmResult: null,
      dbVerification: null,
      customEval: null,
      ok: false,
      failures: [],
      error: null,
      llmCalls: [],
      capturedLogs: [],
    };

    try {
      let res = await executeWorkspaceOperation({
        businessId: scenario.workspaceId,
        prompt: turn.prompt,
        entity: turn.entity || null,
        sessionId: opsSessId,
      });

      if (res?.workflow_id) trackedWorkflows.push(res.workflow_id);

      if (res?.status === 'CLARIFICATION_REQUIRED' && turn.expectType === 'operation') {
        const q = res.socratic_questions?.[0];
        const opts = Array.isArray(q?.options) ? q.options : [];
        const preferred =
          opts.find((o) =>
            /(?:enforce|strict|keep|respect|maintain|buffer|reserve|proceed|apply|partial)/i.test(
              `${o.label || ''} ${o.rule_interpretation || ''}`
            ) && !/\bwaive\b|\boverride\b|\bignore\b|\bcancel\b/i.test(o.label || '')
          ) || opts[0];
        if (preferred) {
          res = await resolveSocraticWorkflow({
            workflowId: res.workflow_id,
            selectedOptions: preferred.option_id,
            businessId: scenario.workspaceId,
          });
          turnResult.socraticResolved = true;
        }
      }

      turnResult.status = res?.status || null;
      turnResult.intent = res?.intent || null;
      turnResult.targetEntity = res?.target_entity || res?.target_entity || null;
      turnResult.defaultRowsCount = Array.isArray(res?.rows) ? res.rows.length : 0;
      turnResult.matchedTables = res?.matched_rows_by_table ? Object.keys(res.matched_rows_by_table) : [];
      turnResult.stepsTaken = res?.react_telemetry?.steps_taken ?? null;
      turnResult.citationsCount = Array.isArray(res?.citations) ? res.citations.length : 0;
      turnResult.fullReply = String(res?.message || res?.answer || '').trim();

      const muts = Array.isArray(res?.mutations_preview) ? res.mutations_preview : [];
      const emails = Array.isArray(res?.emails_preview) ? res.emails_preview : [];

      turnResult.mutationsCount = muts.length;
      turnResult.mutatedTables = Array.from(
        new Set(muts.map((m) => String(m.table_name || '').trim()).filter(Boolean))
      );
      turnResult.mutations = muts.map((m) => ({
        table: m.table_name || null,
        row: m.row_identifier || m.target_row_identifier || null,
        op: m.operation || 'update',
        after: m.after || m.fields || null,
      }));
      turnResult.emailsCount = emails.length;
      turnResult.emailRecipients = emails.map((e) => ({
        email: e.recipient_email || e.email,
        subject: e.subject,
      }));

      if (turn.confirmAfterPreview && res?.status === 'PREVIEW_READY' && res?.workflow_id) {
        const conf = await confirmWorkspaceOperation({
          workflowId: res.workflow_id,
          businessId: scenario.workspaceId,
          confirm: true,
          allowPartialNullable: true,
          dryRun: true,
          sessionId: opsSessId,
        });
        turnResult.confirmResult = {
          status: conf?.status || null,
          createdRows: conf?.created_rows_count ?? 0,
          updatedRows: conf?.updated_rows_count ?? conf?.applied_mutations_count ?? 0,
          dispatchedEmails: conf?.dispatched_emails_count ?? 0,
        };
      }

      if (turn.expectType === 'read') {
        const ev = evaluateReadTurn(res, turnResult.fullReply, turn);
        turnResult.customEval = ev.extra;
        if (turnResult.status !== 'CONVERSATIONAL') {
          turnResult.failures.push(`Expected CONVERSATIONAL, got ${turnResult.status}`);
        }
        turnResult.failures.push(...ev.failures);
      } else if (turn.expectType === 'operation') {
        if (turnResult.status !== 'PREVIEW_READY') {
          turnResult.failures.push(`Expected PREVIEW_READY, got ${turnResult.status}`);
        }
        if (turnResult.mutationsCount < (turn.minMutations || 1)) {
          turnResult.failures.push(`Expected >= ${turn.minMutations} mutations, got ${turnResult.mutationsCount}`);
        }
        for (const tbl of turn.expectedTables || []) {
          if (!turnResult.mutatedTables.includes(tbl)) {
            turnResult.failures.push(`Missing expected mutated table ${tbl} (got ${turnResult.mutatedTables.join(', ')})`);
          }
        }
        if (turn.confirmAfterPreview && turnResult.confirmResult?.status !== 'EXECUTED') {
          turnResult.failures.push(`Confirm did not return EXECUTED (got ${turnResult.confirmResult?.status})`);
        }
        const gotEmails = turnResult.emailRecipients.map((e) => String(e.email || '').toLowerCase());
        for (const reqEmail of turn.requiredEmails || []) {
          if (!gotEmails.includes(reqEmail.toLowerCase())) {
            turnResult.failures.push(`Missing expected email recipient ${reqEmail} (got ${gotEmails.join(', ') || 'none'})`);
          }
        }
        if (typeof turn.verifyDbAfterConfirm === 'function') {
          const dbRes = await turn.verifyDbAfterConfirm();
          turnResult.dbVerification = dbRes.snapshot;
          turnResult.failures.push(...dbRes.failures);
        }
      }

      turnResult.ok = turnResult.failures.length === 0;
    } catch (err) {
      turnResult.error = err?.message || String(err);
      turnResult.failures.push(`Exception: ${turnResult.error}`);
      console.error(`[Stress Error] ${scenario.key} Turn ${turn.turnNumber}:`, turnResult.error);
    } finally {
      turnResult.capturedLogs = stopCapture();
    }

    turnResult.durationMs = Date.now() - t0;
    turnResult.llmCalls = getRecentLLMDiagnostics(50).map((d) => ({
      op: d.operationName,
      tier: d.tier,
      provider: d.provider,
      model: d.model,
      fallbackUsed: d.fallbackUsed,
      inTokens: d.inputTokens,
      cachedTokens: d.cachedTokens,
      outTokens: d.outputTokens,
      ms: d.durationMs,
      status: d.status,
      attemptedCandidates: d.attemptedCandidates,
    }));

    scReport.totalLatencyMs += turnResult.durationMs;
    scReport.turns.push(turnResult);
    persistProgress(fullReport);

    console.log(
      `[${scenario.key} T${turn.turnNumber}] ok=${turnResult.ok} status=${turnResult.status} target=${turnResult.targetEntity || '-'} defaultRows=${turnResult.defaultRowsCount} muts=${turnResult.mutationsCount} emails=${turnResult.emailsCount} ms=${turnResult.durationMs}` +
        (turnResult.failures.length ? ` | failures=${JSON.stringify(turnResult.failures)}` : '')
    );

    if (i < scenario.turns.length - 1) {
      await sleep(TURN_DELAY_MS);
    }
  }

  scReport.passed = scReport.turns.length === scenario.turns.length && scReport.turns.every((t) => t.ok);
  persistProgress(fullReport);
  return scReport;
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
      scenarioDelayMs: SCENARIO_DELAY_MS,
      smtpTestMode: true,
    },
    scenarios: [],
    totalWallClockMs: 0,
    allPassed: false,
    baselineRestored100Pct: false,
  };
  persistProgress(fullReport);

  try {
    for (let i = 0; i < SCENARIOS.length; i += 1) {
      const scRep = await runScenario(
        SCENARIOS[i],
        trackedWorkflows,
        trackedSessions,
        fullReport
      );
      fullReport.scenarios.push(scRep);
      fullReport.totalWallClockMs = Date.now() - overallStart;
      fullReport.allPassed =
        fullReport.scenarios.length === SCENARIOS.length &&
        fullReport.scenarios.every((s) => s.passed);
      persistProgress(fullReport);

      if (i < SCENARIOS.length - 1) {
        await sleep(SCENARIO_DELAY_MS);
      }
    }
  } finally {
    console.log('\n[Cleanup] Restoring 100% of baseline DB rows across all 7 scenarios...');
    await restoreFullBaseline(baseline, trackedWorkflows, trackedSessions).catch((e) => {
      console.error('[CleanupError]', e);
    });
    const post = await captureFullBaseline().catch(() => null);
    fullReport.baselineRestored100Pct =
      Boolean(post) && JSON.stringify(post.counts) === JSON.stringify(baseline.counts);
    fullReport.postCounts = post ? post.counts : null;
    fullReport.totalWallClockMs = Date.now() - overallStart;
    fullReport.finishedAt = new Date().toISOString();
    persistProgress(fullReport);

    console.log(
      'STRESS_TEST_7_SCENARIOS_COMPLETE:',
      JSON.stringify(
        {
          totalWallClockMs: fullReport.totalWallClockMs,
          allPassed: fullReport.allPassed,
          baselineRestored100Pct: fullReport.baselineRestored100Pct,
          summary: fullReport.scenarios.map((s) => ({
            scenario: s.workspaceName,
            passed: s.passed,
            turnsOk: s.turns.map((t) => `${t.turnNumber}:${t.ok}`),
            totalLatencyMs: s.totalLatencyMs,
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
