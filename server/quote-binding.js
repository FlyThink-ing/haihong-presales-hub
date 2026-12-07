import { field } from "./quote-document-checks.js";
import { checkFixedQuoteFields } from "./quote-fixed-check.js";
import { AppError } from "./domain.js";

const normalizeName = value => String(value ?? "").normalize("NFKC").replace(/[\s\u3000]+/g, "").toLowerCase();

// Verify the customer in the main quotation; file prices are not compared with the recorded amount.
export function inspectQuoteBinding(parsed, { customerName, customerShortName, amountCents }) {
  const fixedFields = checkFixedQuoteFields(parsed);
  const end = parsed.boundary?.endIndex;
  const units = parsed.units.slice(0, (Number.isInteger(end) ? end : fixedFields.endIndex) + 1);
  const customer = field(units, /^(?:客户名称|客户)[:：]?/);
  const actualName = customer.value && customer.value.length <= 200 ? customer.value : null;
  const possibleNames = [customerName, customerShortName].filter(Boolean).map(normalizeName);
  const uncertain = Boolean(parsed.limitations?.length);
  const customerStatus = !actualName || uncertain ? "UNRECOGNIZED"
    : possibleNames.includes(normalizeName(actualName)) ? "MATCH" : "MISMATCH";
  return {
    customer: { status: customerStatus, expected: customerName, actual: actualName },
    amount: { status: "NOT_CHECKED", expectedCents: amountCents, actualCents: null },
    hasMismatch: customerStatus === "MISMATCH",
    needsReview: customerStatus === "UNRECOGNIZED", fixedFields
  };
}

export function requireMatchingQuoteBinding(binding) {
  if (binding.customer.status !== "MISMATCH") return;
  throw new AppError(422, "QUOTE_BINDING_MISMATCH", "报价文件与所选客户不一致", [
    { message: `客户不一致：文件为“${binding.customer.actual}”，所选客户为“${binding.customer.expected}”。` }
  ]);
}

export function requireQuoteBindingReview(binding) {
  if (binding.customer.status === "UNRECOGNIZED") throw new AppError(422, "QUOTE_CUSTOMER_UNRECOGNIZED", "无法识别报价单中的客户名称，请检查文件后重新上传");
}
