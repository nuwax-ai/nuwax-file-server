import path from "path";
import config from "../../appConfig/index.js";
import { ValidationError } from "../error/errorHandler.js";

function normalizeValue(value) {
  if (value === undefined || value === null) return "";
  const str = String(value).trim();
  return str;
}

/**
 * 校验外部传入的 id 只能作为单段路径名使用（projectId / tenantId / spaceId / userId / cId / appId 等）。
 * 拒绝：空 / 全空白、含路径分隔符（/ \）、含 NUL、等于 "." 或 ".."、以 "." 开头（隐藏目录/相对段）、
 * 含控制字符。调用方 Java 侧这些 id 均为 Long 或普通字符串 id，合法流量不会被误拒。
 * 首尾空白先 trim 再校验并返回 trim 后的值：与 resolveProjectPath 内 normalizeValue 的口径一致，
 * 避免同一个 id 在项目目录（trim）与备份目录（原此前未 trim）落到两个不同路径。
 * @param {unknown} value 待校验的 id
 * @param {string} field 字段名（用于错误提示）
 * @returns {string} 校验通过、已 trim 的字符串
 */
function assertSafeSegment(value, field = "id") {
  const raw = (value === undefined || value === null ? "" : String(value)).trim();
  if (
    !raw ||
    raw === "." ||
    raw === ".." ||
    raw.startsWith(".") ||
    /[\/\\\0]/.test(raw) ||
    /[\x00-\x1f\x7f]/.test(raw)
  ) {
    throw new ValidationError(`${field} 非法，不允许包含路径分隔符、相对路径段或控制字符`, {
      field,
      value: raw,
    });
  }
  return raw;
}

function extractIsolationContext(source = {}) {
  return {
    tenantId: normalizeValue(source.tenantId),
    spaceId: normalizeValue(source.spaceId),
    isolationType: normalizeValue(source.isolationType),
  };
}

function shouldUseIsolationPath(isolationContext = {}) {
  const tenantId = normalizeValue(isolationContext.tenantId);
  const spaceId = normalizeValue(isolationContext.spaceId);
  const isolationType = normalizeValue(isolationContext.isolationType);
  return Boolean(tenantId && spaceId && isolationType);
}

function resolveProjectPath(projectId, isolationContext = {}) {
  const normalizedProjectId = normalizeValue(projectId);
  if (!normalizedProjectId) {
    return path.join(config.PROJECT_SOURCE_DIR, "");
  }
  // projectId / tenantId / spaceId 直接参与路径拼接，必须是单段名（拦 ../ 穿越与绝对路径）
  assertSafeSegment(normalizedProjectId, "projectId");

  if (shouldUseIsolationPath(isolationContext)) {
    return path.join(
      config.PROJECT_SOURCE_DIR,
      assertSafeSegment(normalizeValue(isolationContext.tenantId), "tenantId"),
      assertSafeSegment(normalizeValue(isolationContext.spaceId), "spaceId"),
      normalizedProjectId
    );
  }

  return path.join(config.PROJECT_SOURCE_DIR, normalizedProjectId);
}

/**
 * 校验版本号为有限数字（codeVersion / rollbackTo 等直接拼进 zip 文件名的值）。
 * 与原各处 `Number.isFinite(Number(codeVersion))` 口径一致：只拦 "1/../../x" 这类非数字串，
 * 不限制正负（原逻辑允许 prevVersion=-1 生成 "-v-1.zip"，负数进文件名不构成路径穿越）。
 * @param {unknown} value
 * @param {string} field
 * @returns {number}
 */
function assertVersionNumber(value, field = "codeVersion") {
  const n = Number(value);
  if (value === undefined || value === null || value === "" || !Number.isFinite(n)) {
    throw new ValidationError(`${field} must be a number`, { field, value });
  }
  return n;
}

/**
 * 计算项目备份 zip 的目录与文件路径（{UPLOAD_PROJECT_DIR}/{projectId}/{projectId}-v{versionNum}.zip）。
 * projectId 经 assertSafeSegment、codeVersion 经 assertVersionNumber，集中拦截备份目录的
 * 路径穿越与文件名注入（此前十余处各自 path.join，均未校验）。
 * @param {unknown} projectId
 * @param {unknown} codeVersion
 * @returns {{ backupDir: string, zipName: string, zipPath: string, versionNum: number }}
 */
function resolveBackupZipPaths(projectId, codeVersion) {
  const safeId = assertSafeSegment(projectId, "projectId");
  const versionNum = assertVersionNumber(codeVersion, "codeVersion");
  const backupDir = path.join(config.UPLOAD_PROJECT_DIR, safeId);
  const zipName = `${safeId}-v${versionNum}.zip`;
  return { backupDir, zipName, zipPath: path.join(backupDir, zipName), versionNum };
}

export {
  extractIsolationContext,
  shouldUseIsolationPath,
  resolveProjectPath,
  assertSafeSegment,
  assertVersionNumber,
  resolveBackupZipPaths,
};
