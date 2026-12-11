const guideUrl = "/assets/presales-guide-local-revision.pdf";
const steps = [
  { id: "customer", label: "客户与项目", entry: "客户管理 → 查看客户档案 → 项目机会",
    action: "先用全称或简称搜索客户。已有客户就打开档案；只有独立的新机会才新建项目。",
    outcome: "在客户档案里能找到对应客户和项目。",
    problem: "同一客户有多个项目时，先确认当前这次调研、报价或合同属于哪一个。" },
  { id: "followup", label: "登记跟进", entry: "客户档案 → 跟进记录 → 新增跟进",
    action: "选择实际日期、沟通方式，写清沟通要点后保存。集中查询可到「跟进汇总」。",
    outcome: "时间线显示刚保存的记录。",
    problem: "未成交客户满七个中国自然日未跟进会提醒当前负责人，新增有效跟进后提示会更新。" },
  { id: "survey", label: "调研送评", entry: "调研记录 → 新建记录",
    action: "选客户和项目，登记调研结论和资料；需要技术判断时发起评审。",
    outcome: "在记录中能看到本次评审状态和发起时间。",
    problem: "有条件可行时，先核对前置条件是否落实，再用作同项目报价依据。" },
  { id: "quote", label: "报价送审", entry: "报价管理 → 上传报价单 → 发送审批",
    action: "上传 PDF，填写金额和所需研发信息，按实际情况选择同项目技术评审或报价单作为需求依据。",
    outcome: "列表出现待审核状态，才算发出。",
    problem: "报价被退回时，先在审批记录看意见，改当前版本或重新上传，再点发送审批。" },
  { id: "contract", label: "合同送审", entry: "合同管理 → 上传合同 → 发送审批",
    action: "选择同一客户、同一项目的生效报价，再送合同三级审批。",
    outcome: "显示「待研发部经理审核」且有发起时间，才算送出。",
    problem: "报价还在审批或已退回，先处理报价；确有同项目已审批、已对客发出的旧报价，才在资格开启后上传 PDF 凭据并送审，资格 24 小时自动关闭。合同被退回时，到合同详情的审批记录上方查看退回原因。" }
];

const contextHelp = {
  quote: {
    title: "报价退回后怎么重提",
    lines: ["在本页「审批与调价记录」核对退回意见和版本。", "回到「报价管理」，按意见修改当前草稿或重新上传报价 PDF，再点击「发送审批」。", "看到新一轮待审核状态才算重提；旧版本和审批意见仍能查看。"]
  },
  contract: {
    title: "找不到生效报价时怎么办",
    lines: ["有同一客户、同一项目的生效报价时，关联该版本后送审。", "报价还在审批或被退回，先回报价管理处理；不要改走历史报价。", "若是同项目过去已审批、已发给客户的旧报价，且系统未录入，请有权限的人开启客户资格。历史报价凭据新传或重传仅支持 PDF。请将原报价另存为 PDF 后上传，再点「按历史报价送审」。资格满 24 小时自动关闭。"]
  }
};

export function usageHelpDisclosure(key) {
  const help = contextHelp[key];
  if (!help) return "";
  return `<details class="usage-help-disclosure" data-context-help="${key}"><summary>遇到问题？ <span>${help.title}</span></summary><ol>${help.lines.map(line => `<li>${line}</li>`).join("")}</ol></details>`;
}

export function quoteReturnUsageHelp(quote) {
  const previous = quote.versionHistory?.at(-1);
  const returned = status => ["MANAGER_RETURNED", "VP_RETURNED"].includes(status);
  return returned(quote.status) || (quote.status === "DRAFT" && returned(previous?.status)) ? usageHelpDisclosure("quote") : "";
}

export function renderUsageHelp(content, pageHeading) {
  content.innerHTML = `${pageHeading("上手指南", "使用帮助", "按任务查找操作入口、完成标志和常见问题。内容以售前视角为主，菜单以实际账号权限为准。", `<a class="button primary" href="${guideUrl}" download="海弘售前协同操作手册-本机更新版.pdf">下载操作手册 PDF</a>`)}
    <nav class="card usage-help-index" aria-label="使用帮助目录">${steps.map(step => `<a class="button" href="#help-${step.id}">${step.label}</a>`).join("")}</nav>
    <div class="usage-help-topics">${steps.map((step, index) => `<section class="card usage-help-topic" id="help-${step.id}" data-help-topic="${step.id}">
      <div class="card-head"><h2><span aria-hidden="true">${String(index + 1).padStart(2, "0")}</span>${step.label}</h2></div>
      <div class="usage-help-topic-body"><p class="usage-help-entry">${step.entry}</p>
      <dl><dt>怎么做</dt><dd>${step.action}</dd><dt>怎样算成功</dt><dd>${step.outcome}</dd><dt>卡住怎么办</dt><dd>${step.problem}</dd></dl></div>
    </section>`).join("")}</div>`;
}
