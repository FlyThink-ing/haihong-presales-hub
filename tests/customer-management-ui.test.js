import assert from "node:assert/strict";
import fs from "node:fs";
import test from "node:test";
import vm from "node:vm";
import { listChinaCities, listChinaProvinces } from "../web/china-regions.js";

function customerFieldRendering() {
  const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const functions = ["escapeHtml", "regionSelectOptions", "chinaRegionFields", "customerFormFields", "readCustomerForm"].map(name =>
    source.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`))[0]).join("\n");
  const context = vm.createContext({
    listChinaCities, listChinaProvinces, customerStatuses: ["初期接洽"], customerRelationshipLabels: { POTENTIAL: "潜在客户", DEAL: "已成交客户" },
    customerIndustryOptions: ["乘用车整车厂", "商用车整车厂"], customerDictionaryField: () => ""
  });
  vm.runInContext(functions, context);
  return context;
}

test("新增和编辑客户使用完整省市联动选项且保留历史值口径", () => {
  const provinces = listChinaProvinces();
  assert.equal(provinces.length, 34);
  assert.ok(provinces.includes("河南省"));
  assert.ok(provinces.includes("香港特别行政区"));
  assert.ok(listChinaCities("河南省").includes("鹤壁市"));
  assert.deepEqual(listChinaCities("北京市"), ["北京市"]);
  assert.deepEqual(listChinaCities("不存在的省份"), []);

  const first = listChinaCities("江苏省");
  first.pop();
  assert.ok(listChinaCities("江苏省").includes("宿迁市"), "调用方不能改写固定城市字典");

  const appSource = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const renderer = customerFieldRendering();
  const newFields = renderer.customerFormFields("customer-new", {}, [], "");
  const editFields = renderer.customerFormFields("customer-edit", { province: "河南省", city: "鹤壁市", industries: ["自定义行业"] }, [], "");
  assert.match(newFields, /<select id="customer-new-province">/);
  assert.match(newFields, /<select id="customer-new-city" disabled>/);
  assert.match(editFields, /value="河南省" selected/);
  assert.match(editFields, /value="鹤壁市" selected/);
  assert.match(editFields, /value="自定义行业" checked/);
  for (const field of ["address", "group"]) {
    assert.ok(newFields.includes(`id="customer-new-${field}"`));
    assert.ok(editFields.includes(`id="customer-edit-${field}"`));
  }
  assert.match(newFields, />终端客户<\/label>/);
  assert.match(newFields, /比亚迪、立讯/);
  for (const field of ["district", "longitude", "latitude", "summary", "notes"]) {
    assert.ok(!newFields.includes(`id="customer-new-${field}"`));
    assert.ok(!editFields.includes(`id="customer-edit-${field}"`));
  }
  const visibleValues = { name: "虚构客户", short: "", "registered-on": "2026-11-24", relationship: "POTENTIAL", source: "虚构来源", type: "虚构类型", "industry-custom": "", group: "比亚迪、立讯", province: "河南省", city: "鹤壁市", address: "虚构地址", need: "虚构需求" };
  renderer.document = {
    querySelector: selector => {
      const key = selector.replace("#customer-edit-", "");
      return key in visibleValues ? { value: visibleValues[key] } : null;
    },
    querySelectorAll: () => [{ value: "乘用车整车厂" }]
  };
  const submitted = renderer.readCustomerForm("customer-edit");
  assert.equal(submitted.customerGroup, "比亚迪、立讯");
  for (const field of ["district", "longitude", "latitude", "summary", "notes"]) assert.ok(!(field in submitted), "不提交已移除字段，避免清空历史值");
  assert.match(appSource, /（历史值）/);
});

test("客户管理突出登记日期区间并固定档案弹窗视口", () => {
  const appSource = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const cssSource = fs.readFileSync(new URL("../web/app.css", import.meta.url), "utf8");
  const tableViewStart = appSource.indexOf("const tableView =");
  const tableViewEnd = appSource.indexOf("content.innerHTML =", tableViewStart);
  const customerTableSource = appSource.slice(tableViewStart, tableViewEnd);

  assert.match(appSource, /<legend>登记时间范围<\/legend>/);
  assert.match(appSource, /<span>开始日期<\/span><input id="customer-registered-from"/);
  assert.match(appSource, /<span>结束日期<\/span><input id="customer-registered-to"/);
  assert.match(appSource, /customer-filter-primary/);
  assert.match(appSource, /customer-filter-secondary/);
  assert.match(appSource, /customer-stage-panel/);
  assert.match(appSource, /<span>全部客户<\/span>/);
  assert.doesNotMatch(appSource, /<label>客户状态<\/label><select id="customer-status"/);
  assert.match(appSource, /<th>合作关系 \/ 项目概况<\/th>/);
  assert.match(customerFieldRendering().customerFormFields("customer-new", {}, [], ""), /for="customer-new-relationship">合作关系/);
  assert.match(appSource, /点击客户名称进入完整档案/);
  assert.match(appSource, /编辑客户主档 \/ 合作关系/);
  assert.doesNotMatch(appSource, /编辑客户主档 \/ 状态/);
  assert.match(customerTableSource, /class="text-button customer-name-link" data-customer-open=/);
  assert.doesNotMatch(customerTableSource, /<th>操作<\/th>/);
  assert.doesNotMatch(customerTableSource, />查看档案<\/button>/);
  assert.doesNotMatch(appSource, /data-customer-export/);
  assert.doesNotMatch(appSource, /查看客户拜访 SOP/);
  assert.doesNotMatch(appSource, /data-customer-view=/);
  assert.doesNotMatch(appSource, /customer-kanban/);
  assert.match(appSource, /dialogClass: "customer-archive-dialog"/);
  assert.match(cssSource, /\.dialog\.customer-archive-dialog \{[^}]*height: min\(820px, calc\(100vh - 60px\)\)/s);
  assert.match(cssSource, /\.customer-archive-dialog \.dialog-body \{[^}]*overflow-y: auto/s);
  assert.match(cssSource, /\.region-select-pair \{[^}]*grid-template-columns: repeat\(2, minmax\(0, 1fr\)\)/s);
  assert.match(cssSource, /@media \(max-width: 520px\)[\s\S]*\.customer-filter-primary, \.customer-filter-secondary \{ grid-template-columns: 1fr; \}/);
});

test("新增客户使用实际表单字段校验，售前自动归属且管理人员选择负责人", async () => {
  const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const customerDialog = source.match(/async function openCustomerDialog\([\s\S]*?\n\}/)?.[0];
  const dictionaryField = source.match(/function customerDictionaryField\([\s\S]*?\n\}/)?.[0];
  assert.ok(customerDialog && dictionaryField);
  const values = {
    "customer-new-name": "虚构客户", "customer-new-short": "", "customer-new-owner": "",
    "customer-new-registered-on": "2026-12-08", "customer-new-relationship": "POTENTIAL",
    "customer-new-source": "虚构来源", "customer-new-type": "虚构类型", "customer-new-industry": "制造业",
    "customer-new-industry-custom": "", "customer-new-group": "", "customer-new-address": "",
    "customer-new-province": "河南省", "customer-new-city": "鹤壁市", "customer-new-need": "虚构需求"
  };
  let dialog, submitted;
  const requests = [];
  const context = customerFieldRendering();
  Object.assign(context, {
    state: { user: { id: "sale-a", role: "PRESALES", displayName: "虚构售前" }, page: "customers" },
    document: {
      querySelector: selector => ({ value: values[selector.slice(1)] }),
      querySelectorAll: selector => selector === 'input[name="customer-new-industry"]:checked' ? [{ value: values["customer-new-industry"] }] : []
    },
    api: async (route, options) => {
      requests.push(route);
      if (route === "/api/assignable-users") return { items: [{ id: "sale-b", displayName: "另一售前" }] };
      if (route === "/api/customer-dictionaries") return { items: [{ kind: "SOURCE", value: "虚构来源" }, { kind: "TYPE", value: "虚构类型" }] };
      if (route === "/api/customers") { submitted = JSON.parse(options.body); return { id: "customer" }; }
      throw new Error(`意外请求 ${route}`);
    },
    localDateTimeValue: () => "2026-12-08T10:00", bindCustomerForm: () => {},
    openDialog: (title, html, options) => { dialog = { title, html, options }; },
    closeDialog: () => {}, showToast: () => {}, go: async () => {}
  });
  vm.runInContext(`${dictionaryField}\n${customerDialog}`, context);
  await context.openCustomerDialog();
  assert.match(dialog.html, /value="虚构售前" readonly/);
  assert.match(dialog.html, /id="customer-new-relationship"/);
  assert.doesNotMatch(dialog.html, /id="customer-new-status"|<select id="customer-new-owner">/);
  assert.ok(!requests.includes("/api/assignable-users"));
  values["customer-new-need"] = " \n ";
  await assert.rejects(() => dialog.options.onSubmit(), /请填写客户需求/);
  assert.equal(submitted, undefined);
  assert.equal(values["customer-new-name"], "虚构客户");
  values["customer-new-need"] = "虚构需求";
  values["customer-new-relationship"] = "";
  await assert.rejects(() => dialog.options.onSubmit(), /请填写合作关系/);
  assert.equal(submitted, undefined);
  values["customer-new-relationship"] = "POTENTIAL";
  await dialog.options.onSubmit();
  assert.equal(submitted.ownerId, "sale-a");
  assert.equal(submitted.relationshipStatus, "POTENTIAL");
  assert.ok(!Object.hasOwn(submitted, "status"));

  for (const role of ["ADMIN", "MANAGER"]) {
    context.state.user = { id: `user-${role}`, role, displayName: "虚构管理人员" };
    values["customer-new-owner"] = "";
    await context.openCustomerDialog();
    assert.match(dialog.html, /<select id="customer-new-owner">/);
    assert.match(dialog.html, /请选择售前负责人/);
    await assert.rejects(() => dialog.options.onSubmit(), /当前负责人/);
    values["customer-new-owner"] = "sale-b";
    await dialog.options.onSubmit();
    assert.equal(submitted.ownerId, "sale-b");
  }
});


test("项目机会突出阶段，调研报价合同操作留在对应标签页", () => {
  const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const renderer = source.match(/function customerProjectsPanel\([\s\S]*?\n\}/)?.[0];
  assert.ok(renderer);
  const context = vm.createContext({
    escapeHtml: value => String(value ?? ""),
    customerProjectSummary: () => "在跟进 1 项 · 已签约 0 项",
    customerStatuses: ["初期接洽", "现场调研", "合同签订完成"],
    projectStageLabels: { "初期接洽": "初期接洽", "现场调研": "现场调研", "合同签订完成": "已签约", UNCONFIRMED: "阶段待确认" }
  });
  vm.runInContext(renderer, context);
  const customer = { id: "c1" };
  const project = { id: "p1", name: "虚构项目", stage: "现场调研", active: true, summary: "保留但不展示的说明" };
  const quote = { id: "q1", quoteId: "quote1", project: { id: "p1" } };
  const contract = { id: "ct1", project: { id: "p1" } };
  const survey = { id: "s1", project: { id: "p1" } };
  const html = context.customerProjectsPanel(customer, [project], [quote, { ...quote, id: "q2" }], [contract], [], true, [survey]);
  assert.match(html, /虚构项目/);
  assert.match(html, /data-project-stage-select/);
  assert.match(html, /<option value="现场调研" selected>现场调研<\/option>/);
  assert.match(html.replace(/<[^>]+>/g, ""), /1 条调研 · 1 份报价 · 1 份合同/);
  assert.match(html, /data-project-edit="p1"/);
  assert.match(html, />编辑项目<\/button>/);
  assert.doesNotMatch(html, /data-project-stage-edit|>变更阶段<\/button>/);
  assert.match(html, /data-project-new="c1"/);
  assert.doesNotMatch(html, /保留但不展示的说明|<details|data-survey-record-new|data-project-quote-new|data-uploaded-contract-new|data-customer-tab=/);
  const readOnly = context.customerProjectsPanel(customer, [project], [], [], [], false, []);
  assert.match(readOnly, /项目阶段：现场调研/);
  assert.doesNotMatch(readOnly, /data-project-edit|data-project-stage-select|data-project-new/);
});


test("调研记录归属变化后，标签页提醒和各项目数量同步刷新", async () => {
  const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const render = source.match(/function surveyRecordCustomerRows\([\s\S]*?\n\}/)?.[0];
  const refresh = source.match(/async function refreshSurveyRecordViews\([\s\S]*?\n\}/)?.[0];
  assert.ok(render && refresh);
  const rows = { innerHTML: "" }, tab = { textContent: "" };
  const count = id => ({ textContent: "", closest: () => ({ dataset: { projectId: id } }) });
  const first = count("p1"), second = count("p2");
  const workspace = { querySelector: () => tab, querySelectorAll: () => [first, second] };
  const panel = { dataset: { surveyRecordPanel: "c1" }, querySelector: () => rows, closest: () => workspace };
  let items = [{ project: { id: "p1" } }, { project: null }];
  const context = vm.createContext({
    document: { querySelector: () => null }, dialogRoot: { querySelector: () => panel }, dialogStack: [],
    state: {}, URLSearchParams, api: async () => ({ items }), surveyRecordRows: () => "记录列表", showToast: () => { throw new Error("刷新失败"); }
  });
  vm.runInContext(`${render}\n${refresh}`, context);
  await context.refreshSurveyRecordViews("c1");
  assert.match(rows.innerHTML, /尚未关联项目/);
  assert.equal(first.textContent, "1 条调研");
  assert.equal(second.textContent, "0 条调研");
  assert.equal(tab.textContent, 2);
  items = [{ project: { id: "p2" } }];
  await context.refreshSurveyRecordViews("c1");
  assert.doesNotMatch(rows.innerHTML, /尚未关联项目/);
  assert.equal(first.textContent, "0 条调研");
  assert.equal(second.textContent, "1 条调研");
  assert.equal(tab.textContent, 1);
});


test("编辑项目只提交资料，新建项目选择签约仍需确认", async () => {
  const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const functions = ["projectStageFields", "bindProjectSigningConfirmation", "openProjectDialog"].map(name => {
    const match = source.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`));
    assert.ok(match, `${name} 应存在`);
    return match[0];
  }).join("\n");
  const field = value => ({ value, checked: false, hidden: true, listeners: {}, addEventListener(name, callback) { this.listeners[name] = callback; } });
  const fields = { "#project-name": field("修改后名称"), "#project-summary": field("修改后说明"), "#project-stage": field("初期接洽"), "#project-confirmed-signed": field(""), "#project-signing-confirmation": field("") };
  let current = { id: "p1", customerId: "c1", name: "原项目", summary: "原说明", stage: "初期接洽" };
  let dialog, submitted;
  const context = vm.createContext({
    customerStatuses: ["初期接洽", "现场调研", "合同签订完成"],
    projectStageLabels: { "初期接洽": "初期接洽", "现场调研": "现场调研", "合同签订完成": "已签约" },
    escapeHtml: value => String(value ?? ""), document: { querySelector: selector => fields[selector] },
    api: async (route, options) => {
      if (!options) return { items: [{ ...current }] };
      submitted = JSON.parse(options.body);
      if (options.method === "PATCH") current = { ...current, ...submitted };
      return current;
    },
    openDialog: (title, html, options) => { dialog = { title, html, options }; },
    closeDialog() {}, showToast() {}, refreshCustomerDetail() {}
  });
  vm.runInContext(functions, context);
  await context.openProjectDialog("c1", "p1");
  assert.equal(dialog.title, "编辑项目");
  assert.match(dialog.html, /id="project-name"/);
  assert.match(dialog.html, /id="project-summary"/);
  assert.doesNotMatch(dialog.html, /id="project-stage"/);
  current.stage = "现场调研";
  await dialog.options.onSubmit();
  assert.deepEqual(submitted, { name: "修改后名称", summary: "修改后说明" });
  assert.equal(current.stage, "现场调研");
  await context.openProjectDialog("c1");
  assert.equal(dialog.title, "新建项目机会");
  assert.match(dialog.html, /id="project-stage"/);
  fields["#project-stage"].value = "合同签订完成";
  fields["#project-confirmed-signed"].checked = false;
  await assert.rejects(() => dialog.options.onSubmit(), /确认该项目已实际签约/);
});


test("项目卡片选择阶段直接保存，签约须卡片内确认，冲突恢复最新阶段", async () => {
  const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const functions = ["setProjectStageSelection", "cancelProjectStageChange", "saveProjectStage"].map(name => {
    const match = source.match(new RegExp(`(?:async )?function ${name}\\([\\s\\S]*?\\n\\}`));
    assert.ok(match, `${name} 应存在`);
    return match[0];
  }).join("\n");
  const signing = { hidden: true }, message = { textContent: "" }, toggles = {};
  const project = { id: "p1", stage: "初期接洽", name: "原项目" };
  const workspaceData = { customer: { id: "c1" }, projects: [project] };
  const workspace = {};
  const card = { dataset: { projectId: "p1" }, querySelector: selector => selector === "[data-project-signing]" ? signing : message };
  const select = { dataset: { customerId: "c1", currentStage: "初期接洽" }, value: "合同签订完成", disabled: false,
    classList: { toggle: (name, value) => { toggles[name] = value; } }, closest: selector => selector === ".customer-workspace" ? workspace : card };
  let serverStage = "初期接洽", submitted = [], summaries = 0;
  const context = vm.createContext({
    state: { customerWorkspace: workspaceData },
    api: async (route, options) => {
      if (options?.method === "PATCH") {
        const data = JSON.parse(options.body); submitted.push(data);
        if (data.expectedStage !== serverStage) throw new Error("项目阶段已变化，请刷新后重试");
        serverStage = data.stage;
        return { id: "p1", name: "并发修改的名称", stage: serverStage };
      }
      return { items: [{ id: "p1", name: "并发修改的名称", stage: serverStage }] };
    },
    refreshProjectStageCustomerSummary: () => { summaries++; }, showToast() {}
  });
  vm.runInContext(functions, context);
  await context.saveProjectStage(select);
  assert.equal(signing.hidden, false);
  assert.equal(message.textContent, "待确认签约");
  assert.equal(submitted.length, 0);
  context.cancelProjectStageChange(select);
  assert.equal(select.value, "初期接洽");
  assert.equal(signing.hidden, true);
  select.value = "现场调研";
  await context.saveProjectStage(select);
  assert.deepEqual(submitted.at(-1), { stage: "现场调研", confirmedSigned: false, expectedStage: "初期接洽" });
  assert.equal(select.dataset.currentStage, "现场调研");
  assert.equal(message.textContent, "已保存");
  assert.equal(project.name, "并发修改的名称");
  serverStage = "丢标";
  select.value = "中止";
  await context.saveProjectStage(select);
  assert.equal(select.value, "丢标");
  assert.equal(select.dataset.currentStage, "丢标");
  assert.match(message.textContent, /未保存：项目阶段已变化/);
  select.value = "合同签订完成";
  await context.saveProjectStage(select);
  assert.equal(signing.hidden, false);
  assert.equal(serverStage, "丢标");
  await context.saveProjectStage(select, true);
  assert.deepEqual(submitted.at(-1), { stage: "合同签订完成", confirmedSigned: true, expectedStage: "丢标" });
  assert.equal(select.dataset.currentStage, "合同签订完成");
  assert.equal(signing.hidden, true);
  assert.equal(toggles.green, true);
  assert.equal(select.disabled, false);
  assert.equal(summaries, 3);
});


test("阶段连续保存时较早的客户概况响应不能覆盖较新结果", async () => {
  const source = fs.readFileSync(new URL("../web/app.js", import.meta.url), "utf8");
  const refresh = source.match(/async function refreshProjectStageCustomerSummary\([\s\S]*?\n\}/)?.[0];
  assert.ok(refresh);
  const items = [{ textContent: "" }, { textContent: "" }];
  const relationship = { textContent: "", classList: { toggle(name, value) { this[name] = value; } } };
  const workspace = { querySelectorAll: () => items, querySelector: () => relationship };
  const data = { customer: { id: "c1", starred: true } };
  const state = { customerWorkspace: data, customers: [{ id: "c1", starred: true }] };
  const requests = [];
  let sequence = 0;
  const gate = { begin: () => ++sequence, isCurrent: value => value === sequence };
  const context = vm.createContext({
    state, projectStageCustomerGate: gate, customerRelationshipLabels: { DEAL: "已成交客户", POTENTIAL: "潜在客户" },
    customerProjectSummary: customer => `${customer.projectStats.signed} 项签约`,
    api: () => new Promise(resolve => requests.push(resolve)), showToast: () => { throw new Error("不应刷新失败"); }
  });
  vm.runInContext(refresh, context);
  const first = context.refreshProjectStageCustomerSummary(workspace, data, "c1");
  const second = context.refreshProjectStageCustomerSummary(workspace, data, "c1");
  requests[1]({ id: "c1", starred: false, projectStats: { signed: 2 }, relationshipStatus: "DEAL" });
  await second;
  requests[0]({ id: "c1", projectStats: { signed: 0 }, relationshipStatus: "POTENTIAL" });
  await first;
  assert.equal(items[0].textContent, "2 项签约");
  assert.equal(items[1].textContent, "2 项签约");
  assert.equal(relationship.textContent, "已成交客户");
  assert.equal(relationship.classList.green, true);
  assert.equal(state.customers[0].projectStats.signed, 2);
  assert.equal(data.customer.starred, true);
  assert.equal(state.customers[0].starred, true);
});
