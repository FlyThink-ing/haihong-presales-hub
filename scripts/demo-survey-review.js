import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Document, Packer, Paragraph } from "docx";
import { insertAttachmentVersion, validateSurveyRecordAttachment } from "../server/attachment-service.js";
import { nowIso } from "../server/database.js";
import { removeManagedFile, storeManagedBuffer } from "../server/file-service.js";
import { findCurrentQuoteManager } from "../server/quote-handoff-service.js";
import { submitQuote } from "../server/quote-service.js";
import { decideSurveyReview, submitSurveyReview } from "../server/survey-feasibility-service.js";

const demoScope = "虚构定制范围，供演示和测试使用";
const demoAttachment = {
  originalname: "虚构调研范围.docx",
  buffer: await Packer.toBuffer(new Document({ sections: [{ children: [new Paragraph(demoScope)] }] }))
};
const demoAttachmentFormat = await validateSurveyRecordAttachment(demoAttachment);
let fixtureStoragePath;

function demoStorage(db, config) {
  if (config?.storagePath) return config;
  if (!db.memory) throw new Error("需要为演示调研附件提供归档目录");
  if (!fixtureStoragePath) {
    fixtureStoragePath = fs.mkdtempSync(path.join(os.tmpdir(), "hh-demo-survey-"));
    process.once("exit", () => fs.rmSync(fixtureStoragePath, { recursive: true, force: true }));
  }
  return { storagePath: fixtureStoragePath };
}

export function seedDemoSurveyReview(db, actor, customerId, config, projectId = null) {
  const selectedProject = projectId || db.prepare("SELECT id FROM projects WHERE customer_id = ? AND is_active = 1 ORDER BY created_at, id LIMIT 1").get(customerId)?.id;
  if (!selectedProject) throw new Error("演示评审需要同客户的项目");
  const existing = db.prepare(`SELECT v.id FROM survey_feasibility_reviews v
    JOIN survey_records r ON r.id = v.survey_record_id WHERE r.customer_id = ? AND r.project_id = ? AND v.requested_scope = ? AND v.result = 'FEASIBLE'`).get(customerId, selectedProject, demoScope);
  if (existing) return existing.id;
  const manager = findCurrentQuoteManager(db, customerId);
  const recordId = randomUUID();
  const timestamp = nowIso();
  const storage = demoStorage(db, config);
  const stored = storeManagedBuffer(storage, { directory: "attachments", extension: demoAttachmentFormat.extension, buffer: demoAttachment.buffer });
  try {
    const reviewId = db.transaction(() => {
      db.prepare(`INSERT INTO survey_records (id, customer_id, project_id, surveyed_on, title, conclusion, created_by, created_at, updated_at)
        VALUES (?, ?, ?, ?, '虚构调研记录', ?, ?, ?, ?)`).run(recordId, customerId, selectedProject, timestamp.slice(0, 10), demoScope, actor.id, timestamp, timestamp);
      const attachmentId = insertAttachmentVersion(db, actor, { customerId, targetType: "SURVEY_RECORD", targetId: recordId, file: demoAttachment, format: demoAttachmentFormat, stored });
      const versionId = db.prepare("SELECT current_version_id FROM business_attachments WHERE id = ?").get(attachmentId).current_version_id;
      const submitted = submitSurveyReview(db, actor, recordId, { requestedScope: demoScope, expectedRevision: 1, attachmentVersionIds: [versionId] });
      return decideSurveyReview(db, { id: manager.id, role: "MANAGER" }, submitted.id, { result: "FEASIBLE", reason: "虚构评审结论", risks: "无", personDaysHundredths: 100 }).id;
    })();
    config?.createdSurveyFiles?.push({ storage, storageKey: stored.storageKey });
    return reviewId;
  } catch (error) {
    removeManagedFile(storage, stored.storageKey);
    throw error;
  }
}

export function submitDemoQuote(db, actor, versionId, input = {}, config) {
  const row = db.prepare(`SELECT q.customer_id, q.project_id, c.owner_id, v.status FROM quote_versions v JOIN quotes q ON q.id = v.quote_id
    JOIN customers c ON c.id = q.customer_id WHERE v.id = ? AND q.deleted_at IS NULL AND c.deleted_at IS NULL`).get(versionId);
  if (row?.status === "DRAFT" && (actor.id === row.owner_id || actor.role === "ADMIN") && findCurrentQuoteManager(db, row.customer_id)) {
    input = { surveyReviewId: seedDemoSurveyReview(db, actor, row.customer_id, config, row.project_id), ...input };
  }
  return submitQuote(db, actor, versionId, input);
}
