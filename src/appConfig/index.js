// 应用配置模块（ESM）：环境变量与运行时配置，与 src/config 的 Swagger 等区分
import path from "path";
import fs from "fs";
import os from "os";
import { fileURLToPath } from "url";
import dotenv from "dotenv";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
dotenv.config();

/** 解析日志根目录：若配置的路径无法创建（如本机无 /app），则回退到系统临时目录 */
function resolveLogBaseDir() {
  const raw = process.env.LOG_BASE_DIR;
  const fallback = path.join(os.tmpdir(), "nuwax-file-server", "project_logs");
  if (!raw) return fallback;
  try {
    fs.mkdirSync(raw, { recursive: true });
    return raw;
  } catch (_) {
    try {
      fs.mkdirSync(fallback, { recursive: true });
    } catch (__) {}
    return fallback;
  }
}

// 获取环境变量，默认为 development
const env = process.env.NODE_ENV || "development";

// 加载环境变量文件（env 位于 appConfig 同级目录：src/env.* 或 dist/env.*）
function loadEnvFile(envName) {
  const envFile = path.join(__dirname, "..", `env.${envName}`);
  if (fs.existsSync(envFile)) {
    dotenv.config({ path: envFile });
    console.log(`Environment configuration file env.${envName} loaded`);
  } else {
    const message = `Environment configuration file env.${envName} does not exist, please create the corresponding environment configuration file and try again`;
    console.error(message);
    throw new Error(message);
  }
}

// 加载对应环境的配置文件
loadEnvFile(env);

/** 可选正整数环境变量：未设置或非法返回 undefined（由使用方按默认值回落） */
function optionalPositiveInt(raw) {
  const n = parseInt(raw, 10);
  return Number.isInteger(n) && n > 0 ? n : undefined;
}

/** 逗号分隔的名字列表：trim、过滤空项 */
function splitNames(raw) {
  return raw ? raw.split(",").map((s) => s.trim()).filter(Boolean) : [];
}

// 从环境变量构建配置对象
const config = {
  NODE_ENV: env,
  PORT: parseInt(process.env.PORT),

  // 部署模式: "docker-compose" (默认) 或 "k8s"
  // docker-compose: 使用 symlink + 模板缓存策略（本地磁盘 node_modules）
  // k8s: 不使用 symlink，node_modules 直接放 workspace（JuiceFS 跨节点共享）
  DEPLOYMENT_MODE: process.env.DEPLOYMENT_MODE || "docker-compose",
  // restart-dev 快路径开关 (k8s 烤入, 见 rcoder-k8s 镜像构建 --build-arg FAST_RESTART_ENABLED=true)。
  // 开启后: 跳过 rm -rf node_modules + 保留 lockfile, 改由 pnpm install 增量 reconcile
  // (installDependencies 内的 preflightCleanNodeModules 负责外科式坏态修复, 无需粗暴全删)。
  // 默认 false → docker-compose 行为不变。
  FAST_RESTART_ENABLED:
    process.env.FAST_RESTART_ENABLED?.toLowerCase() === "true",
  INIT_PROJECT_NAME_REACT:
    process.env.INIT_PROJECT_NAME_REACT || "react-vite-template",
  INIT_PROJECT_NAME_VUE3:
    process.env.INIT_PROJECT_NAME_VUE3 || "vue3-vite-template",
  INIT_PROJECT_DIR: process.env.INIT_PROJECT_DIR,
  PROJECT_SOURCE_DIR: process.env.PROJECT_SOURCE_DIR,
  DIST_TARGET_DIR: process.env.DIST_TARGET_DIR,
  UPLOAD_PROJECT_DIR: process.env.UPLOAD_PROJECT_DIR,
  MAX_BUILD_CONCURRENCY: process.env.MAX_BUILD_CONCURRENCY
    ? parseInt(process.env.MAX_BUILD_CONCURRENCY, 10)
    : undefined,
  MAX_INLINE_FILE_SIZE_BYTES: process.env.MAX_INLINE_FILE_SIZE_BYTES
    ? parseInt(process.env.MAX_INLINE_FILE_SIZE_BYTES, 10)
    : undefined,
  UPLOAD_MAX_FILE_SIZE_BYTES: process.env.UPLOAD_MAX_FILE_SIZE_BYTES
    ? parseInt(process.env.UPLOAD_MAX_FILE_SIZE_BYTES, 10)
    : undefined,
  UPLOAD_ALLOWED_EXTENSIONS: process.env.UPLOAD_ALLOWED_EXTENSIONS
    ? process.env.UPLOAD_ALLOWED_EXTENSIONS.split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : [],
  UPLOAD_SINGLE_FILE_SIZE_BYTES: process.env.UPLOAD_SINGLE_FILE_SIZE_BYTES
    ? parseInt(process.env.UPLOAD_SINGLE_FILE_SIZE_BYTES, 10)
    : undefined,
  DOWNLOAD_MAX_FILE_SIZE_BYTES: process.env.DOWNLOAD_MAX_FILE_SIZE_BYTES
    ? parseInt(process.env.DOWNLOAD_MAX_FILE_SIZE_BYTES, 10)
    : undefined,
  REQUEST_BODY_LIMIT: process.env.REQUEST_BODY_LIMIT,
  TRAVERSE_EXCLUDE_DIRS: process.env.TRAVERSE_EXCLUDE_DIRS
    ? process.env.TRAVERSE_EXCLUDE_DIRS.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [],
  BACKUP_TRAVERSE_EXCLUDE_FILES: process.env.BACKUP_TRAVERSE_EXCLUDE_FILES
    ? process.env.BACKUP_TRAVERSE_EXCLUDE_FILES.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [],
  CONTENT_TRAVERSE_EXCLUDE_FILES: process.env.CONTENT_TRAVERSE_EXCLUDE_FILES
    ? process.env.CONTENT_TRAVERSE_EXCLUDE_FILES.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [],
  INLINE_IMAGE_EXTENSIONS: process.env.INLINE_IMAGE_EXTENSIONS
    ? process.env.INLINE_IMAGE_EXTENSIONS.split(",")
        .map((s) => s.trim().toLowerCase())
        .filter(Boolean)
    : [],
  TOP_LEVEL_NOISE_PATTERNS: process.env.TOP_LEVEL_NOISE_PATTERNS
    ? process.env.TOP_LEVEL_NOISE_PATTERNS.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [],
  LOG_BASE_DIR: resolveLogBaseDir(),
  LOG_LEVEL: process.env.LOG_LEVEL
    ? process.env.LOG_LEVEL.toLowerCase()
    : undefined,
  LOG_PREFIX_API: process.env.LOG_PREFIX_API,
  LOG_PREFIX_BUILD: process.env.LOG_PREFIX_BUILD,
  LOG_CONSOLE_ENABLED:
    typeof process.env.LOG_CONSOLE_ENABLED === "string"
      ? process.env.LOG_CONSOLE_ENABLED.toLowerCase() === "true"
      : undefined,
  LOG_CACHE_ENABLED:
    typeof process.env.LOG_CACHE_ENABLED === "string"
      ? process.env.LOG_CACHE_ENABLED.toLowerCase() === "true"
      : undefined,
  LOG_CACHE_DURATION: process.env.LOG_CACHE_DURATION
    ? parseInt(process.env.LOG_CACHE_DURATION, 10)
    : undefined,
  LOG_CACHE_MAX_ENTRIES: process.env.LOG_CACHE_MAX_ENTRIES
    ? parseInt(process.env.LOG_CACHE_MAX_ENTRIES, 10)
    : undefined,
  LOG_CACHE_MAX_FILE_SIZE: process.env.LOG_CACHE_MAX_FILE_SIZE
    ? parseInt(process.env.LOG_CACHE_MAX_FILE_SIZE, 10)
    : undefined,
  DEV_SERVER_PORT_TIMEOUT: process.env.DEV_SERVER_PORT_TIMEOUT
    ? parseInt(process.env.DEV_SERVER_PORT_TIMEOUT, 10)
    : undefined,
  DEV_SERVER_STOP_TIMEOUT: process.env.DEV_SERVER_STOP_TIMEOUT
    ? parseInt(process.env.DEV_SERVER_STOP_TIMEOUT, 10)
    : undefined,
  DEV_SERVER_STOP_CHECK_INTERVAL: process.env.DEV_SERVER_STOP_CHECK_INTERVAL
    ? parseInt(process.env.DEV_SERVER_STOP_CHECK_INTERVAL, 10)
    : undefined,
  DEV_SERVER_STOP_MAX_ATTEMPTS: process.env.DEV_SERVER_STOP_MAX_ATTEMPTS
    ? parseInt(process.env.DEV_SERVER_STOP_MAX_ATTEMPTS, 10)
    : undefined,
  COMPUTER_WORKSPACE_DIR: process.env.COMPUTER_WORKSPACE_DIR,
  COMPUTER_LOG_DIR: process.env.COMPUTER_LOG_DIR,
  // per-agent 卷的属主（rcoder 建 agent 容器时注入）。非空即"单用户卷视角"：COMPUTER_WORKSPACE_DIR
  // 就是该用户的家目录，没有 {userId} 这一层。与 Rust 版 file-server 用同一个变量；未设置即共享卷形态。
  RCODER_AGENT_BOUND_USER_ID: (process.env.RCODER_AGENT_BOUND_USER_ID || "").trim(),
  // userapp 项目专用目录：工作空间 {USERAPP_WORKSPACE_DIR}/{appId}，日志直接使用 {USERAPP_LOG_DIR}（已按 appId 挂载）
  USERAPP_WORKSPACE_DIR: process.env.USERAPP_WORKSPACE_DIR,
  USERAPP_LOG_DIR: process.env.USERAPP_LOG_DIR,

  // ===== 沙箱文件管理（/api/sandbox-files，云电脑管理界面）=====
  // 管理根目录：所有接口的 path 均为相对该目录的相对路径（字面校验 + realpath 级越界检查双重限定）。
  // 云沙箱容器与个人电脑共用默认值（容器内用户家目录为 /home/user）；相对路径按进程 CWD 解析为绝对路径。
  SANDBOX_FILE_ROOT_DIR: path.resolve(process.env.SANDBOX_FILE_ROOT_DIR || "/home/user"),
  // 单文件上传上限（字节）：缺省沿用 DOWNLOAD_MAX_FILE_SIZE_BYTES，再缺省 5G
  SANDBOX_FILE_UPLOAD_MAX_BYTES:
    optionalPositiveInt(process.env.SANDBOX_FILE_UPLOAD_MAX_BYTES) ||
    optionalPositiveInt(process.env.DOWNLOAD_MAX_FILE_SIZE_BYTES) ||
    5 * 1024 * 1024 * 1024,
  // 单次上传文件数上限（文件夹上传时为文件夹内文件总数）
  SANDBOX_FILE_UPLOAD_MAX_COUNT: optionalPositiveInt(process.env.SANDBOX_FILE_UPLOAD_MAX_COUNT) || 20,
  // 目录 / 多选打包下载的总大小上限（字节）：缺省沿用 DOWNLOAD_MAX_FILE_SIZE_BYTES，再缺省 5G
  SANDBOX_FILE_DOWNLOAD_MAX_BYTES:
    optionalPositiveInt(process.env.SANDBOX_FILE_DOWNLOAD_MAX_BYTES) ||
    optionalPositiveInt(process.env.DOWNLOAD_MAX_FILE_SIZE_BYTES) ||
    5 * 1024 * 1024 * 1024,
  // 文本内容读写的单文件上限（字节）：缺省沿用 MAX_INLINE_FILE_SIZE_BYTES，再缺省 1M
  SANDBOX_FILE_CONTENT_MAX_BYTES:
    optionalPositiveInt(process.env.SANDBOX_FILE_CONTENT_MAX_BYTES) ||
    optionalPositiveInt(process.env.MAX_INLINE_FILE_SIZE_BYTES) ||
    1024 * 1024,
  // 同名冲突策略（上传 / 移动 / 复制共用）：reject 拒绝 | overwrite 覆盖 | rename 自动改名 "name (2)"
  SANDBOX_FILE_CONFLICT_POLICY: (process.env.SANDBOX_FILE_CONFLICT_POLICY || "reject").trim().toLowerCase(),
  // 受保护条目名（任意层级按名匹配）：harness 内部目录，默认隐藏且禁止删除 / 重命名 / 移动 / 覆盖
  SANDBOX_FILE_PROTECTED_ENTRIES: splitNames(process.env.SANDBOX_FILE_PROTECTED_ENTRIES).length
    ? splitNames(process.env.SANDBOX_FILE_PROTECTED_ENTRIES)
    : [".tmp", ".logs", ".claude", ".agents", ".nuwax-harness", ".opencode", ".agent-store"],
  // 单层列表最多返回的条目数（超出按 truncated 标记，counts 仍统计全量）
  SANDBOX_FILE_LIST_MAX_ENTRIES: optionalPositiveInt(process.env.SANDBOX_FILE_LIST_MAX_ENTRIES) || 2000,
  CLI_SERVICE_NAME: "nuwax-file-server",
  CLI_PID_DIR: process.env.CLI_PID_DIR || (
    process.platform === "win32"
      ? path.join(process.env.TEMP || "", "nuwax-file-server")
      : path.join("/tmp", "nuwax-file-server")
  ),
  CLI_PID_FILE: "server.pid",
  CLI_STOP_TIMEOUT: process.env.CLI_STOP_TIMEOUT
    ? parseInt(process.env.CLI_STOP_TIMEOUT, 10)
    : 30000,
  CLI_CHECK_INTERVAL: process.env.CLI_CHECK_INTERVAL
    ? parseInt(process.env.CLI_CHECK_INTERVAL, 10)
    : 500,
  CLI_LOG_DIR: process.env.CLI_LOG_DIR || (
    process.platform === "win32"
      ? path.join(process.env.TEMP || "", "nuwax-file-server", "logs")
      : path.join("/tmp", "nuwax-file-server", "logs")
  ),
  CLI_IS_WINDOWS: process.platform === "win32",
  GIT_DEFAULT_AUTHOR_NAME: process.env.GIT_DEFAULT_AUTHOR_NAME || "Nuwax File Server",
  GIT_DEFAULT_AUTHOR_EMAIL: process.env.GIT_DEFAULT_AUTHOR_EMAIL || "git@nuwax.local",
  GIT_AUTO_GITIGNORE:
    process.env.GIT_AUTO_GITIGNORE?.toLowerCase() === "false" ? false : true,
  GIT_GITIGNORE_ENTRIES: process.env.GIT_GITIGNORE_ENTRIES
    ? process.env.GIT_GITIGNORE_ENTRIES.split("|").map((s) => s.trim()).filter(Boolean)
    : ["node_modules/", ".pnpm-store/", "dist/", "build/", ".idea/", ".vscode/", ".DS_Store", ".npmrc", ".agents/", ".claude/", ".opencode/", ".nuwax-harness/", ".agent-store/", ".tmp/", ".logs/", "pnpm-lock.yaml", "yarn.lock", "package-lock.json"],
  GIT_ENABLED: process.env.GIT_ENABLED?.toLowerCase() === "true",
  // 全部 git 操作优先使用本机原生 git；仅本机无 git 时回退 isomorphic-git；false 时强制 isomorphic-git
  GIT_USE_NATIVE: process.env.GIT_USE_NATIVE?.toLowerCase() === "false" ? false : true,
  ZIP_WORKSPACE_EXCLUDE: process.env.ZIP_WORKSPACE_EXCLUDE
    ? process.env.ZIP_WORKSPACE_EXCLUDE.split(",")
        .map((s) => s.trim())
        .filter(Boolean)
    : [".git", ".tmp", ".claude", ".agents", ".nuwax-harness", ".opencode", ".agent-store", ".logs", ".npmrc", "__pycache__", "node_modules", "dist", "pnpm-lock.yaml", "yarn.lock", "package-lock.json"],
};

/**
 * 校验配置项之间的约束（Fail Fast：启动即报错，好过运行期读错目录）。
 * @param {object} cfg 配置对象
 * @throws {Error} 声明了卷属主却没有工作区根——单用户卷视角无处落地
 */
export function validateConfig(cfg) {
  if (cfg.RCODER_AGENT_BOUND_USER_ID && !cfg.COMPUTER_WORKSPACE_DIR) {
    throw new Error(
      "RCODER_AGENT_BOUND_USER_ID is set but COMPUTER_WORKSPACE_DIR is empty: the single-user volume view needs the workspace root"
    );
  }
  // 冲突策略：仅在声明了该键时校验（validateConfig 也被按部分配置对象调用）；真实配置对象始终有值（缺省 reject）
  const SANDBOX_FILE_CONFLICT_POLICIES = ["reject", "overwrite", "rename"];
  if (
    cfg.SANDBOX_FILE_CONFLICT_POLICY !== undefined &&
    !SANDBOX_FILE_CONFLICT_POLICIES.includes(cfg.SANDBOX_FILE_CONFLICT_POLICY)
  ) {
    throw new Error(
      `SANDBOX_FILE_CONFLICT_POLICY must be one of ${SANDBOX_FILE_CONFLICT_POLICIES.join(", ")}, got '${cfg.SANDBOX_FILE_CONFLICT_POLICY}'`
    );
  }
}

try {
  validateConfig(config);
} catch (error) {
  console.error(`Invalid configuration: ${error.message}`);
  throw error;
}

export default config;
