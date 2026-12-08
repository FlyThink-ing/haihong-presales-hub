import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";

const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
const names = ["quoteOperatorCell", "quoteDisplayStatus", "quoteStatusLabel", "formatMoney", "formatTime",
  "versionApprovalRows", "approvalRecordPanel", "quoteApprovalTimeline", "customerQuoteRows"];
const helpers = names.map(name => source.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`))[0]).join("\n");
const escapeHtml = value => String(value ?? "").replace(/[&<>"']/g, char => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[char]);
const ui = vm.createContext({ Intl, Date, escapeHtml, canDecideQuote: () => false,
  approvalStageLabels: { MANAGER: "研发部经理", GENERAL_MANAGER: "综合部经理", VP: "副总经理" },
  approvalDecisionLabels: { APPROVED: "通过", REJECTED: "退回" },
  quoteStatusLabels: { APPROVED: "审核通过", DRAFT: "未发送" },
  displayEnum: (value, labels, fallback) => labels[value] || fallback });
vm.runInContext(helpers, ui);

const adjustment = {
  previousAmountCents: 1_920_000, amountCents: 1_600_000, reason: "虚构商务优惠 <测试>",
  operator: { id: "operator", displayName: "虚构调价人" }, effectiveAt: "2026-12-08T07:51:00.000Z"
};
const base = { id: "v1", quoteId: "q1", versionLabel: "V1.0", quoteNumber: "BJ-TEST",
  sourceKind: "UPLOADED", status: "APPROVED", metadata: {}, project: { name: "虚构项目" },
  finalDiscountCents: 1_920_000, submittedBy: { displayName: "虚构提交人" } };

test("报价列表与客户档案显示调价人及生效时间，普通报价仍显示提交人", () => {
  assert.equal(ui.quoteOperatorCell(base), "虚构提交人");
  const changed = { ...base, id: "v2", versionLabel: "V2.0", priceAdjustment: adjustment, submittedBy: null };
  const html = ui.customerQuoteRows([changed], false);
  assert.match(html, /提交 \/ 调价人/);
  assert.match(html, /虚构调价人/);
  assert.match(html, />调价<\/span>/);
  assert.ok(html.includes(ui.formatTime(adjustment.effectiveAt)));
  assert.doesNotMatch(html, /虚构提交人/);
  assert.equal(ui.quoteOperatorCell({ ...base, submittedBy: null }), "—");
});

test("连续调价完整保留各版人员时间原因金额，当前版本不重复打开自身", () => {
  const approved = { ...base, approvals: ["MANAGER", "GENERAL_MANAGER", "VP"].map((stage, index) => ({
    stage, decision: "APPROVED", comment: "虚构审批通过", approver: { displayName: `虚构审批人${index}` },
    createdAt: "2026-12-07T08:36:00.000Z"
  })) };
  const second = { ...base, id: "v2", versionLabel: "V2.0", priceAdjustment: adjustment, approvals: [] };
  const raised = { ...adjustment, previousAmountCents: 1_600_000, amountCents: 1_800_000,
    reason: "虚构补充范围涨价", operator: { id: "other", displayName: "虚构第二调价人" }, effectiveAt: "2026-12-08T08:10:00.000Z" };
  const current = { ...base, id: "v3", versionLabel: "V3.0", approvals: [], priceAdjustment: raised,
    versionHistory: [approved, second] };
  const html = ui.quoteApprovalTimeline(current);
  assert.match(html, /审批与调价记录/);
  for (const label of ["处理环节", "处理人", "处理结果", "处理时间", "研发部经理", "综合部经理", "副总经理"]) assert.ok(html.includes(label));
  const rows = [...html.matchAll(/<tr(?: class="quote-record-adjustment")?>[\s\S]*?<\/tr>/g)].map(match => match[0]);
  const discountRow = rows.find(row => row.includes('data-quote-view="v2"'));
  assert.ok(discountRow.includes("价格调整"));
  assert.ok(discountRow.includes("虚构调价人"));
  assert.ok(discountRow.includes(ui.formatTime(adjustment.effectiveAt)));
  assert.ok(discountRow.includes("虚构商务优惠 &lt;测试&gt;"));
  assert.ok(discountRow.includes(`${ui.formatMoney(1_920_000)} → ${ui.formatMoney(1_600_000)}`));
  const currentRow = rows.find(row => row.includes("V3.0"));
  assert.ok(currentRow.includes("虚构第二调价人"));
  assert.ok(currentRow.includes(ui.formatTime(raised.effectiveAt)));
  assert.ok(currentRow.includes("虚构补充范围涨价"));
  assert.ok(currentRow.includes(`${ui.formatMoney(1_600_000)} → ${ui.formatMoney(1_800_000)}`));
  assert.ok(currentRow.includes("当前版本"));
  assert.doesNotMatch(currentRow, /data-quote-view=/);
  assert.equal(rows.filter(row => row.includes('data-quote-view="v1"')).length, 3);
  assert.doesNotMatch(html, /<测试>/);
});

test("无法查看的历史报价不提供跳转，合同等通用审批表保留原术语", () => {
  const hiddenVersion = { ...base, canView: false, priceAdjustment: adjustment };
  const rows = ui.versionApprovalRows([hiddenVersion], "new", { fallbackStage: "报价审核" });
  assert.equal(rows[0].actionId, null);
  assert.equal(rows[0].reviewer, "虚构调价人");
  const html = ui.approvalRecordPanel({ status: "通过", tone: "green", current: "审批完成", rows: [],
    actionAttribute: "data-contract-view", actionLabel: "查看合同" });
  assert.match(html, /<h2>审批记录<\/h2>/);
  assert.doesNotMatch(html, /审批与调价记录/);
});
