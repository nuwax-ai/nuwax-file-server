import fs from "fs";
import path from "path";
import config from "../../appConfig/index.js";
import { log } from "../log/logUtils.js";
import { ValidationError } from "../error/errorHandler.js";
import { assertSafeSegment } from "../common/projectPathUtils.js";

/**
 * 工作空间项目上下文：按项目类型 + appId 定位工作空间。
 *
 * - 用户维度工作目录（workspacePath，优先认传入；空则按类型默认规则）：
 *   - userApp（子容器）：{USERAPP_WORKSPACE_DIR}/{appId}，日志 {USERAPP_LOG_DIR}
 *   - normalProject（常规项目，主容器）：{COMPUTER_WORKSPACE_DIR}/{userId}/normalProject/{projectId}
 *   - taskAgent（通用智能体，主容器）：{COMPUTER_WORKSPACE_DIR}/{userId}/{cId}
 *   - pageapp：沿用 {COMPUTER_WORKSPACE_DIR}/{userId}/{cId}
 *
 * 两种卷形态（判定见 computerUserRoot）：
 *   - 共享卷形态：上面的 {userId} 层存在，所有用户在同一个根下；
 *   - 单用户卷形态（RCODER_AGENT_BOUND_USER_ID 非空，rcoder 为 per-agent 卷的 agent 容器注入）：
 *     {COMPUTER_WORKSPACE_DIR} 就是该用户的家目录，没有 {userId} 这一层。
 * - workspacePath 仅做格式校验（绝对路径、无 . / .. 穿越片段、无非法字符），不限制根目录范围。
 *
 * 项目类型来源（工作空间定位用 workspaceType）：header x-workspace-type 优先，
 * body/query 的 workspaceType 次之，缺省 taskAgent。
 * serviceType 为容器运行时类型（路由用），不参与工作空间定位。
 * projectId 复用 appId 参数（userApp/normalProject 必带）。
 * workspacePath 来源：body/query 的 workspacePath，或 header x-workspace-path。
 */

export const WORKSPACE_TYPE = {
  USERAPP: "userApp",
  PAGEAPP: "pageApp",
  NORMAL_PROJECT: "normalProject",
  TASK_AGENT: "taskAgent",
};

/**
 * 从请求中解析项目上下文。
 * @param {import("express").Request} req
 * @returns {{ workspaceType: string, appId: string|null, workspacePath: string|null, isUserApp: boolean, isNormalProject: boolean }}
 */
export function resolveServiceContext(req) {
  const headerType = req.headers && typeof req.headers["x-workspace-type"] === "string"
    ? req.headers["x-workspace-type"].trim()
    : "";
  const bodyType = (req.body?.workspaceType ?? req.query?.workspaceType ?? "")
    .toString()
    .trim();
  // 大小写不敏感归一到规范值。完全未传回落缺省 taskAgent（存量直连调用兼容）；
  // 传了但无法归一直接报错——文件/git 均含破坏性操作，错误类型静默回落会把操作落到
  // {userId}/{cId} 默认工作区（旧白名单 400、垃圾值静默错定位都源于这个回落）
  const normalizedType = (t) => {
    const key = t.toLowerCase();
    return Object.values(WORKSPACE_TYPE).find((v) => v.toLowerCase() === key) || "";
  };
  const headerNorm = normalizedType(headerType);
  const bodyNorm = normalizedType(bodyType);
  if (!headerNorm && !bodyNorm && (headerType || bodyType)) {
    throw new ValidationError(
      "workspaceType must be one of userApp, pageApp, normalProject, taskAgent",
      { field: "workspaceType" }
    );
  }
  const workspaceType = headerNorm || bodyNorm || WORKSPACE_TYPE.TASK_AGENT;

  const rawAppId =
    (typeof req.headers?.["x-app-id"] === "string" && req.headers["x-app-id"].trim()) ||
    (req.body?.appId ?? req.query?.appId ?? "").toString().trim() ||
    null;
  const appId = rawAppId || null;
  const isUserApp = workspaceType === WORKSPACE_TYPE.USERAPP;
  const isNormalProject = workspaceType === WORKSPACE_TYPE.NORMAL_PROJECT;

  if (isUserApp && !appId) {
    throw new ValidationError("appId is required for userapp workspace", {
      field: "appId",
    });
  }
  if (isNormalProject && !appId) {
    throw new ValidationError("appId(projectId) is required for normalProject workspace", {
      field: "appId",
    });
  }
  // userApp 与 normalProject 的 appId 都直接拼进路径（{root}/{appId}、{root}/{userId}/normalProject/{appId}），
  // 此前只对 userApp 校验，normalProject 可用 ../../ 切到其他用户工作区
  if ((isUserApp || isNormalProject) && !isValidAppId(appId)) {
    throw new ValidationError("appId contains illegal path segments", {
      field: "appId",
    });
  }

  const rawWorkspacePath =
    (typeof req.headers?.["x-workspace-path"] === "string" && req.headers["x-workspace-path"].trim()) ||
    (req.body?.workspacePath ?? req.query?.workspacePath ?? "").toString().trim() ||
    null;
  const workspacePath = rawWorkspacePath ? normalizeWorkspacePath(rawWorkspacePath) : null;

  return { workspaceType, appId, workspacePath, isUserApp, isNormalProject };
}

/** appId 直接参与路径拼接（{根目录}/{appId}），禁止路径分隔符与 . / .. 等穿越片段 */
function isValidAppId(appId) {
  return (
    !!appId &&
    !/[\/\\\0]/.test(appId) &&
    appId !== "." &&
    appId !== ".."
  );
}

/**
 * 项目绑定目录校验并归一化：跨平台绝对路径（POSIX /a/b、Windows 盘符 C:/a/b、UNC //server/share/a/b），
 * 无 . / .. 片段、无非法字符；分隔符统一规范为 /（Windows 侧 fs/API 均接受正斜杠）、盘符统一大写。
 * 只做格式校验，不限制目录范围（通用产品，用户可绑定沙箱内任意绝对路径）。
 * @param {string} rawDir
 * @returns {string} 归一化后的绝对路径
 */
function normalizeWorkspacePath(rawDir) {
  let dir = String(rawDir).trim();
  if (dir.length > 512) {
    throw new ValidationError("workspacePath length exceeds 512", {
      field: "workspacePath",
    });
  }
  if (/[\0\x00-\x1f\x7f]/.test(dir)) {
    throw new ValidationError("workspacePath contains illegal characters", {
      field: "workspacePath",
    });
  }
  dir = canonicalizeDir(dir);
  if (!dir.startsWith("/") && !/^[A-Za-z]:\/.*/.test(dir)) {
    throw new ValidationError(
      "workspacePath must be an absolute path (POSIX /a/b, Windows C:/a/b or UNC //server/share/a/b)",
      { field: "workspacePath" }
    );
  }
  if (dir.split("/").some((seg) => seg === "." || seg === "..")) {
    throw new ValidationError("workspacePath must not contain dot segments", {
      field: "workspacePath",
    });
  }
  return dir;
}

/** 分隔符统一为 / 并折叠连续分隔符（保留 UNC 的前导 //）；Windows 盘符统一大写（大小写不敏感），不做宿主机语义解析 */
function canonicalizeDir(dir) {
  const unc = dir.startsWith("//") || dir.startsWith("\\\\");
  let collapsed = dir.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  if (unc) {
    collapsed = "/" + collapsed;
  }
  if (/^[a-z]:\//.test(collapsed)) {
    collapsed = collapsed.charAt(0).toUpperCase() + collapsed.slice(1);
  }
  return collapsed;
}

function requireUserAppDir(envValue, fieldName) {
  if (!envValue) {
    throw new ValidationError(`${fieldName} configuration does not exist`, {
      field: fieldName,
    });
  }
  return envValue;
}

/**
 * 计算工作空间根目录（userapp 为 USERAPP_WORKSPACE_DIR，其余为 COMPUTER_WORKSPACE_DIR），不创建目录。
 */
export function resolveWorkspaceRoot(service) {
  if (service?.isUserApp) {
    return requireUserAppDir(config.USERAPP_WORKSPACE_DIR, "USERAPP_WORKSPACE_DIR");
  }
  return config.COMPUTER_WORKSPACE_DIR;
}

/**
 * 是否处于单用户卷形态：rcoder 为 per-agent 卷的 agent 容器注入 RCODER_AGENT_BOUND_USER_ID，
 * 去掉首尾空白后非空即成立；未设置即共享卷形态。与 Rust 版 file-server 用同一个判定。
 * @returns {boolean}
 */
export function isSingleUserVolume() {
  return Boolean(config.RCODER_AGENT_BOUND_USER_ID);
}

/**
 * computer 域的用户根目录（纯路径计算，不创建）。
 *
 * - 共享卷形态：{COMPUTER_WORKSPACE_DIR}/{userId}
 * - 单用户卷形态：{COMPUTER_WORKSPACE_DIR}。此时请求里的 userId 必须等于卷属主，不等即拒绝：
 *   请求落错了容器，继续解析会读写到别的树。
 *
 * 与 Rust 版 file-server 的 LocalWorkspaceResolver 同一判定、同一文案。
 * @param {string|number} userId
 * @returns {string} 用户根目录
 * @throws {ValidationError} 单用户卷形态下 userId 与卷属主不一致
 */
export function computerUserRoot(userId) {
  const owner = config.RCODER_AGENT_BOUND_USER_ID;
  if (owner) {
    if (String(userId) !== owner) {
      throw new ValidationError(
        `userId '${userId}' does not match the volume owner`,
        { field: "userId" }
      );
    }
    return config.COMPUTER_WORKSPACE_DIR;
  }
  return path.join(config.COMPUTER_WORKSPACE_DIR, String(userId));
}

/**
 * 计算工作空间目录（纯路径计算，不创建、不校验根目录存在）。
 * 传入 workspacePath 时直接使用该目录（优先认传入），替代按类型定位的默认规则。
 * userId / cId / appId 直接作为路径段参与拼接，统一按单段名校验：此前为 .. 时可把根目录
 * 抬到 COMPUTER_WORKSPACE_DIR 父目录，进而 rm -rf / 读写出所有用户的工作区。
 */
export function resolveWorkspaceDir(service, userId, cId) {
  if (service?.workspacePath) {
    return service.workspacePath;
  }
  if (service?.isUserApp) {
    return path.join(resolveWorkspaceRoot(service), assertSafeSegment(service.appId, "appId"));
  }
  // userId 作为路径段（共享卷形态）须为单段名；单用户卷形态下 computerUserRoot 只做属主比对、不拼接 userId，
  // 校验交给它（属主 id 的形态由部署方决定，不在此按路径段规则拒绝）
  const userRoot = computerUserRoot(isSingleUserVolume() ? userId : assertSafeSegment(userId, "userId"));
  // 常规项目：{userRoot}/normalProject/{projectId}（projectId 复用 appId 参数）。
  if (service?.isNormalProject) {
    return path.join(userRoot, "normalProject", assertSafeSegment(service.appId, "appId"));
  }
  // 通用智能体 / pageapp
  return path.join(userRoot, assertSafeSegment(cId, "cId"));
}

/**
 * 确保工作空间根目录存在并返回工作空间目录（对齐原 ensureWorkspaceRoot 行为）。
 * userapp 的工作空间由部署侧按 appId 挂载，目录不存在视为挂载缺失，直接抛错而不是在容器本地创建；
 * 绑定目录（workspacePath）非默认挂载体系，不存在时直接创建。
 */
export async function ensureWorkspaceDir(service, userId, cId, logId = "computer") {
  if (service?.workspacePath) {
    const boundDir = service.workspacePath;
    if (!fs.existsSync(boundDir)) {
      await fs.promises.mkdir(boundDir, { recursive: true });
      log(logId, "INFO", "Created bound workspace directory", { boundDir });
    }
    return boundDir;
  }

  const workspaceRoot = resolveWorkspaceRoot(service);

  if (!workspaceRoot) {
    throw new ValidationError("COMPUTER_WORKSPACE_DIR configuration does not exist", {
      field: "COMPUTER_WORKSPACE_DIR",
    });
  }

  if (!fs.existsSync(workspaceRoot)) {
    await fs.promises.mkdir(workspaceRoot, { recursive: true });
    log(logId, "INFO", "Created user workspace root directory", { workspaceRoot });
  }

  if (service?.isUserApp) {
    const appDir = path.join(workspaceRoot, String(service.appId));
    if (!fs.existsSync(appDir)) {
      throw new ValidationError(`userapp workspace mount does not exist: ${appDir}`, {
        field: "USERAPP_WORKSPACE_DIR",
      });
    }
    return appDir;
  }
  // 常规项目/通用智能体按类型默认规则定位并确保目录存在
  const dir = resolveWorkspaceDir(service, userId, cId);
  if (!fs.existsSync(dir)) {
    await fs.promises.mkdir(dir, { recursive: true });
  }
  return dir;
}

/**
 * 计算日志目录：userapp 直接使用 {USERAPP_LOG_DIR}（env 已是按 appId 挂载的具体路径），
 * 其余为工作空间下 .logs/（含项目绑定目录：日志跟随工作空间）。
 * taskAgent 且 COMPUTER_WORKSPACE_DIR 未配置时返回 null（由调用方按未配置处理）。
 */
export function resolveLogDir(service, userId, cId) {
  if (service?.isUserApp) {
    return requireUserAppDir(config.USERAPP_LOG_DIR, "USERAPP_LOG_DIR");
  }
  if (!config.COMPUTER_WORKSPACE_DIR) {
    return null;
  }
  // 日志跟随工作空间（含传入目录与按类型默认规则）
  return path.join(resolveWorkspaceDir(service, userId, cId), ".logs");
}
