import { maxResultBytes } from "./receipt-outcome.js";

// Use only SQLite built-ins so previous versions can continue writing a database with these indexes.
function jsonColumn(column: string, bytes: number): string {
  return "CASE WHEN octet_length(" + column + ")<=" + bytes + " THEN CASE WHEN json_valid(" + column + ") THEN " + column + " END END";
}
export const jobStateSql = (table = "") => "coalesce(json_extract(" + jsonColumn(table + "observation", 32768) + ",'$.state'),'accepted')";
export const jobFieldSql = (name: "packageId" | "capabilityId" | "handle", table = "") =>
  "json_extract(" + jsonColumn(table + "descriptor", maxResultBytes) + ",'$.monitor." + name + "')";
export const handleFieldSql = (name: "packageId" | "capabilityId" | "handle", table = "") =>
  "json_extract(" + jsonColumn(table + "reference", maxResultBytes) + ",'$." + name + "')";

export const receiptOrderIndex = "ec_job_history_receipts";
export const monitorHistoryIndexes = {
  ec_job_history_state: "CREATE INDEX IF NOT EXISTS ec_job_history_state ON receipt_job_monitors(" + jobStateSql() + ")",
  ec_job_history_handle: "CREATE INDEX IF NOT EXISTS ec_job_history_handle ON receipt_job_monitors(" + jobFieldSql("handle") + ")",
  ec_job_history_leaf: "CREATE INDEX IF NOT EXISTS ec_job_history_leaf ON receipt_job_monitors(" + jobFieldSql("packageId") + "," + jobFieldSql("capabilityId") + ")",
};
export const handleHistoryIndexes = {
  ec_job_history_ref_handle: "CREATE INDEX IF NOT EXISTS ec_job_history_ref_handle ON receipt_jobs(" + handleFieldSql("handle") + ")",
  ec_job_history_ref_leaf: "CREATE INDEX IF NOT EXISTS ec_job_history_ref_leaf ON receipt_jobs(" + handleFieldSql("packageId") + "," + handleFieldSql("capabilityId") + ")",
  ec_job_history_ref_order: "CREATE INDEX IF NOT EXISTS ec_job_history_ref_order ON receipt_jobs(receipt_id,sequence DESC)",
};
export const historyIndexSql: Readonly<Record<string, string>> = {
  [receiptOrderIndex]: "CREATE INDEX IF NOT EXISTS ec_job_history_receipts ON task_receipts(created_at DESC,id DESC)",
  ...handleHistoryIndexes, ...monitorHistoryIndexes,
};
