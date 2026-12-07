import { assert } from "./domain.js";

export function quoteResearch(input = {}, defaults = {}, { required = false } = {}) {
  const researchContact = input.researchContact === undefined ? defaults.researchContact || "" : input.researchContact;
  assert(typeof researchContact === "string" && researchContact.trim().length <= 100, 400, "QUOTE_RESEARCH_CONTACT_INVALID", "研发对接人最多填写 100 个字");
  const value = input.researchCostCents === undefined ? defaults.researchCostCents : input.researchCostCents;
  const researchCostCents = value === null || value === undefined || value === "" ? null
    : typeof value === "string" && /^\d+$/.test(value) ? Number(value) : value;
  assert(researchCostCents === null || (Number.isSafeInteger(researchCostCents) && researchCostCents >= 0),
    400, "QUOTE_RESEARCH_COST_INVALID", "请填写有效的研发成本，最多保留两位小数");
  const daysValue = input.researchPersonDaysHundredths === undefined ? defaults.researchPersonDaysHundredths : input.researchPersonDaysHundredths;
  const researchPersonDaysHundredths = daysValue === null || daysValue === undefined || daysValue === "" ? null
    : typeof daysValue === "string" && /^\d+$/.test(daysValue) ? Number(daysValue) : daysValue;
  assert(researchPersonDaysHundredths === null || (Number.isSafeInteger(researchPersonDaysHundredths) && researchPersonDaysHundredths >= 0),
    400, "QUOTE_RESEARCH_PERSON_DAYS_INVALID", "请填写有效的研发人天，最多保留两位小数");
  assert(!required || researchContact.trim(), 400, "QUOTE_RESEARCH_CONTACT_REQUIRED", "请填写研发对接人");
  assert(!required || researchCostCents !== null, 400, "QUOTE_RESEARCH_COST_REQUIRED", "请填写研发成本");
  assert(!required || researchPersonDaysHundredths !== null, 400, "QUOTE_RESEARCH_PERSON_DAYS_REQUIRED", "请填写研发人天");
  return { researchContact: researchContact.trim(), researchCostCents, researchPersonDaysHundredths };
}
